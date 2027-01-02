import assert from 'node:assert/strict';
import test from 'node:test';
import { applyWorkspaceAlternateToField } from '../../src/services/workspaceSyncCore.ts';

test('a saved leaf value is written back at its recorded property path', () => {
  const current = {
    tasks: [{ id: 'task-a', name: '现在', blocks: [] }],
    notes: [],
  };
  const before = JSON.stringify(current);
  const result = applyWorkspaceAlternateToField(current.tasks, 'tasks[task-a].name', '本地旧名字');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [{ id: 'task-a', name: '本地旧名字', blocks: [] }]);
  assert.equal(JSON.stringify(current), before, 'current value must not be mutated');
});

test('a nested schedule item property is restored without touching siblings', () => {
  const schedule = {
    date: '2026-09-01',
    items: [
      { id: 'item-1', text: '当前文本' },
      { id: 'item-2', text: '另一条' },
    ],
  };
  const result = applyWorkspaceAlternateToField(
    { '2026-09-01': schedule },
    'schedules.2026-09-01.items[item-1].text',
    '本地旧文本',
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const restored = result.value as Record<string, { items: Array<{ id: string; text: string }> }>;
  assert.equal(restored['2026-09-01'].items[0].text, '本地旧文本');
  assert.equal(restored['2026-09-01'].items[1].text, '另一条');
  assert.equal(schedule.items[0].text, '当前文本', 'current schedule must not be mutated');
});

test('an entity-level alternate replaces only that entity', () => {
  const tasks = [
    { id: 'task-a', name: '现在' },
    { id: 'task-b', name: '保留' },
  ];
  const result = applyWorkspaceAlternateToField(tasks, 'tasks[task-a]', { id: 'task-a', name: '旧版本' });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [
    { id: 'task-a', name: '旧版本' },
    { id: 'task-b', name: '保留' },
  ]);
});

test('order conflicts reorder the current list and keep unknown entities at the end', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const result = applyWorkspaceAlternateToField(tasks, 'tasks.$order', [{ id: 'b' }, { id: 'a' }]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [{ id: 'b' }, { id: 'a' }, { id: 'c' }]);
});

test('nested order conflicts reorder only the nested entity list', () => {
  const tasks = [
    { id: 't1', blocks: [{ id: 'b1' }, { id: 'b2' }] },
    { id: 't2', blocks: [{ id: 'b3' }] },
  ];
  const result = applyWorkspaceAlternateToField(tasks, 'tasks[t1].blocks.$order', [{ id: 'b2' }, { id: 'b1' }]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual((result.value as typeof tasks)[0].blocks, [{ id: 'b2' }, { id: 'b1' }]);
  assert.deepEqual((result.value as typeof tasks)[1].blocks, [{ id: 'b3' }]);
});

test('unrecoverable paths report a readable reason instead of throwing', () => {
  const tasks = [{ id: 'task-a', name: '现在' }];
  const missingEntity = applyWorkspaceAlternateToField(tasks, 'tasks[gone].name', '旧');
  assert.equal(missingEntity.ok, false);
  if (!missingEntity.ok) assert.match(missingEntity.reason, /已找不到记录 gone/);
  const missingProperty = applyWorkspaceAlternateToField(tasks, 'tasks[task-a].missing', '旧');
  assert.deepEqual(missingProperty, { ok: true, value: [{ ...tasks[0], missing: '旧' }] });
  const badOrder = applyWorkspaceAlternateToField({}, 'tasks.$order', [{ id: 'a' }]);
  assert.equal(badOrder.ok, false);
});

test('a deletion alternate removes the recorded array entity instead of leaving an empty slot', () => {
  const tasks = [
    { id: 'task-a', name: '保留' },
    { id: 'task-b', name: '当前有' },
  ];
  const result = applyWorkspaceAlternateToField(tasks, 'tasks[task-b]', undefined);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [{ id: 'task-a', name: '保留' }]);
  assert.equal(tasks.length, 2, 'current value must not be mutated');
});

test('a deletion alternate removes a nested list entity and an object property', () => {
  const tasks = [
    { id: 't1', name: '任务', blocks: [{ id: 'b1' }, { id: 'b2' }] },
  ];
  const nested = applyWorkspaceAlternateToField(tasks, 'tasks[t1].blocks[b2]', undefined);
  assert.equal(nested.ok, true);
  if (!nested.ok) return;
  assert.deepEqual((nested.value as typeof tasks)[0].blocks, [{ id: 'b1' }]);

  const property = applyWorkspaceAlternateToField(
    [{ id: 't1', name: '任务', note: '删掉我' }],
    'tasks[t1].note',
    undefined,
  );
  assert.equal(property.ok, true);
  if (!property.ok) return;
  const restored = (property.value as Array<Record<string, unknown>>)[0];
  assert.equal('note' in restored, false);
  assert.equal(restored.name, '任务');
});

test('a deletion alternate for an already absent entity succeeds without changing data', () => {
  const tasks = [{ id: 'task-a', name: '保留' }];
  const result = applyWorkspaceAlternateToField(tasks, 'tasks[task-gone]', undefined);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, tasks);
});

test('an entity alternate restores an entity that the other side deleted', () => {
  const tasks = [{ id: 'task-a', name: '保留' }];
  const result = applyWorkspaceAlternateToField(tasks, 'tasks[task-b]', { id: 'task-b', name: '找回' });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [
    { id: 'task-a', name: '保留' },
    { id: 'task-b', name: '找回' },
  ]);
});

test('a record-keyed alternate recreates a day that the other side deleted', () => {
  const result = applyWorkspaceAlternateToField({}, 'schedules.2026-09-01', { items: [{ id: 'i1' }] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, { '2026-09-01': { items: [{ id: 'i1' }] } });
});
