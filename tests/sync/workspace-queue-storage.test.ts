import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKSPACE_QUEUE_DELTA_MAX_ENTRIES,
  WORKSPACE_QUEUE_META_KEY,
  WORKSPACE_QUEUE_RECORD_PREFIX,
  composeQueueDeltaValue,
  diffQueueEntityArrays,
  estimateQueueJsonBytes,
  readPendingStorage,
  writePendingStorage,
  type ComposedPendingStorage,
  type PendingStorageWriteInput,
  type QueueStorageAdapter,
} from '../../src/services/workspaceQueueStorageV2.ts';

function createMemoryStorage(): QueueStorageAdapter & {
  records: Map<string, unknown>;
  writes: Array<{ key: string; bytes: number }>;
} {
  const records = new Map<string, unknown>();
  const writes: Array<{ key: string; bytes: number }> = [];
  return {
    records,
    writes,
    async getItem<T>(key: string): Promise<T | null> {
      if (!records.has(key)) return null;
      // Structured clone like IndexedDB so tests never rely on shared references.
      return structuredClone(records.get(key)) as T;
    },
    async setItem<T>(key: string, value: T): Promise<T> {
      records.set(key, structuredClone(value));
      writes.push({ key, bytes: estimateQueueJsonBytes(value) });
      return value;
    },
    async removeItem(key: string): Promise<void> {
      records.delete(key);
    },
    async keys(): Promise<string[]> {
      return [...records.keys()];
    },
  };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

function assertEquivalent(actual: unknown, expected: unknown): void {
  assert.equal(canonicalJson(actual), canonicalJson(expected));
}

function makeTask(index: number): Record<string, unknown> {
  return {
    id: `task-${index}`,
    name: `项目 ${index}`,
    start: '2027-01-01',
    end: '2027-01-05',
    color: '#93c5fd',
    completed: false,
    blocks: [{
      type: 'smart-task',
      id: `block-${index}`,
      header: { title: `块 ${index}`, isCompleted: false, date: '2027-01-01' },
      body: '内容'.repeat(20),
    }],
  };
}

function makeInput(
  fields: Record<string, unknown>,
  baseFields: Record<string, unknown>,
  revision: number,
): PendingStorageWriteInput {
  return {
    generation: revision,
    writeId: `write-${revision}`,
    deviceId: 'device-a',
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: `2027-01-02T00:00:0${revision % 10}.000Z`,
    fields,
    baseFields,
    origin: 'user',
  };
}

async function writeAndRead(
  storage: QueueStorageAdapter,
  input: PendingStorageWriteInput,
  previous: ComposedPendingStorage | null,
): Promise<ComposedPendingStorage> {
  const written = await writePendingStorage(storage, input, previous);
  const read = await readPendingStorage(storage);
  assert.ok(read, 'pending storage must be readable');
  assertEquivalent(read.fields, input.fields);
  if (input.baseFields) assertEquivalent(read.baseFields, input.baseFields);
  // The in-memory state returned by the writer must agree with the durable one.
  assertEquivalent(written.fields, input.fields);
  return read;
}

test('diffQueueEntityArrays reports only structurally changed entities', () => {
  const previous = [makeTask(1), makeTask(2), makeTask(3)];
  // Recreate every object (like groups.map(group => ({ ...group }))) but change one.
  const next = previous.map((task, index) => (
    index === 1 ? { ...structuredClone(task), name: '改名' } : structuredClone(task)
  ));
  const diff = diffQueueEntityArrays(previous, next);
  assert.ok(diff);
  assert.equal(diff.entries.length, 1);
  assert.equal(diff.entries[0].id, 'task-2');
  assert.equal(diff.explicitOrder, undefined);
  assert.equal(diff.addedOrDeleted, false);
});

test('diffQueueEntityArrays keeps append order implicit and flags middle insertion', () => {
  const previous = [makeTask(1), makeTask(2)];
  const appended = diffQueueEntityArrays(previous, [...previous, makeTask(3)]);
  assert.ok(appended);
  assert.equal(appended.entries.length, 1);
  assert.equal(appended.explicitOrder, undefined);

  const inserted = diffQueueEntityArrays(previous, [makeTask(1), makeTask(3), makeTask(2)]);
  assert.ok(inserted);
  assert.deepEqual(inserted.explicitOrder, ['task-1', 'task-3', 'task-2']);

  const reordered = diffQueueEntityArrays(previous, [makeTask(2), makeTask(1)]);
  assert.ok(reordered);
  assert.equal(reordered.entries.length, 0);
  assert.deepEqual(reordered.explicitOrder, ['task-2', 'task-1']);
});

test('single entity edits persist as small deltas instead of rewriting the field', async () => {
  const storage = createMemoryStorage();
  const baseTasks = Array.from({ length: 600 }, (_, index) => makeTask(index));
  const firstTasks = [...baseTasks, makeTask(600)];
  const first = await writeAndRead(storage, makeInput({ tasks: firstTasks }, { tasks: baseTasks }, 1), null);
  assert.equal(first.meta.fields.tasks.value.kind, 'delta');
  assert.equal(first.meta.fields.tasks.value.origin, 'base');

  const editStart = storage.writes.length;
  const nextTasks = firstTasks.map((task) => (
    task.id === 'task-300' ? { ...task, name: '只改一个' } : task
  ));
  const second = await writeAndRead(
    storage,
    makeInput({ tasks: nextTasks }, { tasks: baseTasks }, 2),
    first,
  );
  assert.equal(second.meta.fields.tasks.value.kind, 'delta');
  const writeBytes = storage.writes.slice(editStart).reduce((total, write) => total + write.bytes, 0);
  // The entire tasks field is several hundred KB; one entity edit must stay tiny.
  assert.ok(writeBytes < 8 * 1024, `edit wrote ${writeBytes} bytes`);
  assert.ok(estimateQueueJsonBytes(nextTasks) > 150 * 1024);
  // Only one revision of task records remains after cleanup.
  const taskRecords = [...storage.records.keys()].filter((key) => key.includes('|tasks|delta'));
  assert.equal(taskRecords.length, 1);
});

test('large structural rewrites compact the delta while preserving the exact value', async () => {
  const storage = createMemoryStorage();
  const baseTasks = Array.from({ length: 300 }, (_, index) => makeTask(index));
  let current = await writeAndRead(storage, makeInput({ tasks: baseTasks }, { tasks: baseTasks }, 1), null);

  for (let revision = 2; revision <= WORKSPACE_QUEUE_DELTA_MAX_ENTRIES + 20; revision += 1) {
    const id = `task-${revision % 300}`;
    const value = baseTasks.map((task) => (task.id === id ? { ...task, name: `第 ${revision} 次` } : task));
    current = await writeAndRead(
      storage,
      makeInput({ tasks: value }, { tasks: baseTasks }, revision),
      current,
    );
  }
  const finalRef = current.meta.fields.tasks.value;
  // The delta was compacted into a snapshot; edits after compaction start a
  // new (small) delta anchored to that snapshot.
  assert.ok(finalRef.kind === 'snapshot' || finalRef.origin === 'snapshot');
  assert.ok([...storage.records.keys()].some((key) => key.includes('|tasks|snap')));
  // The byte budget compacts the delta at roughly 60 entries; edits after the
  // last compaction form a small fresh delta anchored to that snapshot.
  assert.ok((current.deltas.tasks?.entries.length ?? 0) <= 70);
  const taskRecords = [...storage.records.keys()].filter((key) => key.includes('|tasks|'));
  // base + snapshot, plus at most one delta since compaction: old deltas are gone.
  assert.ok(taskRecords.length <= 3, `unexpected task records: ${taskRecords.join(', ')}`);
});

test('many small entity edits compact by entry count', async () => {
  const storage = createMemoryStorage();
  const base = Array.from({ length: 400 }, (_, index) => ({ id: `e-${index}`, n: index }));
  let current = await writeAndRead(storage, makeInput({ items: base }, { items: base }, 1), null);
  for (let revision = 2; revision <= WORKSPACE_QUEUE_DELTA_MAX_ENTRIES + 6; revision += 1) {
    const id = `e-${revision}`;
    const value = base.map((entity) => (entity.id === id ? { ...entity, n: revision } : entity));
    current = await writeAndRead(storage, makeInput({ items: value }, { items: base }, revision), current);
  }
  const ref = current.meta.fields.items.value;
  assert.ok(ref.kind === 'snapshot' || ref.origin === 'snapshot');
  assert.ok([...storage.records.keys()].some((key) => key.includes('|items|snap')));
});

test('deletions, insertions and reorders round-trip through delta records', async () => {
  const storage = createMemoryStorage();
  const base = Array.from({ length: 6 }, (_, index) => makeTask(index));
  let current = await writeAndRead(storage, makeInput({ tasks: base }, { tasks: base }, 1), null);

  // Delete two tasks.
  const afterDelete = base.filter((task) => task.id !== 'task-1' && task.id !== 'task-4');
  current = await writeAndRead(storage, makeInput({ tasks: afterDelete }, { tasks: base }, 2), current);
  assert.equal(current.meta.fields.tasks.value.kind, 'delta');

  // Reorder remaining and insert one in the middle.
  const inserted = makeTask(99);
  const reordered = [afterDelete[2], inserted, ...afterDelete.slice(0, 2), afterDelete[3]];
  current = await writeAndRead(storage, makeInput({ tasks: reordered }, { tasks: base }, 3), current);
  assert.deepEqual(current.deltas.tasks.order, reordered.map((task) => task.id));

  // A later edit keeps the explicit order valid.
  const edited = reordered.map((task) => (task.id === 'task-99' ? { ...task, name: '后来改名' } : task));
  current = await writeAndRead(storage, makeInput({ tasks: edited }, { tasks: base }, 4), current);
  assert.deepEqual(current.deltas.tasks.order, edited.map((task) => task.id));
});

test('changing the merge baseline re-anchors deltas to the new base', async () => {
  const storage = createMemoryStorage();
  const base = Array.from({ length: 10 }, (_, index) => makeTask(index));
  const pending = base.map((task) => (task.id === 'task-2' ? { ...task, name: '本地修改' } : task));
  const first = await writeAndRead(storage, makeInput({ tasks: pending }, { tasks: base }, 1), null);
  assert.equal(first.meta.fields.tasks.value.kind, 'delta');
  assert.equal(first.meta.fields.tasks.value.origin, 'base');

  // Rebase baseline to a cloud-confirmed value that already moved task-5.
  const rebasedBase = base.map((task) => (task.id === 'task-5' ? { ...task, completed: true } : task));
  const rebased = await writeAndRead(
    storage,
    makeInput({ tasks: pending }, { tasks: rebasedBase }, 2),
    first,
  );
  assert.equal(rebased.meta.fields.tasks.value.kind, 'delta');
  assertEquivalent(rebased.baseFields?.tasks, rebasedBase);
  // The delta now describes the difference against the new baseline.
  const entryIds = rebased.deltas.tasks.entries.map((entry) => entry.id).sort();
  assert.deepEqual(entryIds, ['task-2', 'task-5']);
});

test('snapshot-encoded fields switch to deltas once an entity array changes', async () => {
  const storage = createMemoryStorage();
  const pending = [makeTask(1), { ...makeTask(2), name: '改' }];
  // Non-entity base forces the first write into snapshot mode.
  const first = await writeAndRead(
    storage,
    makeInput({ tasks: pending, groups: [{ id: 'g', name: '组' }] }, { tasks: null, groups: [] }, 1),
    null,
  );
  assert.equal(first.meta.fields.tasks.value.kind, 'snapshot');
  assert.equal(first.meta.fields.groups.value.kind, 'delta');

  const second = await writeAndRead(
    storage,
    makeInput(
      { tasks: pending.map((task) => (task.id === 'task-2' ? { ...task, name: '再改' } : task)), groups: [{ id: 'g', name: '组' }] },
      { tasks: pending, groups: [{ id: 'g', name: '组' }] },
      2,
    ),
    first,
  );
  assert.equal(second.meta.fields.tasks.value.kind, 'delta');
  assert.equal(second.meta.fields.tasks.value.origin, 'snapshot');
  assertEquivalent(second.fields.tasks, pending.map((task) => (task.id === 'task-2' ? { ...task, name: '再改' } : task)));
});

test('non-entity and object fields round-trip and unchanged values reuse records', async () => {
  const storage = createMemoryStorage();
  const notes = [{ id: 'n1', name: '笔记' }, { id: 'n2', name: '笔记二' }];
  const schedules = { '2027-01-02': [{ id: 's1', blocks: [] }] };
  const first = await writeAndRead(
    storage,
    makeInput({ notes, schedules, tags: ['a', 'b'] }, { notes: [], schedules: {}, tags: [] }, 1),
    null,
  );
  assert.equal(first.meta.fields.schedules.value.kind, 'snapshot');
  assert.equal(first.meta.fields.tags.value.kind, 'snapshot');
  assert.equal(first.meta.fields.notes.value.kind, 'delta');

  const notesRecordBefore = storage.records.get(first.meta.fields.notes.value.key);
  const schedulesRecordBefore = storage.records.get(first.meta.fields.schedules.value.key);
  const second = await writeAndRead(
    storage,
    makeInput(
      { notes: structuredClone(notes), schedules: structuredClone(schedules), tags: ['a', 'b'] },
      { notes: [], schedules: {}, tags: [] },
      2,
    ),
    first,
  );
  // Semantically identical values keep the existing records untouched.
  assert.equal(second.meta.fields.notes.value.key, first.meta.fields.notes.value.key);
  assert.equal(second.meta.fields.schedules.value.key, first.meta.fields.schedules.value.key);
  assert.deepEqual(storage.records.get(second.meta.fields.notes.value.key), notesRecordBefore);
  assert.deepEqual(storage.records.get(second.meta.fields.schedules.value.key), schedulesRecordBefore);
});

test('fields removed from pending are dropped and their records are collected', async () => {
  const storage = createMemoryStorage();
  const tasks = [makeTask(1)];
  const notes = [{ id: 'n1', name: '保留' }];
  const first = await writeAndRead(
    storage,
    makeInput({ tasks, notes }, { tasks: [], notes: [] }, 1),
    null,
  );
  assert.ok(storage.records.has(first.meta.fields.tasks.value.key));

  // Acknowledge tasks: only notes remain pending.
  const second = await writeAndRead(
    storage,
    makeInput({ notes }, { notes: [] }, 2),
    first,
  );
  assert.equal(second.meta.fields.tasks, undefined);
  assert.equal([...storage.records.keys()].some((key) => key.includes('|tasks|')), false);
  assert.equal(Object.keys(second.meta.fields).join(','), 'notes');
});

test('an interrupted write never corrupts the previous revision', async () => {
  const storage = createMemoryStorage();
  const base = [makeTask(1)];
  const first = await writeAndRead(storage, makeInput({ tasks: base }, { tasks: [] }, 1), null);

  const failing: QueueStorageAdapter = {
    ...storage,
    async setItem<T>(key: string, value: T): Promise<T> {
      if (key === WORKSPACE_QUEUE_META_KEY) throw new Error('disk full');
      return storage.setItem(key, value);
    },
  };
  await assert.rejects(
    writePendingStorage(failing, makeInput({ tasks: [...base, makeTask(2)] }, { tasks: base }, 2), first),
    /disk full/,
  );
  const recovered = await readPendingStorage(failing);
  assert.ok(recovered);
  assertEquivalent(recovered.fields.tasks, base);
  assert.equal(recovered.meta.writeId, 'write-1');
  // The abandoned revision's records are unreferenced and cleaned on next write.
  const third = await writeAndRead(
    storage,
    makeInput({ tasks: base }, { tasks: base }, 3),
    recovered,
  );
  const stale = [...storage.records.keys()].filter((key) => (
    key.startsWith(WORKSPACE_QUEUE_RECORD_PREFIX) && key.includes('write-2|')
  ));
  assert.deepEqual(stale, []);
  assert.equal(third.meta.writeId, 'write-3');
});

test('composeQueueDeltaValue survives missing or stale order entries defensively', () => {
  const base = [makeTask(1), makeTask(2)];
  const composed = composeQueueDeltaValue(base, {
    entries: [{ id: 'task-3', value: makeTask(3) }, { id: 'task-1', deleted: true }],
    order: ['task-3', 'task-missing' as string],
    bytes: 0,
  });
  assert.deepEqual((composed as Array<{ id: string }>).map((task) => task.id), ['task-3', 'task-2']);
});
