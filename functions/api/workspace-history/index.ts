import { jsonResponse, readSession } from '../../_lib/session.ts';
import {
  workspaceHistoryDateFromKey,
  workspaceHistoryPrefix,
  type StorageEnv,
} from '../../_lib/r2.ts';

interface FunctionContext { env: StorageEnv; request: Request }

const MAX_LIST_PAGES = 20;
const noStore = { 'Cache-Control': 'private, no-store' };

export async function onRequestGet({ env, request }: FunctionContext): Promise<Response> {
  if (!env.SMARTLINE_R2?.list) return jsonResponse({ error: 'R2 storage is not configured.' }, 503);
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  const prefix = workspaceHistoryPrefix(session.githubUserId);
  const dates = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const listed = await env.SMARTLINE_R2.list({ prefix, cursor });
      for (const object of listed.objects) {
        const date = workspaceHistoryDateFromKey(prefix, object.key);
        if (date) dates.add(date);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
      if (!cursor) break;
    }
  } catch {
    return jsonResponse({ error: 'Workspace history is temporarily unavailable.' }, 502);
  }
  return Response.json({ dates: [...dates].sort().reverse() }, { headers: noStore });
}

export function onRequest(): Response {
  return jsonResponse({ error: 'Method not allowed.' }, 405);
}
