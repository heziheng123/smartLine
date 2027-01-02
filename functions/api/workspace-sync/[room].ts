import { isSameOriginRequest, jsonResponse, readSession, type AuthEnv } from '../../_lib/session.ts';
import type { D1Database } from '../../_lib/reviews.ts';
import { readLimitedBody } from '../../_lib/r2.ts';
import {
  readWorkspaceCloudReceipt,
  hasWorkspaceCloudRevision,
  readWorkspaceCloudRevision,
  writeWorkspaceCloudRevision,
  workspaceCloudRevisionExists,
} from '../../_lib/workspaceSyncStore.ts';
import { WORKSPACE_SCHEMA_VERSION } from '../../../src/services/workspaceSchema.ts';
import { WORKSPACE_WRITER_PROTOCOL_VERSION } from '../../../src/services/workspaceEntityStorage.ts';
import { assertWorkspaceSchemaSupported } from '../../../src/services/workspaceSyncCore.ts';
import { hashWorkspaceValueDirect } from '../../../src/services/workspaceHashCore.ts';

interface Context {
  request: Request;
  params: { room?: string };
  env: AuthEnv & { WORKSPACE_SYNC_DB?: D1Database; WORKSPACE_SYNC_ROOMS?: string; LIVEBLOCKS_SECRET_KEY?: string };
  waitUntil?: (task: Promise<unknown>) => void;
}

const noStore = { 'Cache-Control': 'private, no-store' };
const maxBytes = 10 * 1024 * 1024;
const versionHeader = { 'X-SmartLine-Workspace-Sync': '1' };
const roomResponseHeaders = { ...noStore, ...versionHeader };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function authorize({ env, params, request }: Context) {
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  const owner = session.githubUserId;
  const room = params.room ?? '';
  if (request.headers.get('X-SmartLine-Account') !== `gh_${owner}`
    || !/^[a-z0-9_-]{1,128}$/.test(room) || !room.startsWith(`workspace-gh_${owner}-`)) {
    return jsonResponse({ error: 'Workspace does not belong to the current account.' }, 403);
  }
  const approved = (env.WORKSPACE_SYNC_ROOMS ?? '').split(',').some((id) => id.trim() === room);
  if (!approved) {
    if (env.WORKSPACE_SYNC_DB && await workspaceCloudRevisionExists(env.WORKSPACE_SYNC_DB, { owner, room })) {
      return jsonResponse({ error: 'Transactional workspace writes are paused.' }, 503);
    }
    return Response.json({ error: 'Transactional workspace is not enabled.' }, { status: 404, headers: roomResponseHeaders });
  }
  if (!env.WORKSPACE_SYNC_DB) return jsonResponse({ error: 'Workspace database is unavailable.' }, 503);
  return { owner, room, db: env.WORKSPACE_SYNC_DB };
}

function schemaOf(root: Record<string, unknown>): number {
  const metadata = isRecord(root.metadata) ? root.metadata : {};
  return typeof metadata.schemaVersion === 'number' ? metadata.schemaVersion : 0;
}

function writerOf(root: Record<string, unknown>): number {
  const metadata = isRecord(root.metadata) ? root.metadata : {};
  return typeof metadata.writerProtocolVersion === 'number' ? metadata.writerProtocolVersion : 0;
}

export async function onRequestGet(context: Context): Promise<Response> {
  const access = await authorize(context);
  if (access instanceof Response) return access;
  try {
    const cachedTag = context.request.headers.get('If-None-Match');
    const cachedRevision = cachedTag?.match(/^"workspace-(\d+)"$/)?.[1];
    if (cachedRevision && await hasWorkspaceCloudRevision(access.db, access, Number(cachedRevision))) {
      return new Response(null, { status: 304, headers: { ...roomResponseHeaders, ETag: cachedTag! } });
    }
    let state = await readWorkspaceCloudRevision(access.db, access);
    if (!state) {
      const secret = context.env.LIVEBLOCKS_SECRET_KEY;
      if (!secret) return jsonResponse({ error: 'Source workspace is unavailable.' }, 503);
      const response = await fetch(`https://api.liveblocks.io/v2/rooms/${access.room}/storage?format=json`, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) return jsonResponse({ error: 'Could not read the source workspace.' }, 503);
      const source: unknown = await response.json();
      if (!isRecord(source) || schemaOf(source) < 1 || !Array.isArray(source.tasks)) {
        return jsonResponse({ error: 'Only an initialized unified workspace can be migrated.' }, 422);
      }
      assertWorkspaceSchemaSupported(source, WORKSPACE_SCHEMA_VERSION);
      if (writerOf(source) > WORKSPACE_WRITER_PROTOCOL_VERSION) {
        return jsonResponse({ error: 'Workspace requires a newer write protocol.' }, 409);
      }
      await writeWorkspaceCloudRevision(access.db, access, 0, crypto.randomUUID(), 'migration', source);
      state = await readWorkspaceCloudRevision(access.db, access);
    }
    if (!state) return jsonResponse({ error: 'Workspace snapshot is unavailable.' }, 502);
    const etag = `"workspace-${state.revision}"`;
    const headers = { ...roomResponseHeaders, ETag: etag };
    if (context.request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
    return Response.json(state, { headers });
  } catch {
    return jsonResponse({ error: 'Workspace snapshot could not be read.' }, 502);
  }
}

export async function onRequestPut(context: Context): Promise<Response> {
  if (!isSameOriginRequest(context.request)) return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
  const access = await authorize(context);
  if (access instanceof Response) return access;
  if (!context.request.body) return jsonResponse({ error: 'Workspace commit is missing.' }, 400);
  try {
    const bytes = await readLimitedBody(context.request.body, maxBytes);
    if (!bytes) return jsonResponse({ error: 'Workspace commit exceeds the storage limit.' }, 413);
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isRecord(body) || typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision)
      || body.revision < 1 || typeof body.operationId !== 'string' || !/^[a-z0-9-]{36}$/.test(body.operationId)
      || !isRecord(body.set) || !Array.isArray(body.remove)) {
      return jsonResponse({ error: 'Invalid workspace commit.' }, 400);
    }
    const { revision, operationId, set, remove } = body;
    const allowedKey = (key: unknown) => typeof key === 'string' && /^[a-zA-Z0-9:_-]{1,200}$/.test(key)
      && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
    if (!Object.keys(set).every(allowedKey) || !remove.every(allowedKey)) {
      return jsonResponse({ error: 'Invalid workspace commit key.' }, 400);
    }
    const requestHash = await hashWorkspaceValueDirect({ revision, set, remove });
    const existing = await readWorkspaceCloudReceipt(access.db, access, operationId);
    if (existing) {
      return existing.request_hash === requestHash
        ? Response.json({ revision: existing.revision }, { headers: roomResponseHeaders })
        : jsonResponse({ error: 'Workspace operation ID was already used.' }, 409);
    }
    const current = await readWorkspaceCloudRevision(access.db, access);
    if (!current || current.revision !== revision) return jsonResponse({ error: 'Workspace revision changed.' }, 409);
    assertWorkspaceSchemaSupported(current.root, WORKSPACE_SCHEMA_VERSION);
    const root = { ...current.root, ...set };
    for (const key of remove as string[]) delete root[key];
    assertWorkspaceSchemaSupported(root, WORKSPACE_SCHEMA_VERSION);
    if (!isRecord(root.metadata) || !isRecord(current.root.metadata)
      || schemaOf(root) < schemaOf(current.root) || writerOf(root) < writerOf(current.root)
      || Number(root.metadata.minimumWriterSchemaVersion ?? 0) < Number(current.root.metadata.minimumWriterSchemaVersion ?? 0)
      || writerOf(root) > WORKSPACE_WRITER_PROTOCOL_VERSION) {
      return jsonResponse({ error: 'Workspace data or writer protocol is unsupported.' }, 409);
    }
    if (new TextEncoder().encode(JSON.stringify(root)).byteLength > maxBytes) {
      return jsonResponse({ error: 'Workspace exceeds the storage limit.' }, 413);
    }
    const committed = await writeWorkspaceCloudRevision(access.db, access, revision, operationId, requestHash, root);
    if (!committed) {
      const retried = await readWorkspaceCloudReceipt(access.db, access, operationId);
      if (retried?.request_hash === requestHash) return Response.json({ revision: retried.revision }, { headers: roomResponseHeaders });
      return jsonResponse({ error: 'Workspace revision changed.' }, 409);
    }
    const secret = context.env.LIVEBLOCKS_SECRET_KEY;
    if (secret && context.waitUntil) {
      context.waitUntil(fetch(`https://api.liveblocks.io/v2/rooms/${access.room}/broadcast_event`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'WORKSPACE_REVISION', revision: revision + 1 }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => undefined));
    }
    return Response.json({ revision: revision + 1 }, { headers: roomResponseHeaders });
  } catch (error) {
    if (error instanceof SyntaxError) return jsonResponse({ error: 'Invalid workspace commit.' }, 400);
    return jsonResponse({ error: 'Workspace commit failed or requires a newer application.' }, 502);
  }
}
