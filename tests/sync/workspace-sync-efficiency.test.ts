import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonValuesEqual } from '../../src/services/workspaceHashCore.ts';
import { workspaceValuesEqual } from '../../src/services/workspaceSyncCore.ts';
import { workspaceQueueRetryDelayMs } from '../../src/services/workspaceSyncQueueFlush.ts';
import { timelineBlocksHaveStructuralIssue } from '../../src/services/workspaceTimelineRepair.ts';
import {
  WORKSPACE_ENTITY_STORAGE_VERSION,
  buildWorkspaceEntityInitializationWrites,
  buildWorkspaceEntityWrites,
  collectStaleWorkspaceEntityTombstones,
  decodeWorkspaceGroupsFromStorage,
  encodeWorkspaceGroupsForStorage,
  encodeWorkspaceStorageFields,
  estimateWorkspaceRootBytes,
  materializeWorkspaceEntityRoot,
  workspaceEntityKey,
  workspaceFieldsMatchEntityProjection,
  workspaceRawFieldForComparison,
} from '../../src/services/workspaceEntityStorage.ts';
import { getWorkspaceSyncDirtyCounter, markWorkspaceSyncDirty } from '../../src/services/workspaceSyncDirty.ts';
import {
  retainWorkspaceConflictRecords,
  upsertWorkspaceConflictRecord,
  type WorkspaceConflictRecord,
} from '../../src/services/workspaceSyncQueueCore.ts';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function legacyEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

test('jsonValuesEqual matches canonical JSON comparison on edge shapes', () => {
  const samples: unknown[] = [
    null, undefined, 0, -0, 1, Number.NaN, Number.POSITIVE_INFINITY, 'x', '', true, false,
    [], [undefined], [null], {}, { a: undefined }, { a: null },
    { a: 1, b: undefined }, { a: 1 }, { b: 2, a: 1 },
    { a: [1, { b: 2 }] }, { a: [1, { b: 2, c: undefined }] },
    [[1, 2], [3]], { a: '1' }, { nested: { list: [{ id: 'b' }, { id: 'a', extra: undefined }] } },
  ];
  for (const left of samples) {
    for (const right of samples) {
      assert.equal(
        jsonValuesEqual(left, right),
        legacyEqual(left, right),
        `mismatch for ${String(left)} vs ${String(right)}`,
      );
      assert.equal(workspaceValuesEqual(left, right), legacyEqual(left, right));
    }
  }
});

test('workspaceValuesEqual short-circuits identical references without copying', () => {
  const large = Array.from({ length: 2000 }, (_, index) => ({
    id: `task-${index}`,
    name: `任务 ${index}`,
    blocks: [{ id: `b-${index}`, type: 'text', content: '正文'.repeat(50) }],
  }));
  const startedAt = performance.now();
  for (let index = 0; index < 50; index += 1) {
    assert.equal(workspaceValuesEqual(large, large), true);
  }
  // Copying/canonicalizing 2000 tasks 50 times would take well over a second;
  // reference short-circuiting keeps the loop in the low-millisecond range.
  assert.ok(performance.now() - startedAt < 250, 'identical reference comparison must not allocate canonical copies');
});

test('workspace queue retry uses exponential backoff with bounded jitter', () => {
  assert.equal(workspaceQueueRetryDelayMs(0, () => 0.5), 1_000);
  assert.equal(workspaceQueueRetryDelayMs(1, () => 0.5), 2_000);
  assert.equal(workspaceQueueRetryDelayMs(2, () => 0.5), 4_000);
  assert.equal(workspaceQueueRetryDelayMs(3, () => 0.5), 8_000);
  assert.equal(workspaceQueueRetryDelayMs(4, () => 0.5), 16_000);
  // Capped at 30 s regardless of attempt count.
  assert.equal(workspaceQueueRetryDelayMs(10, () => 0.5), 30_000);
  // Jitter stays inside ±20 %.
  assert.equal(workspaceQueueRetryDelayMs(0, () => 0), 800);
  assert.equal(workspaceQueueRetryDelayMs(0, () => 1), 1_200);
  assert.ok(workspaceQueueRetryDelayMs(10, () => 1) <= 30_000);
});

test('timeline block structural screen detects invalid or duplicate ids without hashing', () => {
  const clean = {
    timeline: {
      tasks: [{ id: 't1', blocks: [{ id: 'b1' }, { id: 'b2' }] }],
      groups: [], notes: [], milestones: [], lifeStages: [],
    },
  } as never;
  assert.equal(timelineBlocksHaveStructuralIssue(clean), false);

  const duplicate = {
    timeline: {
      tasks: [{ id: 't1', blocks: [{ id: 'same' }, { id: 'same' }] }],
      groups: [], notes: [], milestones: [], lifeStages: [],
    },
  } as never;
  assert.equal(timelineBlocksHaveStructuralIssue(duplicate), true);

  const missing = {
    timeline: {
      tasks: [{ id: 't1', blocks: [{ id: '' }] }],
      groups: [], notes: [], milestones: [], lifeStages: [],
    },
  } as never;
  assert.equal(timelineBlocksHaveStructuralIssue(missing), true);

  // The same block id inside two different tasks is not a structural issue
  // (the repair plan scopes ids per task).
  const crossTask = {
    timeline: {
      tasks: [{ id: 't1', blocks: [{ id: 'shared' }] }, { id: 't2', blocks: [{ id: 'shared' }] }],
      groups: [], notes: [], milestones: [], lifeStages: [],
    },
  } as never;
  assert.equal(timelineBlocksHaveStructuralIssue(crossTask), false);
});

test('entity projection orders equal-order entities by code unit, independent of locale', () => {
  const entity = (id: string, title: string) => ({
    version: 1, field: 'tasks', id, value: { id, title }, order: 0, writeId: 'w',
  });
  const root = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    tasks: [],
    [workspaceEntityKey('tasks', 'a')]: entity('a', 'lower'),
    [workspaceEntityKey('tasks', 'B')]: entity('B', 'upper'),
  };
  // Equal order falls back to id. 'B' (0x42) sorts before 'a' (0x61) in
  // code-unit order; localeCompare in common locales orders 'a' first, which
  // diverged across devices.
  assert.deepEqual(materializeWorkspaceEntityRoot(root).tasks, [
    { id: 'B', title: 'upper' },
    { id: 'a', title: 'lower' },
  ]);
});

function conflictRecord(id: string, fields: Record<string, unknown>): WorkspaceConflictRecord {
  return {
    id,
    detectedAt: '2027-01-01T00:00:00.000Z',
    remoteUpdatedAt: '2027-01-01T00:00:00.000Z',
    status: 'active',
    pending: {
      version: 1,
      deviceId: 'device-a',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      fields,
    },
  };
}

test('conflict fingerprints are persisted on write and still dedupe across key order', () => {
  const first = upsertWorkspaceConflictRecord([], conflictRecord('one', {
    tasks: [{ id: 't1', title: 'A' }],
    notes: ['x'],
  }));
  assert.equal(first.deduped, false);
  assert.match(first.records[0].fingerprint ?? '', /^\{/);
  assert.equal(first.records[0].fingerprint, JSON.stringify({ notes: ['x'], tasks: [{ id: 't1', title: 'A' }] }));

  const sameContentDifferentKeyOrder = upsertWorkspaceConflictRecord(first.records, conflictRecord('two', {
    notes: ['x'],
    tasks: [{ title: 'A', id: 't1' }],
  }));
  assert.equal(sameContentDifferentKeyOrder.deduped, true);
  assert.equal(sameContentDifferentKeyOrder.records.length, 1);

  const retained = retainWorkspaceConflictRecords(first.records);
  assert.equal(retained[0].fingerprint, first.records[0].fingerprint);
});

test('stale entity tombstones are collected by age, live records are kept', () => {
  const root: Record<string, unknown> = {
    metadata: { entityStorageVersion: 1 },
    tasks: [],
    [workspaceEntityKey('tasks', 'live')]: {
      version: 1, field: 'tasks', id: 'live', value: { id: 'live' }, order: 0, writeId: 'w1',
    },
    [workspaceEntityKey('tasks', 'old-delete')]: {
      version: 1, field: 'tasks', id: 'old-delete', deletedAt: '2026-12-01T00:00:00.000Z', writeId: 'w1',
    },
    [workspaceEntityKey('tasks', 'recent-delete')]: {
      version: 1, field: 'tasks', id: 'recent-delete', deletedAt: '2027-01-01T00:00:00.000Z', writeId: 'w1',
    },
  };
  const collected = collectStaleWorkspaceEntityTombstones(root, '2026-12-25T00:00:00.000Z');
  assert.deepEqual(collected, [workspaceEntityKey('tasks', 'old-delete')]);
  assert.equal(collectStaleWorkspaceEntityTombstones(root, '2026-12-25T00:00:00.000Z', 0).length, 0);
});

test('root byte estimate counts UTF-8 bytes (Chinese content is 3 bytes per char)', () => {
  const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const root: Record<string, unknown> = {
    tasks: [{ id: 't1' }],
    metadata: { a: 1 },
  };
  assert.equal(estimateWorkspaceRootBytes(root), utf8(root));
  // 中文标题: UTF-8 byte length exceeds the UTF-16 char length, so a
  // reference based on string length would under-report the 2MB budget.
  const chinese = { name: '中文标题' };
  assert.equal(estimateWorkspaceRootBytes(chinese), utf8(chinese));
  assert.ok(estimateWorkspaceRootBytes(chinese) > JSON.stringify(chinese).length);
  // Non-serializable leaves (e.g. bigint) are skipped instead of throwing.
  assert.equal(estimateWorkspaceRootBytes({ bad: BigInt(1) }), 2);
  assert.equal(estimateWorkspaceRootBytes({}), 2);
});

test('dirty counter advances on every marked change', () => {
  const before = getWorkspaceSyncDirtyCounter();
  markWorkspaceSyncDirty();
  assert.ok(getWorkspaceSyncDirtyCounter() > before);
});

test('schema 12 stores group children as references and rehydrates from tasks', () => {
  const tasks = [
    { id: 't1', name: '项目一', start: '2026-01-01', groupId: 'g1', blocks: [] },
    { id: 't2', name: '项目二', start: '2026-01-02', groupId: 'g1', blocks: [] },
    { id: 't3', name: '独立项目', start: '2026-01-03', blocks: [] },
  ];
  const groups = [
    { id: 'g1', name: '分组', children: [tasks[0], tasks[1]] },
    // A group-only legacy child without a canonical task keeps its full object.
    { id: 'g2', name: '旧分组', children: [{ id: 'orphan', name: '仅分组内', groupId: 'g2' }] },
  ];
  const encoded = encodeWorkspaceGroupsForStorage(groups, tasks) as typeof groups;
  assert.deepEqual(encoded[0].children, [{ id: 't1' }, { id: 't2' }]);
  assert.deepEqual(encoded[1].children, [{ id: 'orphan', name: '仅分组内', groupId: 'g2' }]);
  // Encoding references again is a no-op (same object identity).
  assert.equal(encodeWorkspaceGroupsForStorage(encoded, tasks), encoded);
  assert.deepEqual(decodeWorkspaceGroupsFromStorage(encoded, tasks), groups);
});

test('materialized root rebuilds grouped task copies from references in top-level and sidecar', () => {
  const tasks = [
    { id: 't1', name: '项目一', groupId: 'g1' },
    { id: 't2', name: '项目二', groupId: 'g1' },
  ];
  const groups = [{ id: 'g1', name: '分组', children: [tasks[0], tasks[1]] }];
  const fields = { tasks, groups };
  const storageFields = encodeWorkspaceStorageFields(fields);
  assert.deepEqual(storageFields.groups, [
    { id: 'g1', name: '分组', children: [{ id: 't1' }, { id: 't2' }] },
  ]);
  const root: Record<string, unknown> = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    ...storageFields,
    ...buildWorkspaceEntityInitializationWrites(fields, 'seed'),
  };
  // The group entity record also stores child references only.
  const groupRecord = root[workspaceEntityKey('groups', 'g1')] as { value: { children: unknown[] } };
  assert.deepEqual(groupRecord.value.children, [{ id: 't1' }, { id: 't2' }]);
  const materialized = materializeWorkspaceEntityRoot(root);
  assert.deepEqual(materialized.tasks, tasks);
  assert.deepEqual(materialized.groups, groups);
  assert.equal(workspaceFieldsMatchEntityProjection(root, fields), true);
  assert.deepEqual(workspaceRawFieldForComparison(root, 'groups', materialized.tasks), groups);
  // A stale top-level projection still fails the confirmation check.
  const staleGroups = [{ id: 'g1', name: '分组', children: [{ id: 't1' }] }];
  assert.equal(
    workspaceFieldsMatchEntityProjection({ ...root, groups: staleGroups }, fields),
    false,
  );
});

test('entity writes store group references while diffing full logical group values', () => {
  const beforeTasks = [{ id: 't1', name: '旧名称', groupId: 'g1' }];
  const beforeGroups = [{ id: 'g1', name: '分组', children: beforeTasks }];
  const before = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    tasks: beforeTasks,
    groups: beforeGroups,
  };
  const nextTasks = [{ ...beforeTasks[0], name: '新名称' }];
  const nextGroups = [{ ...beforeGroups[0], children: nextTasks }];
  // Only the renamed task and its group need records; the group record stores
  // references, not a second full task copy.
  const writes = buildWorkspaceEntityWrites(before, { tasks: nextTasks, groups: nextGroups }, 'w2');
  assert.deepEqual(Object.keys(writes).sort(), [
    workspaceEntityKey('groups', 'g1'),
    workspaceEntityKey('tasks', 't1'),
  ].sort());
  assert.deepEqual(writes[workspaceEntityKey('groups', 'g1')].value, {
    id: 'g1', name: '分组', children: [{ id: 't1' }],
  });
  // An unchanged group is not rewritten even though its stored form is slimmer.
  const unchanged = buildWorkspaceEntityWrites(before, { groups: beforeGroups }, 'w3');
  assert.equal(Object.keys(unchanged).length, 0);
});
