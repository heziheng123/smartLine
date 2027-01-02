import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertWorkspaceQueueDrained,
  assertWorkspaceSchemaSupported,
  buildUnifiedRoomCandidates,
  buildUnifiedRoomId,
  buildWorkspaceInitializationFields,
  buildWorkspaceBindingRoomId,
  collectWorkspaceFieldChanges,
  commitWorkspaceQueueRevisionSafely,
  decideLegacyWorkspaceDiscovery,
  decideUnifiedWorkspaceActivation,
  findWorkspaceFieldConflicts,
  findWorkspaceFieldsSafeToBackfill,
  findWorkspaceFieldMismatches,
  hashWorkspaceBackup,
  hashWorkspaceValue,
  isBundledDemoWorkspace,
  hasWorkspaceFieldSnapshotChanged,
  isWorkspaceStoreStorageReady,
  isWorkspaceRevisionSuperseded,
  mergePendingWorkspaceMigrationFields,
  mergeWorkspaceFieldChanges,
  shouldBackfillLegacyLifeMapSync,
  withTimeout,
} from '../../src/services/workspaceSyncCore.ts';
import {
  beginWorkspaceSyncActivity,
  readWorkspaceSyncRuntimeState,
  setWorkspaceSyncRuntimeOutcome,
} from '../../src/services/workspaceSyncRuntime.ts';
import {
  clearWorkspaceSyncRetry,
  readWorkspaceSyncDiagnostics,
  recordWorkspaceCloudConfirmed,
  recordWorkspaceLocalSaved,
  recordWorkspaceSyncFailure,
  recordWorkspaceSyncRetry,
} from '../../src/services/workspaceSyncDiagnostics.ts';
import type { WorkspaceBackup } from '../../src/services/workspaceBackup.ts';
import { createEmptyLifeMapData } from '../../src/lifeMap/data.ts';
import { SUPPORTED_WORKSPACE_SCHEMA_VERSIONS, WORKSPACE_SCHEMA_VERSION } from '../../src/services/workspaceSchema.ts';
import {
  WORKSPACE_ENTITY_STORAGE_VERSION,
  buildWorkspaceEntityInitializationWrites,
  buildWorkspaceEntityWrites,
  hasCompleteWorkspaceEntitySidecar,
  materializeWorkspaceEntityRoot,
  workspaceFieldsMatchEntityProjection,
} from '../../src/services/workspaceEntityStorage.ts';

import { DEFAULT_EBB_SETTINGS } from '../../src/ebb/constants.ts';
import { compareWorkspaceFields } from '../../src/services/workspaceHashCore.ts';


function backup(): WorkspaceBackup {
  return {
    kind: 'smart-line-workspace',
    schemaVersion: 7,
    revision: 1,
    exportedAt: '2026-07-21T00:00:00.000Z',
    deviceId: 'device-a',
    timeline: { tasks: [], groups: [], notes: [], milestones: [], lifeStages: [] },
    ebb: {
      reviewTasks: [],
      inboxItems: [],
      outlineNodes: [],
      ebbSettings: { ...DEFAULT_EBB_SETTINGS },
    },
    daily: { schedules: {} },
    graph: { nodes: [] },
    lifeMap: createEmptyLifeMapData(),
    settings: {},
  };
}

const emptyCounts = {
  tasks: 0, groups: 0, lifeStages: 0, lifeMapItems: 0,
  reviewTasks: 0, dailyDays: 0, graphNodes: 0,
};

test('entity merge preserves a local move alongside remote content changes', () => {
  const blocks = [{ id: 'a', type: 'text', content: 'a' }, { id: 'b', type: 'text', content: 'b' }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: [{ id: 'task', blocks: [blocks[1], blocks[0]] }] },
    { tasks: [{ id: 'task', blocks }] },
    { tasks: [{ id: 'task', blocks: [{ ...blocks[0], content: 'remote a' }, blocks[1]] }] },
  );
  assert.deepEqual(result.fields.tasks, [{ id: 'task', blocks: [blocks[1], { ...blocks[0], content: 'remote a' }] }]);
  assert.deepEqual(result.conflicts, []);
});

test('incompatible concurrent entity moves are reported as an order conflict', () => {
  const blocks = ['a', 'b', 'c'].map((id) => ({ id, content: id }));
  const result = mergeWorkspaceFieldChanges(
    { tasks: [{ id: 'task', blocks: [blocks[1], blocks[0], blocks[2]] }] },
    { tasks: [{ id: 'task', blocks }] },
    { tasks: [{ id: 'task', blocks: [blocks[0], blocks[2], blocks[1]] }] },
  );
  assert.deepEqual(result.conflicts, ['tasks[task].blocks.$order']);
});

test('entity merge retains local insertion positions alongside remote content edits', () => {
  const base = [{ id: 'a', text: 'a' }, { id: 'b', text: 'b' }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: [base[0], { id: 'x', text: 'new' }, base[1]] },
    { tasks: base },
    { tasks: [{ ...base[0], text: 'remote a' }, base[1]] },
  );
  assert.deepEqual(result.fields.tasks, [{ ...base[0], text: 'remote a' }, { id: 'x', text: 'new' }, base[1]]);
  assert.deepEqual(result.conflicts, []);
});

test('independent inserts preserve both devices and their shared neighbour', () => {
  const base = [{ id: 'a' }, { id: 'b' }];
  const result = mergeWorkspaceFieldChanges({ tasks: [base[0], { id: 'x' }, base[1]] },
    { tasks: base }, { tasks: [base[0], { id: 'y' }, base[1]] });
  const reversed = mergeWorkspaceFieldChanges({ tasks: [base[0], { id: 'y' }, base[1]] },
    { tasks: base }, { tasks: [base[0], { id: 'x' }, base[1]] });
  assert.deepEqual(result.fields.tasks, [base[0], { id: 'x' }, { id: 'y' }, base[1]]);
  assert.deepEqual(reversed, result);
  assert.deepEqual(result.conflicts, []);
});

test('an insertion whose following neighbour was deleted keeps its position in both merge directions', () => {
  const base = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const local = [{ id: 'x' }, base[0], base[1], base[2]];
  const remote = [base[1], base[2]];
  const localFirst = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  const remoteFirst = mergeWorkspaceFieldChanges({ tasks: remote }, { tasks: base }, { tasks: local });
  assert.deepEqual(localFirst.conflicts, []);
  assert.deepEqual(remoteFirst.conflicts, []);
  assert.deepEqual(localFirst.fields.tasks, [{ id: 'x' }, base[1], base[2]]);
  assert.deepEqual(remoteFirst.fields.tasks, [{ id: 'x' }, base[1], base[2]]);
});

test('an insertion between two deleted neighbours stays between the surviving entities', () => {
  const base = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const local = [base[0], { id: 'x' }, base[2]];
  const remote = [base[0], base[2], base[3]];
  const localFirst = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  const remoteFirst = mergeWorkspaceFieldChanges({ tasks: remote }, { tasks: base }, { tasks: local });
  assert.deepEqual(localFirst.fields.tasks, [base[0], { id: 'x' }, base[2]]);
  assert.deepEqual(remoteFirst.fields.tasks, [base[0], { id: 'x' }, base[2]]);
});

test('sync diagnostics distinguish local durability, cloud confirmation, and a queued retry', () => {
  recordWorkspaceLocalSaved(12.6);
  const afterLocalSave = readWorkspaceSyncDiagnostics();
  assert.equal(afterLocalSave.lastLocalSaveMs, 13);
  assert.ok(afterLocalSave.lastLocalSavedAt);

  recordWorkspaceCloudConfirmed(new Date(Date.now() - 45).toISOString());
  const afterConfirmation = readWorkspaceSyncDiagnostics();
  assert.ok((afterConfirmation.lastCloudWaitMs ?? 0) >= 0);
  assert.ok(afterConfirmation.lastCloudConfirmedAt);

  recordWorkspaceSyncFailure('temporary transport failure');
  recordWorkspaceSyncRetry(2, 2_000);
  assert.deepEqual(readWorkspaceSyncDiagnostics().retry?.attempt, 2);
  clearWorkspaceSyncRetry();
  assert.equal(readWorkspaceSyncDiagnostics().retry, undefined);
});

test('first unified connection never overlays two different non-empty workspaces', () => {
  const nonEmpty = { ...emptyCounts, tasks: 1 };
  assert.equal(decideUnifiedWorkspaceActivation(false, 'local', 'remote', nonEmpty, nonEmpty), 'new');
  assert.equal(decideUnifiedWorkspaceActivation(true, 'same', 'same', nonEmpty, nonEmpty), 'matching');
  assert.equal(decideUnifiedWorkspaceActivation(true, 'local', 'remote', emptyCounts, nonEmpty), 'cloud');
  assert.equal(decideUnifiedWorkspaceActivation(true, 'local', 'remote', nonEmpty, emptyCounts), 'new');
  assert.equal(decideUnifiedWorkspaceActivation(true, 'local', 'remote', nonEmpty, nonEmpty), 'conflict');
});

test('future cloud schemas are rejected before the room can hydrate local stores', () => {
  assert.equal(WORKSPACE_SCHEMA_VERSION, 12);
  assert.deepEqual([...SUPPORTED_WORKSPACE_SCHEMA_VERSIONS], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.doesNotThrow(() => assertWorkspaceSchemaSupported({ metadata: { schemaVersion: 12 } }, 12));
  assert.throws(
    () => assertWorkspaceSchemaSupported({ metadata: { schemaVersion: 12 } }, 11),
    /12/,
  );
});

test('entity storage preserves concurrent edits to different tasks when the array projection loses one write', () => {
  const initialTasks = [
    { id: 'one', title: 'before' },
    { id: 'two', title: 'before' },
  ];
  const root = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    tasks: initialTasks,
    ...buildWorkspaceEntityInitializationWrites({ tasks: initialTasks }, 'seed'),
  };
  const deviceA = [{ id: 'one', title: 'device-a' }, { id: 'two', title: 'before' }];
  const deviceB = [{ id: 'one', title: 'before' }, { id: 'two', title: 'device-b' }];
  const materialized = materializeWorkspaceEntityRoot({
    ...root,
    tasks: deviceB,
    ...buildWorkspaceEntityWrites(root, { tasks: deviceA }, 'a'),
    ...buildWorkspaceEntityWrites(root, { tasks: deviceB }, 'b'),
  });
  assert.deepEqual(materialized.tasks, [
    { id: 'one', title: 'device-a' },
    { id: 'two', title: 'device-b' },
  ]);
});

test('entity tombstones prevent a stale array projection from resurrecting deleted data', () => {
  const tasks = [{ id: 'keep', title: 'keep' }, { id: 'deleted', title: 'old' }];
  const root = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    tasks,
    ...buildWorkspaceEntityInitializationWrites({ tasks }, 'seed'),
  };
  const deletion = buildWorkspaceEntityWrites(root, { tasks: [tasks[0]] }, 'delete', '2026-08-30T00:00:00.000Z');
  assert.deepEqual(
    materializeWorkspaceEntityRoot({ ...root, tasks, ...deletion }).tasks,
    [{ id: 'keep', title: 'keep' }],
  );
});

test('schema upgrades rebuild entity sidecars for newly synchronized collections', () => {
  const fields = {
    tasks: [{ id: 'task-1', title: 'existing' }],
    nodes: [{ id: 'node-1', name: '新增同步字段' }],
  };
  const oldRoot = {
    metadata: { schemaVersion: 8, entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    ...fields,
    ...buildWorkspaceEntityInitializationWrites({ tasks: fields.tasks }, 'schema-8'),
  };
  assert.equal(hasCompleteWorkspaceEntitySidecar(oldRoot, fields), false);

  const upgradedRoot = {
    ...oldRoot,
    ...buildWorkspaceEntityInitializationWrites(fields, 'schema-10'),
  };
  assert.equal(hasCompleteWorkspaceEntitySidecar(upgradedRoot, fields), true);
});

test('schema 8 acknowledgement requires both top-level and entity projections', () => {
  const tasks = [{ id: 'task-1', name: 'confirmed' }];
  const root = {
    metadata: { entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION },
    tasks,
    ...buildWorkspaceEntityInitializationWrites({ tasks }, 'write-1'),
  };
  assert.equal(workspaceFieldsMatchEntityProjection(root, { tasks }), true);
  assert.equal(workspaceFieldsMatchEntityProjection({ ...root, tasks: [] }, { tasks }), false);

  const staleSidecar = {
    ...root,
    ...buildWorkspaceEntityInitializationWrites({ tasks: [{ id: 'task-1', name: 'stale' }] }, 'write-0'),
  };
  assert.equal(workspaceFieldsMatchEntityProjection(staleSidecar, { tasks }), false);
});

test('unified room names are stable and contain only safe characters', () => {
  assert.equal(
    buildUnifiedRoomId('My_Room-01', 'GitHub.User'),
    'workspace-github-user-my_room-01',
  );
  assert.throws(() => buildUnifiedRoomId('***', 'owner'));
});

test('a new authenticated device discovers legacy cloud data before creating an empty unified room', () => {
  const nonEmpty = { ...emptyCounts, tasks: 1 };
  assert.equal(decideLegacyWorkspaceDiscovery(true, true, 'local', 'legacy', emptyCounts), 'unified');
  assert.equal(decideLegacyWorkspaceDiscovery(false, false, 'local', 'legacy', emptyCounts), 'new');
  assert.equal(decideLegacyWorkspaceDiscovery(false, true, 'same', 'same', nonEmpty), 'legacy-matching');
  assert.equal(decideLegacyWorkspaceDiscovery(false, true, 'local', 'legacy', emptyCounts), 'legacy-cloud');
  assert.equal(decideLegacyWorkspaceDiscovery(false, true, 'local', 'legacy', nonEmpty), 'conflict');
});

test('account workspace binding uses a stable owner-scoped room', () => {
  assert.equal(
    buildWorkspaceBindingRoomId('gh_12345'),
    'workspace-gh_12345-__account_binding_v1__',
  );
});

test('a pristine sample workspace may safely adopt an existing cloud workspace', () => {
  const sample = backup();
  sample.timeline.tasks = [{ id: 'demo-task-1' } as never];
  sample.timeline.groups = [{ id: 'demo-group-1' } as never];
  sample.timeline.notes = [{ id: 'demo-note-1' } as never];
  sample.timeline.milestones = [{ id: 'demo-ms-1' } as never];
  assert.equal(isBundledDemoWorkspace(sample), true);

  sample.lifeMap = createEmptyLifeMapData();
  assert.equal(isBundledDemoWorkspace(sample), true);

  sample.timeline.tasks.push({ id: 'real-task' } as never);
  assert.equal(isBundledDemoWorkspace(sample), false);

  const sampleGroup = backup();
  sampleGroup.timeline.groups = [{
    id: 'demo-group-1',
    children: [{ id: 'real-child-task' }],
  } as never];
  assert.equal(isBundledDemoWorkspace(sampleGroup), false);
});

test('new devices probe both stable-id and historical-login unified rooms', () => {
  assert.deepEqual(
    buildUnifiedRoomCandidates('study', 'gh_12345', 'Old.Owner'),
    ['workspace-gh_12345-study', 'workspace-old-owner-study'],
  );
  assert.deepEqual(
    buildUnifiedRoomCandidates('study', 'owner', 'owner'),
    ['workspace-owner-study'],
  );
});

test('queue flush detects a remote field change after its initial snapshot', () => {
  const before = { tasks: [{ id: 'task-1', name: 'before' }], notes: [], metadata: { deviceId: 'a' } };
  assert.equal(hasWorkspaceFieldSnapshotChanged(before, { ...before }, ['tasks', 'metadata']), false);
  assert.equal(hasWorkspaceFieldSnapshotChanged(
    before,
    { ...before, tasks: [{ id: 'task-1', name: 'remote-newer' }] },
    ['tasks', 'metadata'],
  ), true);
  assert.equal(hasWorkspaceFieldSnapshotChanged(
    before,
    { ...before, notes: [{ id: 'note-1' }] },
    ['tasks', 'metadata'],
  ), false);
});

test('workspace convergence compares actual content instead of connection state', () => {
  const remote = {
    tasks: [{ id: 'task-1', name: 'cloud' }],
    reviewTasks: [{ id: 'review-1', dueDate: '2026-08-11' }],
    schedules: { '2026-08-11': { date: '2026-08-11', items: [], blocks: [] } },
  };
  const local = {
    ...remote,
    tasks: [{ id: 'task-1', name: 'stale local copy' }],
  };
  assert.deepEqual(
    findWorkspaceFieldMismatches(local, remote, ['tasks', 'reviewTasks', 'schedules']),
    ['tasks'],
  );
  assert.deepEqual(
    findWorkspaceFieldMismatches(remote, remote, ['tasks', 'reviewTasks', 'schedules']),
    [],
  );
  assert.deepEqual(
    compareWorkspaceFields([local, remote], remote, ['tasks', 'reviewTasks', 'schedules']),
    [['tasks'], []],
  );
});

test('canonical write-back never overwrites a newer cloud field', () => {
  const snapshot = {
    tasks: [{ id: 'task-1', name: 'legacy value' }],
    nodes: [],
  };
  const canonical = {
    tasks: [{ id: 'task-1', name: 'normalized value' }],
    nodes: [{ id: 'node-1' }],
  };
  assert.deepEqual(
    findWorkspaceFieldsSafeToBackfill(snapshot, { ...snapshot }, canonical, ['tasks', 'nodes']),
    ['tasks', 'nodes'],
  );
  assert.deepEqual(
    findWorkspaceFieldsSafeToBackfill(
      snapshot,
      { ...snapshot, tasks: [{ id: 'task-1', name: 'newer remote value' }] },
      canonical,
      ['tasks', 'nodes'],
    ),
    ['nodes'],
  );
  assert.deepEqual(
    findWorkspaceFieldsSafeToBackfill(snapshot, { tasks: snapshot.tasks }, canonical, ['nodes']),
    ['nodes'],
  );
});

test('a durable queue revision discards the older emergency revision it superseded', () => {
  assert.equal(isWorkspaceRevisionSuperseded('revision-1', 'revision-2', 'revision-1'), true);
  assert.equal(isWorkspaceRevisionSuperseded('revision-3', 'revision-2', 'revision-1'), false);
});

test('workspace hashes ignore object key insertion order but detect data changes', async () => {
  const first = backup();
  const reordered = { ...backup(), settings: {}, graph: { nodes: [] } };
  assert.equal(
    await hashWorkspaceBackup(first),
    await hashWorkspaceBackup(reordered),
  );
  const changed = backup();
  changed.timeline.notes.push({
    id: 'n1',
    name: 'changed',
    date: '2026-07-21',
    type: 'pin',
  });
  assert.notEqual(
    await hashWorkspaceBackup(first),
    await hashWorkspaceBackup(changed),
  );
  const changedStage = backup();
  changedStage.timeline.lifeStages.push({
    id: 'stage-1',
    name: '备考阶段',
    start: '2026-07-01',
    end: '2026-12-31',
  });
  assert.notEqual(
    await hashWorkspaceBackup(first),
    await hashWorkspaceBackup(changedStage),
  );
  const changedGraph = backup();
  changedGraph.graph.nodes.push({ id: 'node-1', name: '写作' } as WorkspaceBackup['graph']['nodes'][number]);
  assert.notEqual(
    await hashWorkspaceBackup(first),
    await hashWorkspaceBackup(changedGraph),
  );
});

test('offline field conflicts are detected per field without blocking unrelated device changes', async () => {
  const originalTasks = [{ id: 'one', title: 'before' }];
  const pendingTasks = [{ id: 'one', title: 'offline edit' }];
  const baseHashes = { tasks: await hashWorkspaceValue(originalTasks) };
  assert.deepEqual(
    await findWorkspaceFieldConflicts(
      { tasks: pendingTasks },
      baseHashes,
      {
        tasks: originalTasks,
        nodes: [{ id: 'other-device-change' }],
      },
    ),
    [],
  );
  assert.deepEqual(
    await findWorkspaceFieldConflicts(
      { tasks: pendingTasks },
      baseHashes,
      { tasks: [{ id: 'one', title: 'remote edit' }] },
    ),
    ['tasks'],
  );
  assert.deepEqual(
    await findWorkspaceFieldConflicts(
      { tasks: pendingTasks },
      baseHashes,
      { tasks: pendingTasks },
    ),
    [],
  );
});

test('offline collections merge disjoint entity edits and report only same-property conflicts', () => {
  const base = [{ id: 'one', title: 'before' }, { id: 'two', title: 'before' }];
  const local = [{ id: 'one', title: 'offline' }, { id: 'two', title: 'before' }];
  const remote = [{ id: 'one', title: 'before' }, { id: 'two', title: 'remote' }];
  const disjoint = mergeWorkspaceFieldChanges({ tasks: local }, { tasks: base }, { tasks: remote });
  assert.deepEqual(disjoint.conflicts, []);
  assert.deepEqual(disjoint.fields.tasks, [
    { id: 'one', title: 'offline' },
    { id: 'two', title: 'remote' },
  ]);

  const conflicting = mergeWorkspaceFieldChanges(
    { tasks: [{ id: 'one', title: 'offline' }] },
    { tasks: [{ id: 'one', title: 'before' }] },
    { tasks: [{ id: 'one', title: 'remote' }] },
  );
  assert.deepEqual(conflicting.conflicts, ['tasks[one].title']);
});

test('two clients from the same revision preserve disjoint edits and stop same-property overwrites', () => {
  const baseTasks = [{ id: 'one', title: 'before', date: '2026-08-30' }];
  const clientA = [{ id: 'one', title: 'device-a', date: '2026-08-30' }];
  const clientB = [{ id: 'one', title: 'before', date: '2026-09-01' }];

  const firstCommit = mergeWorkspaceFieldChanges(
    { tasks: clientA },
    { tasks: baseTasks },
    { tasks: baseTasks },
  );
  assert.deepEqual(firstCommit.conflicts, []);

  const secondCommit = mergeWorkspaceFieldChanges(
    { tasks: clientB },
    { tasks: baseTasks },
    firstCommit.fields,
  );
  assert.deepEqual(secondCommit.conflicts, []);
  assert.deepEqual(secondCommit.fields.tasks, [
    { id: 'one', title: 'device-a', date: '2026-09-01' },
  ]);

  const samePropertyCommit = mergeWorkspaceFieldChanges(
    { tasks: [{ id: 'one', title: 'device-b', date: '2026-08-30' }] },
    { tasks: baseTasks },
    firstCommit.fields,
  );
  assert.deepEqual(samePropertyCommit.conflicts, ['tasks[one].title']);
});

test('a later local reschedule rebases on its own confirmed predecessor', () => {
  const before = [{ id: 'task-1', blocks: [{ id: 'block-1', header: { date: '2026-09-01' } }] }];
  const confirmed = [{ id: 'task-1', blocks: [{ id: 'block-1', header: { date: '2026-09-02' } }] }];
  const latestLocal = [{ id: 'task-1', blocks: [{ id: 'block-1', header: { date: '2026-09-03' } }] }];

  // This is the old failure: B has reached the cloud but C still compares to
  // A, so the merge treats B as a competing change and discards C.
  const staleBaseline = mergeWorkspaceFieldChanges(
    { tasks: latestLocal }, { tasks: before }, { tasks: confirmed },
  );
  assert.deepEqual(staleBaseline.conflicts, ['tasks[task-1].blocks[block-1].header.date']);
  assert.deepEqual(staleBaseline.fields.tasks, confirmed);

  // Queue confirmation must advance C's baseline to B before its next flush.
  const rebased = mergeWorkspaceFieldChanges(
    { tasks: latestLocal }, { tasks: confirmed }, { tasks: confirmed },
  );
  assert.deepEqual(rebased.conflicts, []);
  assert.deepEqual(rebased.fields.tasks, latestLocal);
});

test('sync runtime keeps nested phases ordered and ignores stale completions', () => {
  setWorkspaceSyncRuntimeOutcome('idle', '');
  const connection = beginWorkspaceSyncActivity('connecting', 'connecting');
  assert.equal(readWorkspaceSyncRuntimeState().phase, 'connecting');

  const flush = beginWorkspaceSyncActivity('flushing', 'flushing');
  connection.update('initializing', 'initializing');
  assert.equal(readWorkspaceSyncRuntimeState().phase, 'flushing');

  flush.finish('connected', 'flushed');
  assert.equal(readWorkspaceSyncRuntimeState().phase, 'initializing');
  connection.finish('connected', 'verified');
  assert.equal(readWorkspaceSyncRuntimeState().phase, 'connected');

  connection.update('error', 'stale');
  assert.equal(readWorkspaceSyncRuntimeState().phase, 'connected');
  assert.equal(readWorkspaceSyncRuntimeState().message, 'verified');
});

test('cancelled verification cannot overwrite a newer reconnect outcome', () => {
  setWorkspaceSyncRuntimeOutcome('connected', 'previously verified');
  const verification = beginWorkspaceSyncActivity('verifying', 'verifying');
  const reconnect = beginWorkspaceSyncActivity('connecting', 'reconnecting');
  verification.cancel();
  reconnect.finish('connected', 'reconnected and verified');
  verification.fail(new Error('stale background failure'));

  assert.equal(readWorkspaceSyncRuntimeState().phase, 'connected');
  assert.equal(readWorkspaceSyncRuntimeState().message, 'reconnected and verified');
});

test('legacy migration merges pending edits over the latest cloud snapshot without hiding conflicts', () => {
  const baseTasks = [
    { id: 'one', title: 'before' },
    { id: 'two', title: 'before' },
  ];
  const result = mergePendingWorkspaceMigrationFields(
    {
      tasks: [
        { id: 'one', title: 'before' },
        { id: 'two', title: 'remote' },
      ],
      notes: [{ id: 'cloud-note' }],
    },
    {
      fields: {
        tasks: [
          { id: 'one', title: 'local' },
          { id: 'two', title: 'before' },
        ],
      },
      baseFields: { tasks: baseTasks },
    },
  );
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.root.tasks, [
    { id: 'one', title: 'local' },
    { id: 'two', title: 'remote' },
  ]);
  assert.deepEqual(result.root.notes, [{ id: 'cloud-note' }]);

  const conflict = mergePendingWorkspaceMigrationFields(
    { tasks: [{ id: 'one', title: 'remote' }] },
    {
      fields: { tasks: [{ id: 'one', title: 'local' }] },
      baseFields: { tasks: [{ id: 'one', title: 'before' }] },
    },
  );
  assert.deepEqual(conflict.conflicts, ['tasks[one].title']);
});

test('an absent cloud field initializes from local data instead of creating a false deletion conflict', () => {
  const baseTasks = [{ id: 'one', title: 'before' }];
  const localTasks = [{ id: 'one', title: 'offline edit' }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: localTasks },
    { tasks: baseTasks },
    { metadata: { schemaVersion: WORKSPACE_SCHEMA_VERSION } },
  );

  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.fields.tasks, localTasks);
});

test('room initialization overwrites only for a confirmed new workspace', () => {
  const current = { tasks: [], metadata: { schemaVersion: 7 } };
  const desired = { tasks: [{ id: 'local' }], nodes: [] };
  assert.deepEqual(buildWorkspaceInitializationFields(current, desired, false), { nodes: [] });
  assert.deepEqual(buildWorkspaceInitializationFields(current, desired, true), desired);
});

test('schema 6 project and key-date relationships participate in entity-level merges', () => {
  const baseGoal = { id: 'plan-1', name: '项目', progress: 0 };
  const mergedGoals = mergeWorkspaceFieldChanges(
    { lifeMapGoals: [{ ...baseGoal, outcomeGoalId: 'goal-1' }] },
    { lifeMapGoals: [baseGoal] },
    { lifeMapGoals: [{ ...baseGoal, progress: 40 }] },
  );
  assert.deepEqual(mergedGoals.conflicts, []);
  assert.deepEqual(mergedGoals.fields.lifeMapGoals, [{ ...baseGoal, progress: 40, outcomeGoalId: 'goal-1' }]);

  const baseEvent = { id: 'event-1', name: '报名截止', date: '2026-09-01' };
  const mergedEvents = mergeWorkspaceFieldChanges(
    { lifeMapEvents: [{ ...baseEvent, relatedPlanId: 'plan-1' }] },
    { lifeMapEvents: [baseEvent] },
    { lifeMapEvents: [{ ...baseEvent, importance: 'core' }] },
  );
  assert.deepEqual(mergedEvents.conflicts, []);
  assert.deepEqual(mergedEvents.fields.lifeMapEvents, [{ ...baseEvent, importance: 'core', relatedPlanId: 'plan-1' }]);
});

test('room inspection timeout reports a visible failure instead of waiting forever', async () => {
  await assert.rejects(
    withTimeout(new Promise(() => undefined), 5, 'room read timed out'),
    /room read timed out/,
  );
  assert.equal(
    await withTimeout(Promise.resolve('ok'), 50, 'should not time out'),
    'ok',
  );
});

test('workspace storage is writable only after connection and storage hydration both finish', () => {
  const connectedRoom = { getStatus: () => 'connected' };
  assert.equal(isWorkspaceStoreStorageReady({ syncEnabled: false }), false);
  assert.equal(
    isWorkspaceStoreStorageReady({
      syncEnabled: true,
      liveblocks: {
        room: connectedRoom,
        status: 'connected',
        isStorageLoading: true,
      },
    }),
    false,
  );
  assert.equal(
    isWorkspaceStoreStorageReady({
      syncEnabled: true,
      liveblocks: {
        room: connectedRoom,
        status: 'connecting',
        isStorageLoading: false,
      },
    }),
    false,
  );
  assert.equal(
    isWorkspaceStoreStorageReady({
      syncEnabled: true,
      liveblocks: {
        room: connectedRoom,
        status: 'connected',
        isStorageLoading: false,
      },
    }),
    true,
  );
});

test('a unified connection is successful only after its local queue is fully drained', () => {
  assert.doesNotThrow(() => assertWorkspaceQueueDrained({
    pendingFieldCount: 0,
    conflictDetected: false,
  }));
  assert.throws(
    () => assertWorkspaceQueueDrained({ pendingFieldCount: 10, conflictDetected: false }),
    /10 个数据字段等待补传/,
  );
  assert.throws(
    () => assertWorkspaceQueueDrained({ pendingFieldCount: 0, conflictDetected: true }),
    /自动归档门禁未通过/,
  );
});

test('offline queue data is cleared only after cloud storage confirms the write', async () => {
  const completed: string[] = [];
  await commitWorkspaceQueueRevisionSafely({
    apply: () => { completed.push('apply'); },
    confirm: async () => { completed.push('confirm'); },
    clear: async () => { completed.push('clear'); },
  });
  assert.deepEqual(completed, ['apply', 'confirm', 'clear']);

  const interrupted: string[] = [];
  await assert.rejects(
    commitWorkspaceQueueRevisionSafely({
      apply: () => { interrupted.push('apply'); },
      confirm: async () => { interrupted.push('confirm'); throw new Error('connection lost'); },
      clear: async () => { interrupted.push('clear'); },
    }),
    /connection lost/,
  );
  assert.deepEqual(interrupted, ['apply', 'confirm']);
});

test('legacy workspaces automatically include Life Map after the module is introduced', () => {
  assert.equal(shouldBackfillLegacyLifeMapSync(true, false), true);
  assert.equal(shouldBackfillLegacyLifeMapSync(true, true), false);
  assert.equal(shouldBackfillLegacyLifeMapSync(false, false), false);
});

test('an entity added by only one device while the other device has no base is preserved in the merge', () => {
  const base: unknown[] = [];
  const local = [{ id: 'task-new', title: 'only on device A' }];
  const remote: unknown[] = [];
  const result = mergeWorkspaceFieldChanges(
    { tasks: local },
    { tasks: base },
    { tasks: remote },
  );
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.fields.tasks, [{ id: 'task-new', title: 'only on device A' }]);
});

test('a deletion by one device while the other is unchanged is preserved without conflict', () => {
  const base = [{ id: 'task-1', title: 'original' }, { id: 'task-2', title: 'keep' }];
  const local = [{ id: 'task-2', title: 'keep' }];
  const remote = [{ id: 'task-1', title: 'original' }, { id: 'task-2', title: 'keep' }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: local },
    { tasks: base },
    { tasks: remote },
  );
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.fields.tasks, [{ id: 'task-2', title: 'keep' }]);
});

test('a deletion by device A conflicts with a concurrent modification by device B', () => {
  const base = [{ id: 'task-1', title: 'original' }];
  const local = [{ id: 'task-1', title: 'original' }];
  const remote = ([] as unknown[]);
  const deleteWins = mergeWorkspaceFieldChanges(
    { tasks: remote },
    { tasks: base },
    { tasks: local },
  );
  assert.deepEqual(deleteWins.conflicts, []);
  assert.deepEqual(deleteWins.fields.tasks, []);

  const modifyAndDelete = mergeWorkspaceFieldChanges(
    { tasks: [{ id: 'task-1', title: 'offline edit' }] },
    { tasks: base },
    { tasks: remote },
  );
  assert.ok(modifyAndDelete.conflicts.length > 0, 'modify-vs-delete should produce a conflict');
});

test('both devices independently adding the same entity id with different content raises a conflict', () => {
  const base: unknown[] = [];
  const local = [{ id: 'task-x', title: 'device A name' }];
  const remote = [{ id: 'task-x', title: 'device B name' }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: local },
    { tasks: base },
    { tasks: remote },
  );
  assert.ok(result.conflicts.length > 0, 'same-id concurrent add should conflict');
});

test('three-way entity merge preserves ordering from remote when no local ordering change', () => {
  const base = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  const local = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  const remote = [{ id: 'b', title: 'B' }, { id: 'a', title: 'A' }, { id: 'c', title: 'C' }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: local },
    { tasks: base },
    { tasks: remote },
  );
  assert.deepEqual(result.conflicts, []);
  const ids = (result.fields.tasks as Array<{ id: string }>).map((t) => t.id);
  assert.deepEqual(ids, ['b', 'a', 'c']);
});

test('deeply nested object fields are merged independently without full-object conflict', () => {
  const base = [{ id: 'task-1', header: { title: 'T', date: '2026-01-01', status: 'active' } }];
  const local = [{ id: 'task-1', header: { title: 'T', date: '2026-02-01', status: 'active' } }];
  const remote = [{ id: 'task-1', header: { title: 'T', date: '2026-01-01', status: 'done' } }];
  const result = mergeWorkspaceFieldChanges(
    { tasks: local },
    { tasks: base },
    { tasks: remote },
  );
  assert.deepEqual(result.conflicts, []);
  const merged = (result.fields.tasks as Array<{ id: string; header: Record<string, unknown> }>)[0];
  assert.equal(merged.header.date, '2026-02-01');
  assert.equal(merged.header.status, 'done');
});

test('local write journal captures only changed mapped fields and their baseline', () => {
  const tasksBefore = [{ id: 'task', isCompleted: true }];
  const tasksAfter = [{ id: 'task', isCompleted: false }];
  const groups = [{ id: 'group', children: [] }];
  const changes = collectWorkspaceFieldChanges(
    { tasks: tasksBefore, groups, syncStatus: 'connecting' },
    { tasks: tasksAfter, groups, syncStatus: 'connected' },
    ['tasks', 'groups'],
  );
  assert.deepEqual(changes.fields, { tasks: tasksAfter });
  assert.deepEqual(changes.baseFields, { tasks: tasksBefore });
});
