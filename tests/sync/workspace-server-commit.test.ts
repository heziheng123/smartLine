import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createSessionCookie } from '../../functions/_lib/session.ts';
import { writeWorkspaceCloudRevision } from '../../functions/_lib/workspaceSyncStore.ts';
import { onRequestGet, onRequestPut } from '../../functions/api/workspace-sync/[room].ts';
import { mergeWorkspaceFieldChanges } from '../../src/services/workspaceSyncCore.ts';
import { createWhiteboardD1 } from '../fixtures/whiteboard-d1';

test('workspace commits reject a stale concurrent write and retry once over the newer data', async () => {
  const { db, sqlite } = createWhiteboardD1((database) => database.exec(
    readFileSync(new URL('../../migrations/0004_workspace_sync.sql', import.meta.url), 'utf8'),
  ));
  try {
    const scope = { owner: '12345', room: 'workspace-gh_12345-concurrent' };
    const origin = 'https://smartline.example';
    const url = `${origin}/api/workspace-sync/${scope.room}`;
    const env = {
      SMARTLINE_SESSION_SECRET: 'workspace-transaction-test-session-secret',
      WORKSPACE_SYNC_DB: db,
      WORKSPACE_SYNC_ROOMS: scope.room,
    };
    const cookie = (await createSessionCookie(scope.owner, 'tester', env)).split(';')[0]!;
    const headers = { Cookie: cookie, Origin: origin, 'X-SmartLine-Account': 'gh_12345' };
    const params = { room: scope.room };
    const task = { id: 'shared', name: 'Original', color: '#000000' };
    const metadata = { schemaVersion: 12, minimumWriterSchemaVersion: 12, writerProtocolVersion: 1 };
    const longText = `a${'🗓'.repeat(70_000)}`;
    await writeWorkspaceCloudRevision(db, scope, 0, crypto.randomUUID(), 'seed', { tasks: [task], metadata, notes: [longText] });
    const put = (revision: number, operationId: string, set: Record<string, unknown>) => onRequestPut({
      env,
      params,
      request: new Request(url, { method: 'PUT', headers, body: JSON.stringify({ revision, operationId, set, remove: [] }) }),
    });
    const operationA = crypto.randomUUID();
    const operationB = crypto.randomUUID();
    const [first, second] = await Promise.all([
      put(1, operationA, { tasks: [{ ...task, name: 'New title' }] }),
      put(1, operationB, { tasks: [{ ...task, color: '#abcdef' }] }),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409]);
    const winner = first.ok ? { ...task, name: 'New title' } : { ...task, color: '#abcdef' };
    const loser = first.ok ? { ...task, color: '#abcdef' } : { ...task, name: 'New title' };
    const recoveredReceipt = await put(1, first.ok ? operationA : operationB, { tasks: [winner] });
    assert.deepEqual(await recoveredReceipt.json(), { revision: 2 });
    const rebased = mergeWorkspaceFieldChanges({ tasks: [loser] }, { tasks: [task] }, { tasks: [winner] });
    assert.deepEqual(rebased.conflicts, []);
    assert.equal((await put(2, first.ok ? operationB : operationA, rebased.fields)).status, 200);
    const outdated = await put(3, crypto.randomUUID(), { metadata: { ...metadata, schemaVersion: 11 } });
    assert.equal(outdated.status, 409);
    const latest = await onRequestGet({ env, params, request: new Request(url, { headers }) });
    assert.deepEqual(await latest.json(), {
      revision: 3,
      root: { tasks: [{ ...task, color: '#abcdef', name: 'New title' }], metadata, notes: [longText] },
    });
    const unchanged = await onRequestGet({
      env, params, request: new Request(url, { headers: { ...headers, 'If-None-Match': '"workspace-3"' } }),
    });
    assert.equal(unchanged.status, 304);
  } finally {
    sqlite.close();
  }
});
