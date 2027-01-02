import { isSameOriginRequest, jsonResponse, readSession } from './session.ts';
import type { D1Database, ReviewEnv } from './reviews.ts';

export interface WhiteboardRequest {
  env: ReviewEnv;
  request: Request;
  params: { id?: string };
  waitUntil?: (task: Promise<unknown>) => void;
}

type ObjectKind = 'board' | 'image';
type WhiteboardAccess = { db: D1Database; owner: string };

export async function whiteboardAccess({ env, request }: WhiteboardRequest): Promise<Response | WhiteboardAccess> {
  if (request.method === 'PUT' && !isSameOriginRequest(request)) {
    return jsonResponse({ error: 'Cross-origin request denied.' }, 403);
  }
  const session = await readSession(request, env);
  if (!session) return jsonResponse({ error: 'Authentication required.' }, 401);
  if (request.headers.get('X-SmartLine-Account') !== `gh_${session.githubUserId}`) {
    return jsonResponse({ error: 'Account changed. Reload before syncing.' }, 403);
  }
  if (!env.REVIEW_DB) return jsonResponse({ error: 'Whiteboard database is not configured.' }, 503);
  return { db: env.REVIEW_DB, owner: session.githubUserId };
}

export function whiteboardHeaders(etag?: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(etag ? { ETag: etag } : {}),
  };
}

export type WhiteboardDirectoryListing =
  | { notModified: true; etag: string }
  | { notModified: false; entries: Array<{ id: string; etag: string }>; cursor?: string; etag?: string };

async function directoryEtag(entries: Array<{ id: string; etag: string }>): Promise<string> {
  const data = new TextEncoder().encode(entries.map(({ id, etag }) => `${id}\u0000${etag}\n`).join(''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return `"${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}"`;
}

function matchesIfNoneMatch(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((candidate) => {
    const value = candidate.trim();
    return value === '*' || value.replace(/^W\//, '') === etag;
  });
}

export async function listWhiteboardObjects({ db, owner }: WhiteboardAccess, cursor = '',
  ifNoneMatch?: string | null): Promise<WhiteboardDirectoryListing> {
  const pageSize = 100;
  if (cursor) {
    const { results } = await db.prepare(
      "SELECT object_id AS id, etag FROM whiteboard_objects WHERE user_id = ? AND kind = 'board' AND object_id > ? ORDER BY object_id LIMIT ?",
    ).bind(owner, cursor, pageSize + 1).all<{ id: string; etag: string }>();
    const entries = results.slice(0, pageSize);
    return { notModified: false, entries, cursor: results.length > pageSize ? entries[pageSize - 1]?.id : undefined };
  }
  // The first page carries a digest of the whole directory so a client can
  // revalidate every board at once with a single conditional request.
  const { results } = await db.prepare(
    "SELECT object_id AS id, etag FROM whiteboard_objects WHERE user_id = ? AND kind = 'board' ORDER BY object_id",
  ).bind(owner).all<{ id: string; etag: string }>();
  const etag = await directoryEtag(results);
  if (matchesIfNoneMatch(ifNoneMatch, etag)) return { notModified: true, etag };
  const entries = results.slice(0, pageSize);
  return { notModified: false, entries, cursor: results.length > pageSize ? entries[pageSize - 1]?.id : undefined, etag };
}

export async function readWhiteboardObject({ db, owner }: WhiteboardAccess, kind: ObjectKind, id: string, cachedEtag?: string | null) {
  // Read the head and its chunks in one statement so a concurrent update cannot mix revisions.
  const { results } = await db.prepare(`
    SELECT object.etag, chunk.body
      FROM whiteboard_objects AS object
      LEFT JOIN whiteboard_chunks AS chunk
        ON chunk.user_id = object.user_id AND chunk.kind = object.kind AND chunk.object_id = object.object_id
        AND chunk.etag = object.etag AND object.etag <> ?
      WHERE object.user_id = ? AND object.kind = ? AND object.object_id = ?
      ORDER BY chunk.part
  `).bind(cachedEtag ?? '', owner, kind, id).all<{ etag: string; body: string | null }>();
  const head = results[0];
  if (!head) return null;
  if (head.etag === cachedEtag) return { etag: head.etag, body: null };
  if (head.body === null) throw new Error('Whiteboard chunks are missing.');
  return { etag: head.etag, body: results.map(({ body }) => body).join('') };
}

export async function writeWhiteboardObject({ db, owner }: WhiteboardAccess, kind: ObjectKind, id: string,
  body: string, expected: string | null): Promise<string | null> {
  const etag = `"${crypto.randomUUID()}"`;
  const head = expected === null
    ? db.prepare(`
      INSERT INTO whiteboard_objects (user_id, kind, object_id, etag)
      VALUES (?, ?, ?, ?) ON CONFLICT (user_id, kind, object_id) DO NOTHING
    `).bind(owner, kind, id, etag)
    : db.prepare(`
      UPDATE whiteboard_objects SET etag = ? WHERE user_id = ? AND kind = ? AND object_id = ? AND etag = ?
    `).bind(etag, owner, kind, id, expected);
  const statements = [head];
  // This bounds each TEXT value below the D1 row limit even for three-byte characters.
  const chunkLength = 512 * 1024;
  for (let start = 0, part = 0; start < body.length; part += 1) {
    let end = Math.min(start + chunkLength, body.length);
    const last = body.charCodeAt(end - 1);
    if (end < body.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    statements.push(db.prepare(`
      INSERT INTO whiteboard_chunks (user_id, kind, object_id, etag, part, body)
      SELECT user_id, kind, object_id, etag, ?, ? FROM whiteboard_objects
      WHERE user_id = ? AND kind = ? AND object_id = ? AND etag = ?
    `).bind(part, body.slice(start, end), owner, kind, id, etag));
    start = end;
  }
  if (expected !== null) {
    statements.push(db.prepare(`
      DELETE FROM whiteboard_chunks WHERE user_id = ? AND kind = ? AND object_id = ? AND etag = ?
      AND EXISTS (SELECT 1 FROM whiteboard_objects WHERE user_id = ? AND kind = ? AND object_id = ? AND etag = ?)
    `).bind(owner, kind, id, expected, owner, kind, id, etag));
  }
  // The chunks and cleanup are gated by the new head. A losing writer changes neither.
  const [result] = await db.batch(statements) as Array<{ meta: { changes: number } }>;
  return result.meta.changes === 1 ? etag : null;
}
