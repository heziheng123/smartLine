import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_ACTIVE_WORKSPACE_CONFLICTS,
  MAX_RESOLVED_WORKSPACE_CONFLICTS,
  MAX_WORKSPACE_CONFLICT_RECORD_BYTES,
  compactWorkspaceConflictRecord,
  isActiveWorkspaceConflict,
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

test('active 冲突超过上限 5 条时保留最新 5 条，其余降级进恢复归档', () => {
  const records: WorkspaceConflictRecord[] = Array.from({ length: MAX_ACTIVE_WORKSPACE_CONFLICTS + 2 }, (_, index) => ({
    id: `active-${index}`,
    detectedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
    remoteUpdatedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
    status: 'active',
    pending: {
      version: 1,
      deviceId: 'device-a',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: `task-${index}`, title: `冲突 ${index}` }] },
    },
  }));

  const retained = retainWorkspaceConflictRecords(records);
  const active = retained.filter((record) => record.status === 'active');
  const archived = retained.filter((record) => record.status !== 'active');

  assert.equal(active.length, MAX_ACTIVE_WORKSPACE_CONFLICTS);
  // Newest five stay active in their original order.
  assert.deepEqual(active.map((record) => record.id), [
    'active-2', 'active-3', 'active-4', 'active-5', 'active-6',
  ]);
  // Oldest overflow copies stay recoverable in the archive instead of vanishing.
  assert.deepEqual(archived.map((record) => record.id).sort(), [
    'active-0', 'active-1',
  ]);
  assert.ok(archived.every((record) => record.status === 'discarded'));
});

test('只有待处理（active / 未标注状态）冲突才算待处理，归档与降级副本不再阻塞同步状态', () => {
  assert.equal(isActiveWorkspaceConflict({ status: 'active' }), true);
  assert.equal(isActiveWorkspaceConflict({ status: undefined }), true);
  assert.equal(isActiveWorkspaceConflict({ status: 'resolved' }), false);
  assert.equal(isActiveWorkspaceConflict({ status: 'discarded' }), false);

  const records: WorkspaceConflictRecord[] = Array.from({ length: MAX_ACTIVE_WORKSPACE_CONFLICTS + 1 }, (_, index) => ({
    id: `active-${index}`,
    detectedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
    remoteUpdatedAt: `2026-12-0${index + 1}T00:00:00.000Z`,
    status: 'active',
    pending: {
      version: 1,
      deviceId: 'device-a',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: [{ id: `task-${index}`, title: `冲突 ${index}` }] },
    },
  }));
  const retained = retainWorkspaceConflictRecords(records);
  assert.equal(retained.filter(isActiveWorkspaceConflict).length, MAX_ACTIVE_WORKSPACE_CONFLICTS);
  assert.equal(retained.filter((record) => !isActiveWorkspaceConflict(record)).length, 1);
});

test('冲突副本按冲突路径只保留涉及的实体，其余字段与实体丢弃', () => {
  const makeTasks = () => Array.from({ length: 30 }, (_, index) => ({
    id: `task-${index}`,
    name: `任务 ${index}`,
    blocks: [{ id: `block-${index}`, header: { date: '2026-12-01' }, body: '内容'.repeat(10) }],
  }));
  const record = conflictRecord({
    id: 'compact-entity',
    status: 'active',
    resolvedAt: undefined,
    pending: {
      version: 1,
      deviceId: 'device-a',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      fields: { tasks: makeTasks(), notes: [{ id: 'note-1', name: '未冲突字段' }] },
      baseFields: { tasks: makeTasks(), notes: [] },
      baseHashes: { tasks: 'hash-tasks', notes: 'hash-notes' },
    },
    remoteFields: { tasks: makeTasks(), notes: [{ id: 'note-1', name: '远端' }] },
    conflictingFields: ['tasks'],
    conflictPaths: ['tasks[task-7].name', 'tasks[task-7].blocks[block-7].header.date'],
  });

  const compacted = compactWorkspaceConflictRecord(record, record.conflictingFields, record.conflictPaths);

  assert.deepEqual(Object.keys(compacted.pending.fields), ['tasks']);
  assert.deepEqual((compacted.pending.fields.tasks as Array<{ id: string }>).map((task) => task.id), ['task-7']);
  assert.deepEqual((compacted.pending.baseFields?.tasks as Array<{ id: string }>).map((task) => task.id), ['task-7']);
  assert.deepEqual((compacted.remoteFields?.tasks as Array<{ id: string }>).map((task) => task.id), ['task-7']);
  assert.deepEqual(compacted.pending.forceFields, undefined);
  assert.equal(compacted.pending.baseHashes?.notes, undefined);
});

test('冲突副本超出单条字节上限时依次丢弃远端对照、基线，最后丢弃超大字段', () => {
  const hugeText = '超长内容'.repeat(MAX_WORKSPACE_CONFLICT_RECORD_BYTES / 8);
  const record = conflictRecord({
    id: 'compact-budget',
    status: 'active',
    resolvedAt: undefined,
    pending: {
      version: 1,
      deviceId: 'device-a',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      fields: {
        notes: [{ id: 'note-huge', text: hugeText }],
        tasks: [{ id: 'task-small', name: '小任务' }],
      },
      baseFields: {
        notes: [{ id: 'note-huge', text: '基线' }],
        tasks: [{ id: 'task-small', name: '旧任务' }],
      },
    },
    remoteFields: {
      notes: [{ id: 'note-huge', text: '远端' }],
      tasks: [{ id: 'task-small', name: '远端旧任务' }],
    },
    conflictingFields: ['notes', 'tasks'],
  });

  const compacted = compactWorkspaceConflictRecord(record, record.conflictingFields);

  // The oversized notes field is dropped and flagged; the small field survives.
  assert.deepEqual(compacted.truncatedFields, ['notes']);
  assert.deepEqual(Object.keys(compacted.pending.fields), ['tasks']);
  assert.equal(compacted.remoteFields, undefined);
  assert.equal(compacted.pending.baseFields?.notes, undefined);
  assert.ok(
    JSON.stringify(compacted.pending.fields).length < MAX_WORKSPACE_CONFLICT_RECORD_BYTES,
  );
});
