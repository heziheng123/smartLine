import { jsonResponse, readSession } from '../../_lib/session.ts';
import type { StorageEnv } from '../../_lib/r2.ts';
import { listWorkspacePointMetas, matchesWorkspaceAccount } from '../../_lib/workspacePoints.ts';

interface FunctionContext { env: StorageEnv; request: Request }

const noStore = { 'Cache-Control': 'private, no-store' };

export async function onRequestGet({ env, request }: FunctionContext): Promise<Response> {
  if (!env.SMARTLINE_R2) return jsonResponse({ error: 'R2 storage is not configured.' }, 503);
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  if (!matchesWorkspaceAccount(request, session.githubUserId)) return jsonResponse({ error: 'Account changed.' }, 403);
  try {
    const points = await listWorkspacePointMetas(env.SMARTLINE_R2, session.githubUserId);
    return Response.json({ points }, { headers: noStore });
  } catch {
    return jsonResponse({ error: 'Workspace recovery points are temporarily unavailable.' }, 502);
  }
}

export function onRequest(): Response {
  return jsonResponse({ error: 'Method not allowed.' }, 405);
}
