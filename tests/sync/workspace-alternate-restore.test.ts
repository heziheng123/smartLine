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
  assert.equal(missingProperty.ok, false);
  if (!missingProperty.ok) assert.match(missingProperty.reason, /找不到位置：missing/);
  const badOrder = applyWorkspaceAlternateToField({}, 'tasks.$order', [{ id: 'a' }]);
  assert.equal(badOrder.ok, false);
});
