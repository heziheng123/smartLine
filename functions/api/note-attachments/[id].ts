import { readLimitedBody, type StorageEnv } from '../../_lib/r2.ts';
import { isSameOriginRequest, jsonResponse, readSession } from '../../_lib/session.ts';

interface Context {
  env: StorageEnv;
  request: Request;
  params: { id: string };
}

export async function onRequest({ env, request, params }: Context): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'PUT') return jsonResponse({ error: 'Method not allowed.' }, 405);
  if (request.method === 'PUT' && !isSameOriginRequest(request)) return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  if (request.headers.get('X-SmartLine-Account') !== `gh_${session.githubUserId}`) return jsonResponse({ error: 'Account changed.' }, 403);
  if (!/^[0-9a-f-]{36}$/.test(params.id)) return jsonResponse({ error: 'Invalid attachment ID.' }, 400);
  if (!env.SMARTLINE_R2) return jsonResponse({ error: 'Attachment storage is unavailable.' }, 503);
  const key = `users/${session.githubUserId}/note-attachments/${params.id}`;
  try {
    if (request.method === 'PUT') {
      if (!request.body) return jsonResponse({ error: 'Missing attachment.' }, 400);
      const bytes = await readLimitedBody(request.body, 20 * 1024 * 1024);
      if (!bytes?.length) return jsonResponse({ error: 'Attachment is empty or too large.' }, 413);
      await env.SMARTLINE_R2.put(key, bytes.buffer as ArrayBuffer, {
        httpMetadata: { contentType: 'application/octet-stream' }, onlyIf: { etagDoesNotMatch: '*' },
      });
      return jsonResponse({ ok: true });
    }
    const stored = await env.SMARTLINE_R2.get(key);
    return stored ? new Response(stored.body, { headers: {
      'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment',
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    } }) : jsonResponse({ error: 'Attachment not found.' }, 404);
  } catch {
    return jsonResponse({ error: 'Attachment storage request failed.' }, 502);
  }
}
