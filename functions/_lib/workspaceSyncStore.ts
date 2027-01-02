import type { D1Database, D1PreparedStatement } from './reviews.ts';

export interface WorkspaceCloudRevision {
  revision: number;
  root: Record<string, unknown>;
}

interface Scope {
  owner: string;
  room: string;
}

interface Receipt {
  revision: number;
  request_hash: string;
}

const PART_SIZE = 128 * 1024;

export async function workspaceCloudRevisionExists(db: D1Database, { owner, room }: Scope): Promise<boolean> {
  return Boolean(await db.prepare('SELECT revision FROM workspace_sync_heads WHERE owner = ? AND room = ?')
    .bind(owner, room).first());
}

export async function hasWorkspaceCloudRevision(db: D1Database, { owner, room }: Scope, revision: number): Promise<boolean> {
  return Boolean(await db.prepare('SELECT revision FROM workspace_sync_heads WHERE owner = ? AND room = ? AND revision = ?')
    .bind(owner, room, revision).first());
}

export async function readWorkspaceCloudRevision(db: D1Database, { owner, room }: Scope): Promise<WorkspaceCloudRevision | null> {
  const { results } = await db.prepare(`
    SELECT h.revision, c.body FROM workspace_sync_heads h
    JOIN workspace_sync_chunks c USING (owner, room, revision)
    WHERE h.owner = ? AND h.room = ? ORDER BY c.part
  `).bind(owner, room).all<{ revision: number; body: string }>();
  const first = results[0];
  if (!first) return null;
  return { revision: first.revision, root: JSON.parse(results.map(({ body }) => body).join('')) };
}

export function readWorkspaceCloudReceipt(db: D1Database, { owner, room }: Scope, operationId: string): Promise<Receipt | null> {
  return db.prepare(`
    SELECT revision, request_hash FROM workspace_sync_receipts
    WHERE owner = ? AND room = ? AND operation_id = ?
  `).bind(owner, room, operationId).first<Receipt>();
}

export async function writeWorkspaceCloudRevision(
  db: D1Database,
  { owner, room }: Scope,
  expected: number,
  operationId: string,
  requestHash: string,
  root: Record<string, unknown>,
): Promise<boolean> {
  const revision = expected + 1;
  const head = expected === 0
    ? db.prepare(`
        INSERT INTO workspace_sync_heads (owner, room, revision, operation_id)
        VALUES (?, ?, ?, ?) ON CONFLICT (owner, room) DO NOTHING
      `).bind(owner, room, revision, operationId)
    : db.prepare(`
        UPDATE workspace_sync_heads SET revision = ?, operation_id = ?
        WHERE owner = ? AND room = ? AND revision = ?
      `).bind(revision, operationId, owner, room, expected);
  const batch: D1PreparedStatement[] = [head];
  const guard = 'owner = ? AND room = ? AND revision = ? AND operation_id = ?';
  const source = JSON.stringify(root);
  for (let offset = 0, part = 0; offset < source.length; part += 1) {
    let end = Math.min(offset + PART_SIZE, source.length);
    const last = source.charCodeAt(end - 1);
    if (end < source.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    batch.push(db.prepare(`
      INSERT OR IGNORE INTO workspace_sync_chunks (owner, room, revision, part, body)
      SELECT owner, room, revision, ?, ? FROM workspace_sync_heads WHERE ${guard}
    `).bind(part, source.slice(offset, end), owner, room, revision, operationId));
    offset = end;
  }
  batch.push(
    db.prepare(`
      INSERT OR IGNORE INTO workspace_sync_receipts (owner, room, operation_id, revision, request_hash)
      SELECT owner, room, operation_id, revision, ? FROM workspace_sync_heads WHERE ${guard}
    `).bind(requestHash, owner, room, revision, operationId),
    db.prepare(`
      DELETE FROM workspace_sync_chunks WHERE owner = ? AND room = ? AND revision < ?
      AND EXISTS (SELECT 1 FROM workspace_sync_heads WHERE ${guard})
    `).bind(owner, room, revision, owner, room, revision, operationId),
  );
  const [result] = await db.batch(batch) as Array<{ meta: { changes: number } }>;
  return result.meta.changes === 1;
}
