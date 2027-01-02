import { useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import { normalizeDailySchedules, useDailyScheduleStore } from '@/components/dailySchedule/store';
import { useGraphStore } from '@/graph/store';
import { normalizeGraphNodes } from '@/graph/store';
import { normalizeTimelineData } from '@/store/timelineData';
import { useLifeMapStore } from '@/lifeMap/store';
import { LIFE_MAP_FIELDS, normalizeLifeMapData } from '@/lifeMap/data';
import { normalizeEbbData } from '@/ebb/dataNormalization';
import { createLocalSnapshot } from './workspaceBackup';
import {
  isWorkspaceTrackedTransactionActive,
} from './workspaceLocalWriteJournal';
import {
  canWorkspaceMutationEnqueue,
  currentWorkspaceMutationOrigin,
  runWorkspaceMutationWithOrigin,
  type WorkspaceMutationOrigin,
} from './workspaceMutationOrigin';
import { applyWorkspaceAlternateToField, workspaceValuesEqual } from './workspaceSyncCore';
import { readWorkspaceAlternate, removeWorkspaceAlternate } from './workspaceAlternateHistory';
import {
  broadcastWorkspaceFields,
  clearResolvedWorkspaceConflicts,
  deleteResolvedWorkspaceConflict,
  isActiveWorkspaceConflict,
  isWorkspaceConnectionMutationCaptureActive,
  isWorkspaceQueueSuppressed,
  isWorkspaceSystemMutationSuppressed,
  listWorkspaceConflicts,
  markWorkspaceConflictResolved,
  mergeConflictCopyIntoCurrent,
  queueWorkspaceFields,
  readPendingWorkspaceSync,
  replaceWorkspaceConflictPending,
  setWorkspaceQueueSuppressed,
  setWorkspaceSystemMutationSuppressed,
  WORKSPACE_QUEUE_EVENT,
  workspaceQueueChannel,
  workspaceQueueTabId,
  type WorkspaceStorageField,
} from './workspaceSyncQueueCore';

export {
  clearPendingWorkspaceSync,
  getPendingWorkspaceSyncToken,
  listWorkspaceConflicts,
  markWorkspaceConflictResolved,
  preserveWorkspaceConflict,
  queueWorkspaceFields,
  readPendingWorkspaceSync,
  setWorkspaceQueueSuppressed,
  WORKSPACE_QUEUE_EVENT,
  WORKSPACE_QUEUE_ERROR_EVENT,
  type PendingWorkspaceSync,
  type WorkspaceConflictRecord,
  type WorkspaceStorageField,
} from './workspaceSyncQueueCore';
export { acknowledgeAppliedWorkspaceSync } from './workspaceSyncQueueCore';
export { listWorkspaceAlternates, type WorkspaceAlternateRecord } from './workspaceAlternateHistory';

/** Reads the current in-memory workspace values for the requested fields. */
export function readCurrentWorkspaceFields(
  fields: WorkspaceStorageField[],
): Partial<Record<WorkspaceStorageField, unknown>> {
  const timeline = useTimelineStore.getState();
  const ebb = useEbbStore.getState();
  const daily = useDailyScheduleStore.getState();
  const graph = useGraphStore.getState();
  const lifeMap = useLifeMapStore.getState();
  const source: Partial<Record<WorkspaceStorageField, unknown>> = {
    tasks: timeline.tasks,
    groups: timeline.groups,
    notes: timeline.notes,
    milestones: timeline.milestones,
    lifeStages: timeline.lifeStages,
    ...Object.fromEntries(LIFE_MAP_FIELDS.map((key) => [key, lifeMap[key]])),
    reviewTasks: ebb.reviewTasks,
    inboxItems: ebb.inboxItems,
    outlineNodes: ebb.outlineNodes,
    ebbSettings: ebb.ebbSettings,
    schedules: daily.schedules,
    nodes: graph.nodes,
  };
  return Object.fromEntries(
    fields.filter((field) => Object.prototype.hasOwnProperty.call(source, field))
      .map((field) => [field, source[field]]),
  );
}

/** Compares copy fields against the current workspace values.
 * `fieldDiffs[field]` is true when the copy equals the current value. */
export function compareConflictCopyWithCurrent(
  picked: Partial<Record<WorkspaceStorageField, unknown>>,
): { fieldDiffs: Record<string, boolean>; hasDifference: boolean } {
  const current = readCurrentWorkspaceFields(Object.keys(picked) as WorkspaceStorageField[]);
  const fieldDiffs: Record<string, boolean> = {};
  let hasDifference = false;
  for (const [fieldKey, value] of Object.entries(picked)) {
    const field = fieldKey as WorkspaceStorageField;
    const same = workspaceValuesEqual(value, current[field]);
    fieldDiffs[field] = same;
    if (!same) hasDifference = true;
  }
  return { fieldDiffs, hasDifference };
}

export async function applyWorkspaceFields(
  fields: Partial<Record<WorkspaceStorageField, unknown>>,
  origin: WorkspaceMutationOrigin,
): Promise<void> {
  runWorkspaceMutationWithOrigin(origin, () => {
  const hasTimelineFields = ['tasks', 'groups', 'notes', 'milestones', 'lifeStages']
    .some((key) => fields[key as WorkspaceStorageField] !== undefined);
  if (hasTimelineFields) {
    const current = useTimelineStore.getState();
    const normalized = normalizeTimelineData({
      tasks: fields.tasks ?? current.tasks,
      groups: fields.groups ?? current.groups,
      notes: fields.notes ?? current.notes,
      milestones: fields.milestones ?? current.milestones,
      lifeStages: fields.lifeStages ?? current.lifeStages,
    });
    useTimelineStore.setState({
      tasks: normalized.tasks,
      groups: normalized.groups,
      notes: normalized.notes,
      milestones: normalized.milestones,
      lifeStages: normalized.lifeStages,
    });
  }

  const hasLifeMapFields = LIFE_MAP_FIELDS.some((key) => fields[key] !== undefined);
  if (hasLifeMapFields) {
    const current = useLifeMapStore.getState();
    const source = Object.fromEntries(LIFE_MAP_FIELDS.map((key) => [key, fields[key] ?? current[key]]));
    useLifeMapStore.setState(normalizeLifeMapData(source));
  }

  const hasEbbFields = ['reviewTasks', 'inboxItems', 'outlineNodes', 'ebbSettings']
    .some((key) => fields[key as WorkspaceStorageField] !== undefined);
  if (hasEbbFields) {
    const current = useEbbStore.getState();
    const normalized = normalizeEbbData({
      reviewTasks: fields.reviewTasks ?? current.reviewTasks,
      inboxItems: fields.inboxItems ?? current.inboxItems,
      outlineNodes: fields.outlineNodes ?? current.outlineNodes,
      ebbSettings: fields.ebbSettings ?? current.ebbSettings,
    });
    useEbbStore.setState(normalized);
  }

  if (fields.schedules !== undefined) {
    useDailyScheduleStore.setState({
      schedules: normalizeDailySchedules(fields.schedules),
    });
  }
  if (fields.nodes !== undefined) {
    useGraphStore.setState({ nodes: normalizeGraphNodes(fields.nodes) });
  }
  });
}

function isWorkspaceMessage(value: unknown): value is {
  version?: 1;
  type: 'queue-ready' | 'fields';
  source: string;
  generation?: number;
  fields?: Partial<Record<WorkspaceStorageField, unknown>>;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1) return false;
  if (record.type !== 'queue-ready' && record.type !== 'fields') return false;
  if (typeof record.source !== 'string' || !record.source) return false;
  if (record.type === 'queue-ready') return true;
  const generation = record.generation;
  if (generation !== undefined && (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0)) return false;
  if (!record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields)) return false;
  const allowed = new Set<WorkspaceStorageField>([
    'tasks', 'groups', 'notes', 'milestones', 'lifeStages',
    ...LIFE_MAP_FIELDS,
    'reviewTasks', 'inboxItems', 'outlineNodes', 'ebbSettings',
    'schedules', 'nodes',
  ]);
  return Object.keys(record.fields).every((key) => allowed.has(key as WorkspaceStorageField));
}

export function startWorkspaceCrossTabDataSync(): () => void {
  if (!workspaceQueueChannel) return () => undefined;

  const channel = workspaceQueueChannel;
  let appliedGeneration = 0;
  const handler = (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (!isWorkspaceMessage(message)) return;
    if (message.source === workspaceQueueTabId) return;
    if (message.type === 'queue-ready') {
      window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
      return;
    }
    if (message.type !== 'fields' || !message.fields) return;
    const fields = message.fields;
    const generation = message.generation ?? 0;
    if (generation !== 0 && generation <= appliedGeneration) return;

    // Remote-broadcast fields are not local user edits. System mutation
    // suppression blocks trackedSet from journaling this apply and recreating
    // a queue loop on tabs that intentionally do not hold their own connection.
    void readPendingWorkspaceSync().then(async (pending) => {
      // Only the broadcast that belongs to this exact durable revision may
      // paint over an optimistic local state. In particular, a leader's later
      // cloud-hydration broadcast receives its own generation and must not
      // overwrite a still-pending local user edit merely because it was sent
      // later.
      const applicableFields = pending && (pending.generation ?? 0) !== generation
        ? Object.fromEntries(Object.entries(fields).filter(([field]) => (
          !Object.prototype.hasOwnProperty.call(pending.fields, field)
        ))) as Partial<Record<WorkspaceStorageField, unknown>>
        : fields;
      if (Object.keys(applicableFields).length === 0) return;
      if (generation !== 0 && generation <= appliedGeneration) return;
      setWorkspaceSystemMutationSuppressed(true);
      setWorkspaceQueueSuppressed(true);
      try {
        await applyWorkspaceFields(applicableFields, 'broadcast');
        if (generation !== 0) appliedGeneration = generation;
      } finally {
        window.setTimeout(() => {
          setWorkspaceQueueSuppressed(false);
          setWorkspaceSystemMutationSuppressed(false);
        }, 0);
      }
    }).catch((error) => console.warn('[workspace-queue] 跨标签页数据读取失败：', error));
  };

  channel.addEventListener('message', handler);
  return () => channel.removeEventListener('message', handler);
}

export async function restoreWorkspaceConflict(id: string): Promise<void> {
  const conflicts = await listWorkspaceConflicts();
  const conflict = conflicts.find((item) => item.id === id);
  if (!conflict) throw new Error('冲突副本不存在。');
  // Conflict copies may only retain the conflicting entities, so recovery
  // always merges by id/path instead of overwriting whole fields.
  await restoreWorkspaceConflictFields(id, Object.keys(conflict.pending.fields) as WorkspaceStorageField[]);
}

export async function restoreWorkspaceConflictFields(
  id: string,
  selected: WorkspaceStorageField[],
): Promise<void> {
  const selectedSet = new Set(selected);
  if (selectedSet.size === 0) throw new Error('请至少选择一个要恢复的数据字段。');
  const conflicts = await listWorkspaceConflicts();
  const conflict = conflicts.find((item) => item.id === id);
  if (!conflict) throw new Error('冲突副本不存在。');
  const pickedFields = Object.fromEntries(Object.entries(conflict.pending.fields).filter(([key]) => selectedSet.has(key as WorkspaceStorageField))) as Partial<Record<WorkspaceStorageField, unknown>>;
  if (Object.keys(pickedFields).length === 0) throw new Error('所选字段已不在冲突副本中。');
  // Entity-level restore: merge the copy into the current workspace instead of
  // blindly overwriting whole fields, so recovering lost entities never deletes
  // newer local work.
  // A conflict record is an old recovery snapshot, not the current local
  // workspace. Preserve the current complete workspace before replacing any
  // field so an accidental recovery can always be undone locally.
  await createLocalSnapshot(`恢复冲突副本前 · ${conflict.detectedAt}`);
  const currentFields = readCurrentWorkspaceFields(Object.keys(pickedFields) as WorkspaceStorageField[]);
  const mergedFields = mergeConflictCopyIntoCurrent(pickedFields, currentFields, conflict.conflictPaths);
  setWorkspaceQueueSuppressed(true);
  try {
    await applyWorkspaceFields(mergedFields, 'restore');
  } finally {
    setWorkspaceQueueSuppressed(false);
  }
  await queueWorkspaceFields(mergedFields, currentFields, {
    bypassSuppression: true,
    origin: 'restore',
  });
  const remainingFields = Object.fromEntries(Object.entries(conflict.pending.fields).filter(([key]) => !selectedSet.has(key as WorkspaceStorageField))) as Partial<Record<WorkspaceStorageField, unknown>>;
  const remainingBaseFields = Object.fromEntries(Object.entries(conflict.pending.baseFields ?? {}).filter(([key]) => !selectedSet.has(key as WorkspaceStorageField))) as Partial<Record<WorkspaceStorageField, unknown>>;
  const remainingBaseHashes = Object.fromEntries(Object.entries(conflict.pending.baseHashes ?? {}).filter(([key]) => !selectedSet.has(key as WorkspaceStorageField))) as Partial<Record<WorkspaceStorageField, string>>;
  await replaceWorkspaceConflictPending(id, Object.keys(remainingFields).length ? {
    ...conflict.pending,
    fields: remainingFields,
    baseFields: remainingBaseFields,
    baseHashes: remainingBaseHashes,
    forceFields: conflict.pending.forceFields?.filter((field) => !selectedSet.has(field)),
    updatedAt: new Date().toISOString(),
  } : null);
}

/** Re-applies one saved alternate (the local value a merge replaced) onto the
 * current workspace at its recorded path, keeping a local snapshot first. */
export async function restoreWorkspaceAlternate(recoveryId: string): Promise<void> {
  const record = await readWorkspaceAlternate(recoveryId);
  if (!record) throw new Error('这条备选版本已不存在。');
  const field = record.field as WorkspaceStorageField;
  await createLocalSnapshot(`恢复备选版本前 · ${record.resolvedAt}`);
  const current = readCurrentWorkspaceFields([field]);
  if (!(field in current)) throw new Error('该备选版本涉及的数据类型暂不支持找回。');
  const currentValue = current[field];
  const result = field === 'nodes' && record.graphRecovery && Array.isArray(currentValue)
    ? { ok: true as const, value: [
      ...currentValue,
      ...record.graphRecovery.nodes.filter((node) => !currentValue.some((existing) => existing.id === node.id)),
    ] }
    : applyWorkspaceAlternateToField(currentValue, record.path, record.localValue);
  if (!result.ok) throw new Error(result.reason);
  setWorkspaceQueueSuppressed(true);
  try {
    await applyWorkspaceFields({ [field]: result.value }, 'restore');
  } finally {
    setWorkspaceQueueSuppressed(false);
  }
  await queueWorkspaceFields({ [field]: result.value }, current, {
    bypassSuppression: true,
    origin: 'restore',
  });
  await removeWorkspaceAlternate(recoveryId);
}

/** Drops one saved alternate without changing the current workspace. */
export async function discardWorkspaceAlternate(recoveryId: string): Promise<void> {
  await removeWorkspaceAlternate(recoveryId);
}

/** Removes a saved recovery copy without changing the current local workspace,
 * cloud storage, or pending upload queue. */
export async function discardWorkspaceConflict(id: string): Promise<void> {
  const conflicts = await listWorkspaceConflicts();
  const conflict = conflicts.find((item) => item.id === id);
  if (!conflict) return;
  if (isActiveWorkspaceConflict(conflict)) await markWorkspaceConflictResolved(id, 'current');
  else return;
  window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
}

/** Deletes one resolved recovery copy. Active conflicts must be handled in the
 * sync dialog first and are never deleted here. */
export async function discardResolvedWorkspaceConflict(id: string): Promise<void> {
  const conflicts = await listWorkspaceConflicts();
  const conflict = conflicts.find((item) => item.id === id);
  if (!conflict) return;
  if (isActiveWorkspaceConflict(conflict)) {
    throw new Error('这是待处理冲突，请先在同步面板中确认保留哪一端，再清理副本。');
  }
  const removed = await deleteResolvedWorkspaceConflict(id);
  if (removed) window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
}

/** Deletes all resolved recovery copies. Active conflicts are preserved.
 * Returns how many copies were removed. */
export async function discardAllResolvedWorkspaceConflicts(): Promise<number> {
  const removed = await clearResolvedWorkspaceConflicts();
  if (removed > 0) window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
  return removed;
}

function readUnifiedWorkspaceRoomId(): string | null {
  try {
    const settings = JSON.parse(
      localStorage.getItem('smart-line-sync-architecture-v1') ?? 'null',
    ) as { architecture?: string; unifiedRoomId?: string } | null;
    return settings?.architecture === 'unified' && typeof settings.unifiedRoomId === 'string'
      ? settings.unifiedRoomId
      : null;
  } catch {
    return null;
  }
}

function isUnifiedWorkspaceConfigured(): boolean {
  return readUnifiedWorkspaceRoomId() !== null;
}

function isWorkspaceStorageReady(): boolean {
  const targetRoomId = readUnifiedWorkspaceRoomId();
  if (!targetRoomId) return true;
  const stores = [
    useTimelineStore.getState(),
    useEbbStore.getState(),
    useDailyScheduleStore.getState(),
    useGraphStore.getState(),
    useLifeMapStore.getState(),
  ];
  return stores.every((state) => (
    state.liveblocks?.room?.id === targetRoomId
    &&
    state.liveblocks?.room?.getStatus() === 'connected'
    && state.liveblocks?.status === 'connected'
    && !state.liveblocks?.isStorageLoading
  ));
}

export function startWorkspaceQueueTracking(): () => void {
  let timeline = useTimelineStore.getState();
  let ebb = useEbbStore.getState();
  let daily = useDailyScheduleStore.getState();
  let graph = useGraphStore.getState();
  let lifeMap = useLifeMapStore.getState();

  const shouldQueue = () => (
    (isUnifiedWorkspaceConfigured() || isWorkspaceConnectionMutationCaptureActive())
    && !isWorkspaceStorageReady()
    && !isWorkspaceTrackedTransactionActive()
  );
  const queueTrackedFields = (
    changed: Partial<Record<WorkspaceStorageField, unknown>>,
    base: Partial<Record<WorkspaceStorageField, unknown>>,
  ) => {
    const origin = currentWorkspaceMutationOrigin();
    if (!canWorkspaceMutationEnqueue(origin)) return;
    void queueWorkspaceFields(changed, base, { preservePendingFields: true, origin });
  };
  const broadcastHydratedFields = (fields: Partial<Record<WorkspaceStorageField, unknown>>) => {
    if (!isWorkspaceSystemMutationSuppressed() && !shouldQueue() && !isWorkspaceTrackedTransactionActive()) {
      broadcastWorkspaceFields(fields);
    }
  };

  const unsubscribers = [
    useTimelineStore.subscribe((state) => {
      const changed: Partial<Record<WorkspaceStorageField, unknown>> = {};
      const base: Partial<Record<WorkspaceStorageField, unknown>> = {};
      if (state.tasks !== timeline.tasks) {
        changed.tasks = state.tasks;
        base.tasks = timeline.tasks;
      }
      if (state.groups !== timeline.groups) {
        changed.groups = state.groups;
        base.groups = timeline.groups;
      }
      if (state.notes !== timeline.notes) {
        changed.notes = state.notes;
        base.notes = timeline.notes;
      }
      if (state.milestones !== timeline.milestones) {
        changed.milestones = state.milestones;
        base.milestones = timeline.milestones;
      }
      if (state.lifeStages !== timeline.lifeStages) {
        changed.lifeStages = state.lifeStages;
        base.lifeStages = timeline.lifeStages;
      }
      timeline = state;
      if (
        !isWorkspaceQueueSuppressed()
        && shouldQueue()
        && Object.keys(changed).length
      ) {
        queueTrackedFields(changed, base);
      }
      if (Object.keys(changed).length) broadcastHydratedFields(changed);
    }),
    useEbbStore.subscribe((state) => {
      const changed: Partial<Record<WorkspaceStorageField, unknown>> = {};
      const base: Partial<Record<WorkspaceStorageField, unknown>> = {};
      if (state.reviewTasks !== ebb.reviewTasks) {
        changed.reviewTasks = state.reviewTasks;
        base.reviewTasks = ebb.reviewTasks;
      }
      if (state.inboxItems !== ebb.inboxItems) {
        changed.inboxItems = state.inboxItems;
        base.inboxItems = ebb.inboxItems;
      }
      if (state.outlineNodes !== ebb.outlineNodes) {
        changed.outlineNodes = state.outlineNodes;
        base.outlineNodes = ebb.outlineNodes;
      }
      if (state.ebbSettings !== ebb.ebbSettings) {
        changed.ebbSettings = state.ebbSettings;
        base.ebbSettings = ebb.ebbSettings;
      }
      ebb = state;
      if (
        !isWorkspaceQueueSuppressed()
        && shouldQueue()
        && Object.keys(changed).length
      ) {
        queueTrackedFields(changed, base);
      }
      if (Object.keys(changed).length) broadcastHydratedFields(changed);
    }),
    useDailyScheduleStore.subscribe((state) => {
      const previous = daily;
      daily = state;
      const changed: Partial<Record<WorkspaceStorageField, unknown>> = {};
      const base: Partial<Record<WorkspaceStorageField, unknown>> = {};
      if (state.schedules !== previous.schedules) {
        changed.schedules = state.schedules;
        base.schedules = previous.schedules;
      }
      if (
        !isWorkspaceQueueSuppressed()
        && shouldQueue()
        && Object.keys(changed).length
      ) {
        queueTrackedFields(changed, base);
      }
      if (Object.keys(changed).length) broadcastHydratedFields(changed);
    }),
    useGraphStore.subscribe((state) => {
      const previous = graph;
      graph = state;
      if (
        !isWorkspaceQueueSuppressed()
        && shouldQueue()
        && state.nodes !== previous.nodes
      ) {
        queueTrackedFields({ nodes: state.nodes }, { nodes: previous.nodes });
      }
      if (state.nodes !== previous.nodes) broadcastHydratedFields({ nodes: state.nodes });
    }),
    useLifeMapStore.subscribe((state) => {
      const previous = lifeMap;
      lifeMap = state;
      const changed: Partial<Record<WorkspaceStorageField, unknown>> = {};
      const base: Partial<Record<WorkspaceStorageField, unknown>> = {};
      LIFE_MAP_FIELDS.forEach((field) => {
        if (state[field] !== previous[field]) {
          changed[field] = state[field];
          base[field] = previous[field];
        }
      });
      if (!isWorkspaceQueueSuppressed() && shouldQueue() && Object.keys(changed).length) {
        queueTrackedFields(changed, base);
      }
      if (Object.keys(changed).length) broadcastHydratedFields(changed);
    }),
  ];

  return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}
