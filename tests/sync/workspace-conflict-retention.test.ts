import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_RESOLVED_WORKSPACE_CONFLICTS,
  retainWorkspaceConflictRecords,
  slimResolvedWorkspaceConflictRecord,
  type WorkspaceConflictRecord,
} from '../../src/services/workspaceSyncQueueCore.ts';

function conflictRecord(overrides: Partial<WorkspaceConflictRecord> = {}): WorkspaceConflictRecord {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    detectedAt: '2026-12-01T00:00:00.000Z',
    remoteUpdatedAt: '2026-12-01T00:00:00.000Z',
    status: 'resolved',
    resolvedAt: '2026-12-02T00:00:00.000Z',
    resolution: 'current',
    pending: {
      version: 1,
      deviceId: 'device-a',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: 'task-1', title: '示例任务' }] },
    },
    ...overrides,
  };
}

test('resolved 副本按内容去重：字段内容相同（键序无关）时只保留最新一条', () => {
  const older = conflictRecord({
    id: 'old',
    resolvedAt: '2026-12-02T00:00:00.000Z',
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: 't1', title: 'A' }], notes: ['x'] },
    },
  });
  const newerSameContentDifferentKeyOrder = conflictRecord({
    id: 'new',
    resolvedAt: '2026-12-05T00:00:00.000Z',
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-04T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z',
      fields: { notes: ['x'], tasks: [{ title: 'A', id: 't1' }] },
    },
  });
  const differentContent = conflictRecord({
    id: 'diff',
    resolvedAt: '2026-12-03T00:00:00.000Z',
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
      fields: { tasks: [{ id: 't1', title: 'B' }] },
    },
  });

  const retained = retainWorkspaceConflictRecords([older, newerSameContentDifferentKeyOrder, differentContent]);
  const historyIds = retained.filter((record) => record.status !== 'active').map((record) => record.id);

  assert.deepEqual(historyIds.sort(), ['diff', 'new']);
});

test('resolved 副本保留上限为 MAX_RESOLVED_WORKSPACE_CONFLICTS，保留最新', () => {
  const records: WorkspaceConflictRecord[] = [];
  for (let index = 0; index < MAX_RESOLVED_WORKSPACE_CONFLICTS + 10; index += 1) {
    records.push(conflictRecord({
      id: `copy-${index}`,
      resolvedAt: `2026-12-03T00:00:${String(index).padStart(2, '0')}.000Z`,
      pending: {
        version: 1, deviceId: 'device-a', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        fields: { tasks: [{ id: `task-${index}` }] },
      },
    }));
  }

  const retained = retainWorkspaceConflictRecords(records);
  const history = retained.filter((record) => record.status !== 'active');

  assert.equal(history.length, MAX_RESOLVED_WORKSPACE_CONFLICTS);
  // Newest slice survives; the oldest ones are dropped.
  assert.ok(history.every((record) => Number(record.id.replace('copy-', '')) >= 10));
});

test('active 冲突不受去重与上限影响，且永远排在列表前面', () => {
  const activeA = conflictRecord({ id: 'active-a', status: 'active', resolvedAt: undefined });
  const activeB = conflictRecord({
    id: 'active-b',
    status: 'active',
    resolvedAt: undefined,
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: 'task-1', title: '示例任务' }] },
    },
  });
  const resolved = conflictRecord({ id: 'resolved-1' });

  const retained = retainWorkspaceConflictRecords([resolved, activeA, activeB]);

  assert.deepEqual(retained.map((record) => record.id), ['active-a', 'active-b', 'resolved-1']);
});

test('旧格式记录（缺少 status 字段）按 active 处理，不会被清理', () => {
  const legacy = conflictRecord({ id: 'legacy', status: undefined, resolvedAt: undefined });
  const resolved = conflictRecord({
    id: 'resolved-same-content',
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: 'task-1', title: '示例任务' }] },
    },
  });

  const retained = retainWorkspaceConflictRecords([legacy, resolved]);
  assert.deepEqual(retained.map((record) => record.id), ['legacy', 'resolved-same-content']);
});

test('瘦身：与当前数据一致的 resolved 字段被剔除，有差异的字段保留', () => {
  const record = conflictRecord({
    id: 'copy',
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: 't1', title: '已与云端一致' }], notes: ['本地特有便签'] },
      baseFields: { tasks: [], notes: [] },
      baseHashes: { tasks: 'hash-tasks', notes: 'hash-notes' },
      forceFields: ['tasks', 'notes'],
    },
  });
  const currentFields = { tasks: [{ id: 't1', title: '已与云端一致' }], notes: ['云端另有内容'] };

  const slimmed = slimResolvedWorkspaceConflictRecord(record, currentFields);

  assert.deepEqual(Object.keys(slimmed.pending.fields), ['notes']);
  assert.deepEqual(slimmed.pending.fields.notes, ['本地特有便签']);
  assert.deepEqual(slimmed.pending.baseFields, { notes: [] });
  assert.deepEqual(slimmed.pending.baseHashes, { notes: 'hash-notes' });
  assert.deepEqual(slimmed.pending.forceFields, ['notes']);
});

test('瘦身：所有字段都与当前一致时结果为空字段集，记录本身仍保留', () => {
  const record = conflictRecord({
    id: 'copy',
    pending: {
      version: 1, deviceId: 'device-a', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { schedules: { '2026-12-01': { items: [], blocks: [] } } },
    },
  });
  const currentFields = { schedules: { '2026-12-01': { blocks: [], items: [] } } };

  const slimmed = slimResolvedWorkspaceConflictRecord(record, currentFields);

  assert.deepEqual(slimmed.pending.fields, {});
  assert.equal(slimmed.id, 'copy');
});
