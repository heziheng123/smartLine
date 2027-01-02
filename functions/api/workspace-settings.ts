import { isSameOriginRequest, jsonResponse, readSession } from '../_lib/session.ts';
import { readLimitedBody, type StorageEnv } from '../_lib/r2.ts';
import {
  isValidAutoSnapshotIntervalMinutes,
  matchesWorkspaceAccount,
  workspaceSettingsKey,
} from '../_lib/workspacePoints.ts';

interface FunctionContext { env: StorageEnv; request: Request }

const noStore = { 'Cache-Control': 'private, no-store' };
const MAX_SETTINGS_BYTES = 16 * 1024;

export async function onRequestGet({ env, request }: FunctionContext): Promise<Response> {
  if (!env.SMARTLINE_R2) return jsonResponse({ error: 'R2 storage is not configured.' }, 503);
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  if (!matchesWorkspaceAccount(request, session.githubUserId)) return jsonResponse({ error: 'Account changed.' }, 403);
  try {
    const object = await env.SMARTLINE_R2.get(workspaceSettingsKey(session.githubUserId));
    if (!object) return Response.json({ autoSnapshotIntervalMinutes: null }, { headers: noStore });
    const parsed = JSON.parse(await new Response(object.body).text()) as { autoSnapshotIntervalMinutes?: unknown };
    const minutes = isValidAutoSnapshotIntervalMinutes(parsed.autoSnapshotIntervalMinutes)
      ? parsed.autoSnapshotIntervalMinutes
      : null;
    if (!object.httpEtag) return jsonResponse({ error: 'Workspace settings version is unavailable.' }, 502);
    return Response.json({ autoSnapshotIntervalMinutes: minutes }, { headers: { ...noStore, ETag: object.httpEtag } });
  } catch {
    return jsonResponse({ error: 'Workspace settings are temporarily unavailable.' }, 502);
  }
}

export async function onRequestPut({ env, request }: FunctionContext): Promise<Response> {
  if (!isSameOriginRequest(request)) return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
  if (!env.SMARTLINE_R2) return jsonResponse({ error: 'R2 storage is not configured.' }, 503);
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  if (!matchesWorkspaceAccount(request, session.githubUserId)) return jsonResponse({ error: 'Account changed.' }, 403);
  const ifMatch = request.headers.get('If-Match');
  const ifNoneMatch = request.headers.get('If-None-Match');
  if (ifMatch ? !/^"[^"]+"$/.test(ifMatch) || ifNoneMatch !== null : ifNoneMatch !== '*') {
    return jsonResponse({ error: 'A current settings version is required.' }, 428);
  }
  if (!request.body) return jsonResponse({ error: 'Invalid settings request.' }, 400);
  try {
    const body = await readLimitedBody(request.body, MAX_SETTINGS_BYTES);
    if (!body) return jsonResponse({ error: 'Invalid settings request.' }, 400);
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { autoSnapshotIntervalMinutes?: unknown };
    if (!isValidAutoSnapshotIntervalMinutes(parsed.autoSnapshotIntervalMinutes)) {
      return jsonResponse({ error: 'Invalid auto snapshot interval.' }, 400);
    }
    const value = {
      version: 1,
      autoSnapshotIntervalMinutes: parsed.autoSnapshotIntervalMinutes,
      updatedAt: new Date().toISOString(),
    };
    const written = await env.SMARTLINE_R2.put(workspaceSettingsKey(session.githubUserId), JSON.stringify(value), {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { owner: session.githubUserId },
      onlyIf: new Headers(ifMatch ? { 'If-Match': ifMatch } : { 'If-None-Match': '*' }),
    });
    if (!written) return jsonResponse({ error: 'Workspace settings changed. Retry with the latest version.' }, 412);
    return jsonResponse({ ok: true, autoSnapshotIntervalMinutes: value.autoSnapshotIntervalMinutes });
  } catch (error) {
    return error instanceof SyntaxError
      ? jsonResponse({ error: 'Settings must be valid JSON.' }, 400)
      : jsonResponse({ error: 'Workspace settings are temporarily unavailable.' }, 502);
  }
}

export function onRequest(): Response { return jsonResponse({ error: 'Method not allowed.' }, 405); }
