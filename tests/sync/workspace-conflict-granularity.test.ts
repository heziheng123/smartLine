import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectBlockedEntitiesFromConflictPaths,
  describeWorkspaceConflictPath,
  filterConflictingLeaves,
  mergeWorkspaceFieldChanges,
  parseWorkspaceConflictPath,
  readWorkspacePathValue,
  withWorkspacePathValue,
  writeWorkspacePathValue,
} from '../../src/services/workspaceSyncCore.ts';
import { mergeConflictCopyIntoCurrent } from '../../src/services/workspaceSyncQueueCore.ts';

test('conflict paths parse into field, entity id and property chain', () => {
  assert.deepEqual(parseWorkspaceConflictPath('tasks[one].title'), {
    field: 'tasks',
    entityId: 'one',
    property: 'title',
    isOrder: false,
    isEntity: false,
  });

  const nested = parseWorkspaceConflictPath('tasks[task-1].blocks[block-1].header.date');
  assert.equal(nested.field, 'tasks');
  assert.equal(nested.entityId, 'task-1');
  assert.equal(nested.property, 'blocks[block-1].header.date');

  const order = parseWorkspaceConflictPath('tasks[task].blocks.$order');
  assert.equal(order.isOrder, true);
  assert.equal(order.entityId, 'task');

  const fieldOnly = parseWorkspaceConflictPath('nodes');
  assert.equal(fieldOnly.field, 'nodes');
  assert.equal(fieldOnly.entityId, undefined);
  assert.equal(fieldOnly.property, '');

  assert.equal(describeWorkspaceConflictPath('tasks[one].title'), '实体 one 的 title');
  assert.equal(describeWorkspaceConflictPath('tasks[one].blocks.$order'), '实体 one 的顺序');
});

test('conflict paths collapse into per-field blocked entity sets', () => {
  const blocked = collectBlockedEntitiesFromConflictPaths([
    'tasks[one].title',
    'tasks[one].date',
    'tasks[two].title',
    'nodes[n1].name',
    'nodes',
  ]);
  assert.deepEqual([...blocked.tasks], ['one', 'two']);
  assert.deepEqual([...blocked.nodes], ['n1']);
  // A field-level path without an entity id does not block any entity: the
  // caller still blocks the whole field through the legacy path.
  assert.equal(blocked.other, undefined);
});

test('only conflicting property leaves yield to the cloud; the rest of the merged entity commits', () => {
  const base = [{ id: 'one', title: 'before', date: '2026-09-01' }];
  const local = [{ id: 'one', title: 'local', date: '2026-09-02' }];
  const remote = [{ id: 'one', title: 'remote', date: '2026-09-01' }];
  const merged = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  assert.deepEqual(merged.fields.tasks, [{ id: 'one', title: 'remote', date: '2026-09-02' }]);
  assert.deepEqual(merged.conflicts, ['tasks[one].title']);

  const filtered = filterConflictingLeaves('tasks', merged.fields.tasks, remote, merged.conflicts);
  assert.deepEqual(filtered, [{ id: 'one', title: 'remote', date: '2026-09-02' }]);
});

test('a conflicting nested block property yields without dropping unrelated blocks or fields', () => {
  const base = [{
    id: 'task-1',
    blocks: [
      { id: 'block-1', header: { date: '2026-09-01', title: 'T' } },
      { id: 'block-2', header: { date: '2026-09-01', title: 'B' } },
    ],
  }];
  const local = [{
    id: 'task-1',
    blocks: [
      { id: 'block-1', header: { date: '2026-09-02', title: 'T' } },
      { id: 'block-2', header: { date: '2026-09-03', title: 'B' } },
    ],
  }];
  const remote = [{
    id: 'task-1',
    blocks: [
      { id: 'block-1', header: { date: '2026-09-04', title: 'T' } },
      { id: 'block-2', header: { date: '2026-09-01', title: 'B' } },
    ],
  }];

  const merged = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  assert.deepEqual(merged.conflicts, ['tasks[task-1].blocks[block-1].header.date']);
  const filtered = filterConflictingLeaves('tasks', merged.fields.tasks, remote, merged.conflicts) as Array<{ id: string; blocks: Array<{ id: string; header: { date: string } }> }>;
  // block-1's conflicting date yields to cloud; block-2's local reschedule is kept.
  assert.equal(filtered[0].blocks[0].header.date, '2026-09-04');
  assert.equal(filtered[0].blocks[1].header.date, '2026-09-03');
});

test('a nested list-order conflict keeps clean local edits on the same entity', () => {
  const base = [{ id: 't1', title: 'before', blocks: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }] }];
  const local = [
    { id: 't1', title: 'local title', blocks: [{ id: 'b2' }, { id: 'b1' }, { id: 'b3' }] },
  ];
  const remote = [
    { id: 't1', title: 'before', blocks: [{ id: 'b3' }, { id: 'b1' }, { id: 'b2' }] },
  ];
  const merged = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  assert.deepEqual(merged.conflicts, ['tasks[t1].blocks.$order']);
  assert.deepEqual(merged.fields.tasks, [{
    id: 't1',
    title: 'local title',
    blocks: [{ id: 'b3' }, { id: 'b1' }, { id: 'b2' }],
  }]);

  const filtered = filterConflictingLeaves('tasks', merged.fields.tasks, remote, merged.conflicts) as typeof local;
  assert.equal(filtered[0].title, 'local title');
  assert.deepEqual(filtered[0].blocks.map((block) => block.id), ['b3', 'b1', 'b2']);
});

test('unrelated entities in the same field keep their edits when one entity conflicts', () => {
  const base = [{ id: 'one', title: 'before' }, { id: 'two', title: 'before' }];
  const local = [{ id: 'one', title: 'offline' }, { id: 'two', title: 'local two' }];
  const remote = [{ id: 'one', title: 'remote' }, { id: 'two', title: 'before' }];
  const merged = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  assert.deepEqual(merged.conflicts, ['tasks[one].title']);
  assert.deepEqual(merged.fields.tasks, [
    { id: 'one', title: 'remote' },
    { id: 'two', title: 'local two' },
  ]);

  const filtered = filterConflictingLeaves('tasks', merged.fields.tasks, remote, merged.conflicts);
  assert.deepEqual(filtered, [
    { id: 'one', title: 'remote' },
    { id: 'two', title: 'local two' },
  ]);
});

test('property-level conflict copy recovery only replaces the conflicting property', () => {
  const copyFields = {
    tasks: [{ id: 'one', title: 'copy title', date: '2026-09-02' }],
  };
  const currentFields = {
    tasks: [{ id: 'one', title: 'current title', date: '2026-09-05' }],
  };
  const merged = mergeConflictCopyIntoCurrent(copyFields, currentFields, ['tasks[one].title']);
  assert.deepEqual(merged.tasks, [{ id: 'one', title: 'copy title', date: '2026-09-05' }]);
});

test('entity-level conflict copy recovery still replaces the whole entity', () => {
  const copyFields = { tasks: [{ id: 'one', title: 'copy title', date: '2026-09-02' }] };
  const currentFields = { tasks: [{ id: 'one', title: 'current title', date: '2026-09-05' }] };
  const merged = mergeConflictCopyIntoCurrent(copyFields, currentFields);
  assert.deepEqual(merged.tasks, [{ id: 'one', title: 'copy title', date: '2026-09-02' }]);
});

test('nested property read and write round-trip through block indexes', () => {
  const task = {
    id: 'task-1',
    blocks: [
      { id: 'block-1', header: { date: '2026-09-01', title: 'T' } },
      { id: 'block-2', header: { date: '2026-09-01', title: 'B' } },
    ],
  };
  assert.equal(readWorkspacePathValue(task, 'blocks[block-1].header.date'), '2026-09-01');
  writeWorkspacePathValue(task, 'blocks[block-2].header.title', 'updated');
  assert.equal(task.blocks[1].header.title, 'updated');
});

test('record-keyed paths never mistake a nested bracket for the entity id', () => {
  const schedulePath = 'schedules.2026-09-01.items[item-1].text';
  const parsed = parseWorkspaceConflictPath(schedulePath);
  assert.equal(parsed.field, 'schedules');
  assert.equal(parsed.entityId, undefined);
  assert.equal(parsed.property, '2026-09-01.items[item-1].text');
  assert.equal(collectBlockedEntitiesFromConflictPaths([schedulePath]).schedules, undefined);
  assert.equal(describeWorkspaceConflictPath(schedulePath), '2026-09-01 · items · text');
  assert.equal(
    describeWorkspaceConflictPath('tasks[task-1].blocks[block-1].header.date'),
    '实体 task-1 的 blocks · header · date',
  );
});

test('immutable path writes copy only the containers along the path', () => {
  const header = { date: '2026-09-01', title: 'T' };
  const sibling = { id: 'block-2', header: { date: '2026-09-02', title: 'B' } };
  const task = { id: 'task-1', blocks: [{ id: 'block-1', header }, sibling], title: 'keep' };
  const next = withWorkspacePathValue(task, 'blocks[block-1].header.date', '2026-10-01') as typeof task;
  assert.equal(next.blocks[0].header.date, '2026-10-01');
  assert.equal(header.date, '2026-09-01');
  assert.notEqual(next, task);
  assert.notEqual(next.blocks, task.blocks);
  assert.notEqual(next.blocks[0].header, header);
  // Untouched siblings keep structural sharing.
  assert.equal(next.blocks[1], sibling);
  assert.equal(next.title, 'keep');
  // An unresolvable path returns the input unchanged.
  assert.equal(withWorkspacePathValue(task, 'blocks[missing].header.date', 'x'), task);
  assert.equal(withWorkspacePathValue(task, '', 'x'), task);
});

test('property-level conflict recovery never mutates the current workspace entities in place', () => {
  const liveHeader = { date: '2026-09-05', note: 'live' };
  const liveBlock = { id: 'block-1', header: liveHeader };
  const liveTasks = [{ id: 'one', title: 'current title', blocks: [liveBlock] }];
  const copyTasks = [{
    id: 'one',
    title: 'copy title',
    blocks: [{ id: 'block-1', header: { date: '2026-09-02', note: 'copy' } }],
  }];
  const before = JSON.stringify(liveTasks);
  const merged = mergeConflictCopyIntoCurrent(
    { tasks: copyTasks },
    { tasks: liveTasks },
    ['tasks[one].blocks[block-1].header.date'],
  ) as { tasks: Array<{ id: string; title: string; blocks: Array<{ header: { date: string; note: string } }> }> };
  assert.equal(merged.tasks[0].blocks[0].header.date, '2026-09-02');
  // The non-conflicting title comes from the current workspace, not the copy.
  assert.equal(merged.tasks[0].title, 'current title');
  assert.equal(JSON.stringify(liveTasks), before);
  assert.equal(liveHeader.date, '2026-09-05');
  assert.notEqual(merged.tasks[0], liveTasks[0]);
  assert.notEqual(merged.tasks[0].blocks, liveTasks[0].blocks);
});

test('filterConflictingLeaves leaves nested store objects untouched', () => {
  const localHeader = { date: '2026-09-05', note: 'live' };
  const localTask = { id: 'one', title: 'local', blocks: [{ id: 'block-1', header: localHeader }] };
  const remoteTask = { id: 'one', title: 'remote', blocks: [{ id: 'block-1', header: { date: '2026-09-02', note: 'remote' } }] };
  const merged = mergeWorkspaceFieldChanges(
    { tasks: [{ id: 'one', title: 'base', blocks: [{ id: 'block-1', header: { date: '2026-09-01', note: 'base' } }] }] },
    { tasks: [localTask] },
    { tasks: [remoteTask] },
  );
  const filtered = filterConflictingLeaves('tasks', merged.fields.tasks, [remoteTask], merged.conflicts) as Array<typeof localTask>;
  assert.ok(merged.conflicts.some((path) => path.startsWith('tasks[one].blocks')));
  assert.equal(filtered[0].blocks[0].header.date, '2026-09-02');
  assert.equal(localHeader.date, '2026-09-05');
  assert.notEqual(filtered[0].blocks[0].header, localHeader);
});
