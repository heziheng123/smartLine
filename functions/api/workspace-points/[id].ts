import { isSameOriginRequest, jsonResponse, readSession } from '../../_lib/session.ts';
import { readLimitedBody, type SmartLineR2Bucket, type StorageEnv } from '../../_lib/r2.ts';
import {
  MAX_WORKSPACE_POINT_BYTES,
  isValidWorkspacePointId,
  matchesWorkspaceAccount,
  parseWorkspacePointChunk,
  parseWorkspacePointMeta,
  readWorkspacePointIndex,
  retainWorkspacePoints,
  writeWorkspacePointIndex,
  workspacePointChunkKey,
  workspacePointPayloadKey,
  type WorkspacePointChunk,
  type WorkspacePointMeta,
} from '../../_lib/workspacePoints.ts';

interface FunctionContext { env: StorageEnv; request: Request; params: { id?: string } }

const noStore = { 'Cache-Control': 'private, no-store' };
const INDEX_WRITE_ATTEMPTS = 4;

type PointAccess = { response: Response } | { bucket: SmartLineR2Bucket; userId: string; id: string };

async function authorize({ env, request, params }: FunctionContext): Promise<PointAccess> {
  if (!env.SMARTLINE_R2) return { response: jsonResponse({ error: 'R2 storage is not configured.' }, 503) };
  const session = await readSession(request, env);
  const id = params.id ?? '';
  if (!session) return { response: jsonResponse({ error: 'Authentication required.' }, 401) };
  if (!matchesWorkspaceAccount(request, session.githubUserId)) {
    return { response: jsonResponse({ error: 'Account changed.' }, 403) };
  }
  if (!isValidWorkspacePointId(id)) return { response: jsonResponse({ error: 'Invalid recovery point id.' }, 400) };
  return { bucket: env.SMARTLINE_R2, userId: session.githubUserId, id };
}

async function readChunk(
  bucket: SmartLineR2Bucket,
  userId: string,
  hash: string,
): Promise<WorkspacePointChunk | null | 'corrupt'> {
  const object = await bucket.get(workspacePointChunkKey(userId, hash));
  if (!object) return null;
  try {
    return parseWorkspacePointChunk(JSON.parse(await new Response(object.body).text())) ?? 'corrupt';
  } catch {
    return 'corrupt';
  }
}

async function readPointChunks(bucket: SmartLineR2Bucket, userId: string, meta: WorkspacePointMeta) {
  const hashes = [...new Set(Object.values(meta.sections))];
  const payload = meta.payloadId
    ? await bucket.get(workspacePointPayloadKey(userId, meta.payloadId))
    : undefined;
  if (payload === null) return { error: 'missing' } as const;
  const stored = payload ? JSON.parse(await new Response(payload.body).text()) as Record<string, unknown> : null;
  const values = await Promise.all(hashes.map(async (hash) => {
    const value = stored ? parseWorkspacePointChunk(stored[hash]) : await readChunk(bucket, userId, hash);
    return [hash, value] as const;
  }));
  const chunks: Record<string, WorkspacePointChunk> = {};
  for (const [hash, value] of values) {
    if (!value) return { error: 'missing' } as const;
    if (value === 'corrupt') return { error: 'corrupt' } as const;
    chunks[hash] = value;
  }
  return { chunks };
}

async function retirePayloads(bucket: SmartLineR2Bucket, userId: string, previous: WorkspacePointMeta[], next: WorkspacePointMeta[]) {
  const retained = new Set(next.map(({ payloadId }) => payloadId));
  const retired = previous.flatMap(({ payloadId }) =>
    payloadId && !retained.has(payloadId) ? [workspacePointPayloadKey(userId, payloadId)] : []);
  if (retired.length) await Promise.allSettled(retired.map((key) => bucket.delete(key)));
}

export async function onRequestGet(context: FunctionContext): Promise<Response> {
  const access = await authorize(context);
  if ('response' in access) return access.response;
  try {
    const index = await readWorkspacePointIndex(access.bucket, access.userId);
    const meta = index.points.find((point) => point.id === access.id);
    if (!meta) return jsonResponse({ error: 'Workspace recovery point not found.' }, 404);
    const loaded = await readPointChunks(access.bucket, access.userId, meta);
    if (loaded.error === 'missing') return jsonResponse({ error: 'Workspace recovery point data is incomplete.' }, 404);
    if (loaded.error === 'corrupt') return jsonResponse({ error: 'Workspace recovery point data is corrupted.' }, 502);
    return Response.json({ version: 1, meta, chunks: loaded.chunks }, { headers: noStore });
  } catch {
    return jsonResponse({ error: 'Workspace recovery point is temporarily unavailable.' }, 502);
  }
}

export async function onRequestPut(context: FunctionContext): Promise<Response> {
  if (!isSameOriginRequest(context.request)) return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
  const access = await authorize(context);
  if ('response' in access) return access.response;
  if (!context.request.body) return jsonResponse({ error: 'Invalid recovery point request.' }, 400);
  const declaredLength = Number(context.request.headers.get('Content-Length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_WORKSPACE_POINT_BYTES) {
    return jsonResponse({ error: 'Workspace recovery point is too large.' }, 413);
  }
  try {
    const body = await readLimitedBody(context.request.body, MAX_WORKSPACE_POINT_BYTES);
    if (!body) return jsonResponse({ error: 'Workspace recovery point is too large.' }, 413);
    const payload = JSON.parse(new TextDecoder().decode(body)) as { version?: unknown; meta?: unknown; chunks?: unknown };
    if (payload.version !== 1) return jsonResponse({ error: 'Invalid workspace recovery point payload.' }, 400);
    const meta = parseWorkspacePointMeta(payload.meta);
    if (!meta || meta.id !== access.id) return jsonResponse({ error: 'Invalid workspace recovery point payload.' }, 400);
    if (typeof payload.chunks !== 'object' || payload.chunks === null || Array.isArray(payload.chunks)) {
      return jsonResponse({ error: 'Invalid workspace recovery point chunks.' }, 400);
    }
    const providedChunks: Record<string, WorkspacePointChunk> = {};
    const chunkSource = payload.chunks as Record<string, unknown>;
    for (const hash of new Set(Object.values(meta.sections))) {
      const chunk = parseWorkspacePointChunk(chunkSource[hash]);
      if (!chunk) return jsonResponse({ error: 'Workspace recovery point chunks are incomplete.' }, 400);
      providedChunks[hash] = chunk;
    }

    let index = await readWorkspacePointIndex(access.bucket, access.userId);
    let payloadId: string | undefined;
    for (let attempt = 0; attempt < INDEX_WRITE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) index = await readWorkspacePointIndex(access.bucket, access.userId);
      if (index.deletedIds.includes(meta.id)) {
        if (payloadId) await retirePayloads(access.bucket, access.userId, [{ ...meta, payloadId }], []);
        return jsonResponse({ error: 'Workspace recovery point was deleted.' }, 410);
      }
      const existing = index.points.find((point) => point.id === meta.id);
      if (existing && existing.fingerprint !== meta.fingerprint) {
        return jsonResponse({ error: 'Workspace recovery point already exists with different content.' }, 409);
      }
      const identical = existing ?? index.points.find((point) => point.fingerprint === meta.fingerprint);
      if (identical && (await readPointChunks(access.bucket, access.userId, identical)).chunks) {
        if (payloadId) await retirePayloads(access.bucket, access.userId, [{ ...meta, payloadId }], []);
        return jsonResponse({ ok: true, duplicated: true, meta: identical });
      }
      const previous = index.points.filter((point) => point.id !== meta.id);
      if (!retainWorkspacePoints([meta, ...previous]).some((point) => point.id === meta.id)) {
        if (payloadId) await retirePayloads(access.bucket, access.userId, [{ ...meta, payloadId }], []);
        return jsonResponse({ ok: false, retained: false, error: 'Recovery point is outside cloud retention.' }, 422);
      }
      if (!payloadId) {
        payloadId = crypto.randomUUID();
        await access.bucket.put(workspacePointPayloadKey(access.userId, payloadId), JSON.stringify(providedChunks), {
          httpMetadata: { contentType: 'application/json' },
          customMetadata: { owner: access.userId },
        });
      }
      const committed = { ...meta, payloadId };
      const next = retainWorkspacePoints([committed, ...previous]);
      if (await writeWorkspacePointIndex(access.bucket, access.userId, next, index.etag, index.deletedIds)) {
        await retirePayloads(access.bucket, access.userId, index.points, next);
        return jsonResponse({ ok: true, meta: committed });
      }
    }
    if (payloadId) await retirePayloads(access.bucket, access.userId, [{ ...meta, payloadId }], []);
    return jsonResponse({ error: 'Workspace recovery points are busy, please retry.' }, 503);
  } catch (error) {
    return error instanceof SyntaxError
      ? jsonResponse({ error: 'Workspace recovery point must be valid JSON.' }, 400)
      : jsonResponse({ error: 'Workspace recovery point is temporarily unavailable.' }, 502);
  }
}

export async function onRequestDelete(context: FunctionContext): Promise<Response> {
  if (!isSameOriginRequest(context.request)) return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
  const access = await authorize(context);
  if ('response' in access) return access.response;
  try {
    for (let attempt = 0; attempt < INDEX_WRITE_ATTEMPTS; attempt += 1) {
      const index = await readWorkspacePointIndex(access.bucket, access.userId);
      const next = index.points.filter((point) => point.id !== access.id);
      if (index.deletedIds.includes(access.id)) return jsonResponse({ ok: true, id: access.id });
      if (await writeWorkspacePointIndex(access.bucket, access.userId, next, index.etag, [...index.deletedIds, access.id])) {
        await retirePayloads(access.bucket, access.userId, index.points, next);
        return jsonResponse({ ok: true, id: access.id });
      }
    }
    return jsonResponse({ error: 'Workspace recovery points are busy, please retry.' }, 503);
  } catch {
    return jsonResponse({ error: 'Workspace recovery point is temporarily unavailable.' }, 502);
  }
}

export function onRequest(): Response { return jsonResponse({ error: 'Method not allowed.' }, 405); }
