import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mergeConflictCopyIntoCurrent,
  upsertWorkspaceConflictRecord,
  type WorkspaceConflictRecord,
} from '../../src/services/workspaceSyncQueueCore.ts';

function pendingOf(fields: Partial<Record<string, unknown>>, updatedAt = '2026-12-01T00:00:00.000Z') {
  return {
    version: 1 as const,
    deviceId: 'device-a',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
    fields,
  };
}

function activeRecord(id: string, fields: Partial<Record<string, unknown>>): WorkspaceConflictRecord {
  return {
    id,
    detectedAt: '2026-12-01T00:00:00.000Z',
    remoteUpdatedAt: '2026-12-01T00:00:00.000Z',
    status: 'active',
    pending: pendingOf(fields),
  };
}

test('生成端去重：内容相同（键序无关）的 active 冲突不新增记录，只刷新时间与快照', () => {
  const existing = activeRecord('a', { tasks: [{ id: 't1' }] });
  const incoming: WorkspaceConflictRecord = {
    ...activeRecord('b', { tasks: [{ id: 't1' }] }),
    detectedAt: '2026-12-09T00:00:00.000Z',
    remoteUpdatedAt: '2026-12-08T00:00:00.000Z',
    pending: pendingOf({ tasks: [{ id: 't1' }] }, '2026-12-09T00:00:00.000Z'),
  };

  const { records, deduped } = upsertWorkspaceConflictRecord([existing], incoming);

  assert.equal(deduped, true);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'a');
  assert.equal(records[0].detectedAt, '2026-12-09T00:00:00.000Z');
  assert.deepEqual(records[0].pending.fields, { tasks: [{ id: 't1' }] });
});

test('生成端去重：内容不同的冲突照常新增', () => {
  const existing = activeRecord('a', { tasks: [{ id: 't1' }] });
  const incoming = activeRecord('b', { tasks: [{ id: 't2' }] });

  const { records, deduped } = upsertWorkspaceConflictRecord([existing], incoming);

  assert.equal(deduped, false);
  assert.deepEqual(records.map((record) => record.id), ['b', 'a']);
});

test('生成端去重：与已解决副本内容相同时不再生成新记录', () => {
  const resolved: WorkspaceConflictRecord = {
    ...activeRecord('resolved-1', { notes: ['x'] }),
    status: 'resolved',
    resolvedAt: '2026-12-02T00:00:00.000Z',
    resolution: 'current',
  };
  const incoming = activeRecord('new', { notes: ['x'] });

  const { records, deduped } = upsertWorkspaceConflictRecord([resolved], incoming);

  assert.equal(deduped, true);
  assert.deepEqual(records.map((record) => record.id), ['resolved-1']);
  assert.equal((records[0] as WorkspaceConflictRecord).status, 'resolved');
});

test('实体级合并：副本覆盖同 id 实体，找回缺失实体，保留副本外的新实体', () => {
  const copyTasks = [
    { id: 't1', title: '副本里的旧标题' },
    { id: 't2', title: '被丢失的任务' },
  ];
  const currentTasks = [
    { id: 't1', title: '当前的新标题' },
    { id: 't3', title: '副本之后新增的任务' },
  ];

  const merged = mergeConflictCopyIntoCurrent(
    { tasks: copyTasks },
    { tasks: currentTasks },
  );

  assert.deepEqual(merged.tasks, [
    { id: 't1', title: '副本里的旧标题' },
    { id: 't3', title: '副本之后新增的任务' },
    { id: 't2', title: '被丢失的任务' },
  ]);
});

test('实体级合并：当前为空数组时整个找回副本内容', () => {
  const merged = mergeConflictCopyIntoCurrent(
    { nodes: [{ id: 'n1', name: '知识节点' }] },
    { nodes: [] },
  );
  assert.deepEqual(merged.nodes, [{ id: 'n1', name: '知识节点' }]);
});

test('实体级合并：副本元素缺少 id 时整体替换（保守回退）', () => {
  const merged = mergeConflictCopyIntoCurrent(
    { inboxItems: [{ text: '无 id 的收集箱条目' }] },
    { inboxItems: [{ id: 'i1', text: '当前条目' }] },
  );
  assert.deepEqual(merged.inboxItems, [{ text: '无 id 的收集箱条目' }]);
});

test('实体级合并：日程按日期合并，副本日期覆盖当前，其他日期保留', () => {
  const merged = mergeConflictCopyIntoCurrent(
    { schedules: { '2026-12-01': { items: ['副本版本'], blocks: [] } } },
    { schedules: { '2026-12-01': { items: ['当前版本'], blocks: [] }, '2026-12-02': { items: ['当前独有'], blocks: [] } } },
  );
  assert.deepEqual(merged.schedules, {
    '2026-12-01': { items: ['副本版本'], blocks: [] },
    '2026-12-02': { items: ['当前独有'], blocks: [] },
  });
});

test('实体级合并：设置类对象整体替换，不逐键合并', () => {
  const merged = mergeConflictCopyIntoCurrent(
    { ebbSettings: { maxPerDay: 1 } },
    { ebbSettings: { maxPerDay: 3, extra: true } },
  );
  assert.deepEqual(merged.ebbSettings, { maxPerDay: 1 });
});
