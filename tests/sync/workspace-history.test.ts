import assert from 'node:assert/strict';
import test from 'node:test';
import { listWorkspaceDailyHistoryDates, saveWorkspaceDailyHistoryOnce } from '../../src/services/workspaceHistory.ts';
import { workspaceHistoryDateFromKey, workspaceHistoryPrefix } from '../../functions/_lib/r2.ts';
import type { WorkspaceBackup } from '../../src/services/workspaceBackup.ts';
import { DEFAULT_EBB_SETTINGS } from '../../src/ebb/constants.ts';
import { createEmptyLifeMapData } from '../../src/lifeMap/data.ts';

test('daily history retries failures, deduplicates in-flight work and stops after success', async () => {
  const backup: WorkspaceBackup = {
    kind: 'smart-line-workspace', schemaVersion: 10, revision: 1, exportedAt: new Date().toISOString(), deviceId: 'test',
    timeline: { tasks: [], groups: [], notes: [], milestones: [], lifeStages: [] },
    lifeMap: createEmptyLifeMapData(),
    ebb: { reviewTasks: [], inboxItems: [], outlineNodes: [], ebbSettings: DEFAULT_EBB_SETTINGS },
    graph: { nodes: [] }, daily: { schedules: {} }, settings: {},
  };
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { setTimeout, clearTimeout } as unknown as Window & typeof globalThis;
  let requests = 0;
  globalThis.fetch = async (_input, init) => {
    requests++;
    if (requests === 1) throw new TypeError('temporary network failure');
    return new Response(null, { status: init?.method === 'HEAD' ? 404 : 200 });
  };
  try {
    await assert.rejects(saveWorkspaceDailyHistoryOnce(backup), /temporary network failure/);
    await Promise.all([saveWorkspaceDailyHistoryOnce(backup), saveWorkspaceDailyHistoryOnce(backup)]);
    assert.equal(requests, 3);
    await saveWorkspaceDailyHistoryOnce(backup);
    assert.equal(requests, 3);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('daily history list is validated, deduplicated and sorted newest first', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { setTimeout, clearTimeout } as unknown as Window & typeof globalThis;
  globalThis.fetch = async () => Response.json({ dates: ['2026-12-01', 'bad-date', '2026-12-03', '2026-12-01'] });
  try {
    assert.deepEqual(await listWorkspaceDailyHistoryDates(), ['2026-12-03', '2026-12-01']);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('daily history list surfaces server errors and non-list payloads', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.window = { setTimeout, clearTimeout } as unknown as Window & typeof globalThis;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'R2 storage is not configured.' }), { status: 503 });
    await assert.rejects(listWorkspaceDailyHistoryDates(), /R2 storage is not configured/);
    globalThis.fetch = async () => Response.json({ unexpected: true });
    assert.deepEqual(await listWorkspaceDailyHistoryDates(), []);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  }
});

test('only valid daily history keys map to dates', () => {
  const prefix = workspaceHistoryPrefix('user-1');
  assert.equal(workspaceHistoryDateFromKey(prefix, `${prefix}2026-12-31.json`), '2026-12-31');
  assert.equal(workspaceHistoryDateFromKey(prefix, `${prefix}2026-13-01.json`), null);
  assert.equal(workspaceHistoryDateFromKey(prefix, `${prefix}2026-12-31.txt`), null);
  assert.equal(workspaceHistoryDateFromKey(prefix, `${prefix}nested/2026-12-31.json`), null);
  assert.equal(workspaceHistoryDateFromKey(prefix, 'users/other/workspace-history/2026-12-31.json'), null);
});
