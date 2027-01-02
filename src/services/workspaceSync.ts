import type { Json } from '@liveblocks/client';
import { useTimelineStore } from '@/store';
import { useEbbStore, EBB_ROOM_PREFIX } from '@/ebb/store';
import { useDailyScheduleStore, DAILY_ROOM_PREFIX } from '@/components/dailySchedule/store';
import { useGraphStore } from '@/graph/store';
import { LIFE_MAP_ROOM_PREFIX, useLifeMapStore } from '@/lifeMap/store';
import { createLiveblocksClient } from '@/store/client';
import {
  createLocalSnapshot,
  createWorkspaceSnapshot,
  createWorkspaceBackup,
  restoreWorkspaceBackup,
  WORKSPACE_SCHEMA_VERSION,
  type WorkspaceBackup,
  type WorkspaceBackupSummary,
} from './workspaceBackup';
import {
  WORKSPACE_QUEUE_EVENT,
  acknowledgeAppliedWorkspaceSync,
  acknowledgeOrRebaseWorkspaceSyncFields,
  acknowledgeWorkspaceSyncFields,
  broadcastWorkspaceFields,
  clearPendingWorkspaceSync,
  getPendingWorkspaceSyncToken,
  isActiveWorkspaceConflict,
  listWorkspaceConflicts,
  markWorkspaceConflictResolved,
  preserveWorkspaceConflict,
  slimResolvedWorkspaceConflict,
  readPendingWorkspaceSync,
  setWorkspaceConnectionMutationCapture,
  setWorkspaceQueueSuppressed,
  type WorkspaceStorageField,
} from './workspaceSyncQueueCore';
import {
  assertWorkspaceQueueDrained,
  buildWorkspaceInitializationFields,
  buildUnifiedRoomCandidates,
  buildUnifiedRoomId,
  buildWorkspaceBindingRoomId,
  commitWorkspaceQueueRevisionSafely,
  collectBlockedEntitiesFromConflictPaths,
  decideLegacyWorkspaceDiscovery,
  decideUnifiedWorkspaceActivation,
  filterConflictingLeaves,
  findWorkspaceFieldConflicts,
  hasWorkspaceFieldSnapshotChanged,
  hashWorkspaceBackup,
  hashWorkspaceValue,
  isBundledDemoWorkspace,
  mergePendingWorkspaceMigrationFields,
  mergeWorkspaceFieldChangesDetailed,
  parseWorkspaceConflictPath,
  shouldBackfillLegacyLifeMapSync,
  withTimeout,
  workspaceHasUserContent,
  workspaceValuesEqual,
} from './workspaceSyncCore';
import { applyWorkspaceFields, readCurrentWorkspaceFields } from './workspaceOfflineQueue';
import { openWorkspaceServerRoom, WorkspaceServerRoom } from './workspaceServerRoom';
import {
  configureWorkspaceConvergence,
  ensureUnifiedWorkspaceConvergence,
  recordWorkspaceVerification,
  startWorkspaceVerificationMonitor,
  stopWorkspaceVerificationMonitor,
  waitForRoomStorageSynchronized,
} from './workspaceSyncConvergence';
export { pauseWorkspaceVerification } from './workspaceSyncConvergence';
import {
  EXPECTED_KEYS,
  assertWorkspaceSchemaSupported,
  createEmptyWorkspaceBase,
  createMergedBackup,
  isJsonRecord,
  normalizeWorkspaceBackupForMigrationComparison,
  retiredFocusRootKeysToDelete,
  rootToBackup,
  summaryOf,
  workspaceProtocolMetadata,
  workspaceRootFromBackup,
} from './workspaceSyncFormat';
import {
  configureWorkspaceQueueFlush,
  deferWorkspaceQueueFlush,
  ensureQueueListener,
  flushWorkspaceQueue,
  reportQueueFlushFailure,
  resetWorkspaceQueueFlushSchedule,
  resetWorkspaceQueueRetry,
  scheduleWorkspaceQueueFlush,
  type WorkspaceQueueFlushResult,
} from './workspaceSyncQueueFlush';
import {
  WORKSPACE_ENTITY_STORAGE_VERSION,
  WORKSPACE_ENTITY_TOMBSTONE_RETENTION_MS,
  WORKSPACE_WRITER_PROTOCOL_VERSION,
  buildWorkspaceEntityInitializationWrites,
  buildWorkspaceEntityWrites,
  collectStaleWorkspaceEntityTombstones,
  countWorkspaceEntityTombstones,
  encodeWorkspaceGroupsForStorage,
  encodeWorkspaceStorageFields,
  estimateWorkspaceRootBytes,
  hasCompleteWorkspaceEntitySidecar,
  materializeWorkspaceEntityRoot,
  workspaceFieldsMatchEntityProjection,
} from './workspaceEntityStorage';
import {
  beginWorkspaceSyncActivity,
  setWorkspaceSyncRuntimeOutcome,
  type WorkspaceSyncActivity,
  type WorkspaceSyncRuntimePhase,
} from './workspaceSyncRuntime';
import {
  buildWorkspaceAlternateRecords,
  persistWorkspaceAlternates,
  verifyWorkspaceAlternatesPersisted,
} from './workspaceAlternateHistory';
import {
  confirmTimelineBlocksRepair,
  createTimelineBlocksRepairPlan,
  executePreparedTimelineBlocksRepair,
  listPendingTimelineBlocksRepairUploads,
  prepareTimelineBlocksRepair,
  readTimelineBlocksRepairUpload,
  timelineBlocksHaveStructuralIssue,
  timelineBlocksNeedRepair,
  type TimelineBlocksRepairUpload,
} from './workspaceTimelineRepair';
import { readWorkspaceSyncDiagnostics, recordWorkspaceCloudConfirmed, recordWorkspaceStorageUsage } from './workspaceSyncDiagnostics';
import { currentWorkspaceHistoryDate } from './workspaceHistory';

/** Liveblocks caps a single LiveObject at 2 MB including keys and values. */
const WORKSPACE_ROOT_LIVE_OBJECT_LIMIT_BYTES = 2 * 1024 * 1024;
const WORKSPACE_ROOT_CAPACITY_WARN_RATIO = 0.75;
const WORKSPACE_STORAGE_WARN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Preflight capacity guard. When the last known root size is already past half
 * the LiveObject budget, measure the exact post-write size before touching the
 * room. Without this guard an oversized batch never gets acknowledged and the
 * UI sits on "等待云端确认" until the sync timeout, which looks like a broken
 * connection instead of a full room.
 */
function assertWorkspaceBatchFitsCapacity(
  rawRoot: Record<string, unknown>,
  storageFields: Record<string, unknown>,
  entityWrites: Record<string, unknown>,
  removedKeys: readonly string[],
): void {
  const knownBytes = readWorkspaceSyncDiagnostics().storageBytes ?? 0;
  if (knownBytes <= WORKSPACE_ROOT_LIVE_OBJECT_LIMIT_BYTES * 0.5) return;
  // Measure the real post-write raw root: the previous representation was the
  // raw root itself, and `storageFields` is already encoded for storage.
  const projected: Record<string, unknown> = { ...rawRoot };
  for (const [key, value] of Object.entries(storageFields)) projected[key] = value;
  for (const [key, value] of Object.entries(entityWrites)) projected[key] = value;
  for (const key of removedKeys) {
    if (!Object.prototype.hasOwnProperty.call(entityWrites, key)) delete projected[key];
  }
  const projectedBytes = estimateWorkspaceRootBytes(projected);
  recordWorkspaceStorageUsage(projectedBytes);
  if (projectedBytes <= WORKSPACE_ROOT_LIVE_OBJECT_LIMIT_BYTES) return;
  throw new Error(
    `云端工作区存储已达上限（约 ${(projectedBytes / 1024 / 1024).toFixed(2)} MB，单个房间根对象上限 2 MB）。`
    + '本次修改已保留在本机，请先在“云同步与完整备份”导出完整备份，再清理历史项目或归档旧数据后重试同步。',
  );
}

/**
 * Estimates the room's serialized root size off the critical path and warns
 * when the root LiveObject approaches its hard 2 MB limit. The root holds
 * every workspace field plus every entity record, so this is the real budget
 * that a large deletion or import can push a workspace over.
 */
function scheduleWorkspaceStorageUsageCheck(snapshot: Record<string, unknown> | null): void {
  if (!snapshot) return;
  const run = () => {
    const bytes = estimateWorkspaceRootBytes(snapshot);
    const metadata = snapshot.metadata;
    const tombstoneGcAt = metadata && typeof metadata === 'object'
      && typeof (metadata as { entityTombstoneGcAt?: unknown }).entityTombstoneGcAt === 'string'
      ? (metadata as { entityTombstoneGcAt: string }).entityTombstoneGcAt
      : undefined;
    const overLimit = bytes >= WORKSPACE_ROOT_LIVE_OBJECT_LIMIT_BYTES * WORKSPACE_ROOT_CAPACITY_WARN_RATIO;
    let shouldNotify = false;
    if (overLimit) {
      const lastWarnAt = readWorkspaceSyncDiagnostics().lastStorageWarnAt;
      shouldNotify = !lastWarnAt || Date.now() - Date.parse(lastWarnAt) > WORKSPACE_STORAGE_WARN_INTERVAL_MS;
    }
    recordWorkspaceStorageUsage(bytes, shouldNotify, {
      tombstoneCount: countWorkspaceEntityTombstones(snapshot),
      tombstoneGcAt,
    });
    if (!shouldNotify) return;
    const message = `云端房间存储占用约 ${(bytes / 1024 / 1024).toFixed(2)} MB（根对象上限 2 MB），建议归档或清理历史数据以免写入失败。`;
    console.warn('[workspace-sync]', message);
    setWorkspaceSyncRuntimeOutcome('connected', message);
  };
  const idle = (window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  }).requestIdleCallback;
  if (typeof idle === 'function') idle(run, { timeout: 3000 });
  else window.setTimeout(run, 1500);
}
export { buildUnifiedRoomId, hashWorkspaceBackup } from './workspaceSyncCore';
export {
  createMergedBackup,
  normalizeWorkspaceBackupForMigrationComparison,
} from './workspaceSyncFormat';
export { flushWorkspaceQueue, retryWorkspaceSyncNow } from './workspaceSyncQueueFlush';
export {
  readWorkspaceSyncRuntimeState,
  WORKSPACE_SYNC_RUNTIME_EVENT,
  type WorkspaceSyncRuntimeState,
  type WorkspaceSyncRuntimePhase,
} from './workspaceSyncRuntime';

export type SyncArchitecture = 'legacy' | 'unified';


export interface WorkspaceSyncSettings {
  architecture: SyncArchitecture;
  roomCode: string;
  unifiedRoomId?: string;
  migratedAt?: string;
  migrationHash?: string;
  serverManaged?: boolean;
}

let activeServerRoom: WorkspaceServerRoom | null = null;
let stopServerMonitor: (() => void) | null = null;

function stopWorkspaceServerConnection(): void {
  stopServerMonitor?.();
  stopServerMonitor = null;
  activeServerRoom = null;
}

async function openUnifiedWorkspaceStorage(roomId: string) {
  const settings = readWorkspaceSyncSettings();
  const server = await openWorkspaceServerRoom(roomId,
    settings.unifiedRoomId === roomId && settings.serverManaged === true);
  return server ? { room: server, leave: () => undefined }
    : createLiveblocksClient().enterRoom(roomId, { initialPresence: {} });
}

async function hydrateWorkspaceServerRoom(room: WorkspaceServerRoom, shouldContinue: () => boolean): Promise<string[]> {
  if (queueFlushInFlight) return [];
  const { root } = await room.getStorage();
  const revision = room.getRevision();
  const remote = materializeWorkspaceEntityRoot(root.toJSON());
  assertWorkspaceSchemaSupported(remote, WORKSPACE_SCHEMA_VERSION);
  const pending = await readPendingWorkspaceSync();
  if (!shouldContinue() || activeServerRoom !== room || room.getStatus() !== 'connected'
    || queueFlushInFlight || room.getRevision() !== revision) return [];
  const current = readCurrentWorkspaceFields([...EXPECTED_KEYS]);
  const fields = Object.fromEntries(EXPECTED_KEYS.flatMap((key) => (
    Object.prototype.hasOwnProperty.call(remote, key)
      && !Object.prototype.hasOwnProperty.call(pending?.fields ?? {}, key)
      && !workspaceValuesEqual(current[key], remote[key]) ? [[key, remote[key]]] : []
  )));
  if (Object.keys(fields).length) {
    await applyWorkspaceFields(fields, 'convergence');
    if (shouldContinue() && activeServerRoom === room) {
      broadcastWorkspaceFields(readCurrentWorkspaceFields(Object.keys(fields) as WorkspaceStorageField[]));
    }
  }
  return Object.keys(fields);
}

export async function readWorkspaceServerRestoreRevision(): Promise<string | null> {
  const room = activeServerRoom;
  if (!room) {
    if (readWorkspaceSyncSettings().serverManaged) throw new Error('请连接工作区后再确认整库恢复。');
    return null;
  }
  await room.getStorage();
  if (activeServerRoom !== room || room.getStatus() !== 'connected') throw new Error('工作区连接已切换。');
  return `${room.id}:${room.getRevision()}`;
}

async function connectWorkspaceServerRoom(
  room: WorkspaceServerRoom,
  roomCode: string,
  shouldContinue: () => boolean,
): Promise<UnifiedWorkspaceConnectionResult> {
  const roomId = room.id;
  stopWorkspaceServerConnection();
  stopWorkspaceVerificationMonitor();
  const stores = [useTimelineStore, useEbbStore, useDailyScheduleStore, useGraphStore, useLifeMapStore] as const;
  for (const store of stores) store.getState().liveblocks?.leaveRoom?.();
  if (!shouldContinue()) throw new Error('工作区连接已切换。');
  writeWorkspaceSyncSettings({ ...readWorkspaceSyncSettings(), architecture: 'unified', roomCode, unifiedRoomId: roomId, serverManaged: true });
  activeServerRoom = room;
  enableAll(roomCode);
  ensureQueueListener();
  reportWorkspaceConnectionProgress('正在提交本机待同步修改…', 'flushing');
  const result = await flushWorkspaceQueue();
  if (!shouldContinue() || activeServerRoom !== room) throw new Error('工作区连接已切换。');
  const repairedFields = await hydrateWorkspaceServerRoom(room, shouldContinue);
  if (!shouldContinue() || activeServerRoom !== room) throw new Error('工作区连接已切换。');
  for (const store of stores) store.getState().setSyncStatus('connected');
  let verifiedDate: string | undefined;
  if (result.conflict) reportWorkspaceConnectionProgress('仍有同步冲突等待处理。', 'conflict');
  else if (await readPendingWorkspaceSync()) reportWorkspaceConnectionProgress('本机仍有修改等待补传。', 'idle');
  else {
    verifiedDate = currentWorkspaceHistoryDate();
    recordWorkspaceVerification(roomId, repairedFields);
  }

  let refreshing = false;
  const refresh = async () => {
    if (refreshing || !shouldContinue() || activeServerRoom !== room || navigator.onLine === false
      || document.visibilityState === 'hidden') return;
    refreshing = true;
    try {
      if (await readPendingWorkspaceSync()) {
        await flushWorkspaceQueue();
      } else {
        const changed = await hydrateWorkspaceServerRoom(room, shouldContinue);
        const date = currentWorkspaceHistoryDate();
        if ((changed.length || verifiedDate !== date) && activeServerRoom === room && shouldContinue()
          && !(await listWorkspaceConflicts()).some(isActiveWorkspaceConflict)) {
          verifiedDate = date;
          recordWorkspaceVerification(roomId, changed);
        }
      }
    } catch (error) {
      if (activeServerRoom === room && shouldContinue()) reportQueueFlushFailure(error);
    } finally {
      refreshing = false;
    }
  };
  const notification = createLiveblocksClient().enterRoom(roomId, { initialPresence: {} });
  const unsubscribe = notification.room.subscribe('event', ({ event }) => {
    if (isJsonRecord(event) && event.type === 'WORKSPACE_REVISION') void refresh();
  });
  const timer = window.setInterval(() => void refresh(), 5_000);
  stopServerMonitor = () => {
    window.clearInterval(timer);
    unsubscribe();
    notification.leave();
  };
  return { roomId, applied: result.applied, repairedFields };
}

export interface WorkspaceMigrationReport {
  version: 1;
  sourceRoomCode: string;
  targetRoomId: string;
  startedAt: string;
  completedAt: string;
  sourceHash: string;
  targetHash: string;
  sourceSummary: WorkspaceBackupSummary;
  targetSummary: WorkspaceBackupSummary;
  verified: boolean;
  legacyRoomsPreserved: true;
}

export interface UnifiedWorkspaceActivationResult {
  roomId: string;
  source: 'new' | 'matching' | 'cloud';
  applied: number;
  repairedFields: string[];
  warning?: string;
}

export interface UnifiedWorkspaceConnectionResult {
  roomId: string;
  applied: number;
  repairedFields: string[];
  warning?: string;
}

export type UnifiedWorkspaceConflictResolution = 'cloud' | 'local' | 'mixed';

export class UnifiedWorkspaceConflictError extends Error {
  readonly code = 'workspace-content-conflict';

  constructor(
    readonly localSummary: WorkspaceBackupSummary,
    readonly remoteSummary: WorkspaceBackupSummary,
    readonly remoteSource: 'unified' | 'legacy' = 'unified',
  ) {
    const remoteLabel = remoteSource === 'legacy' ? '旧房间云端' : '云端';
    super(
      `本机和云端都已有不同数据，已阻止自动连接以避免覆盖。`
        + `本机：${localSummary.tasks} 个项目、${localSummary.lifeMapItems} 项人生规划、${localSummary.reviewTasks} 个复习轮次；`
        + `${remoteLabel}：${remoteSummary.tasks} 个项目、${remoteSummary.lifeMapItems} 项人生规划、${remoteSummary.reviewTasks} 个复习轮次。`
        + `请选择保留云端或保留本机；执行前会为双方创建可恢复快照。`,
    );
    this.name = 'UnifiedWorkspaceConflictError';
  }
}

interface WorkspaceAccountBinding {
  version: 1;
  roomCode: string;
  unifiedRoomId: string;
  updatedAt: string;
}

export interface PendingWorkspaceActivationConflict {
  roomCode: string;
  remoteSource: 'unified' | 'legacy';
  detectedAt: string;
}

const SETTINGS_KEY = 'smart-line-sync-architecture-v1';
const AUTO_DISCOVERY_PAUSED_KEY = 'smart-line-sync-auto-discovery-paused-v1';
const ACTIVATION_CONFLICT_KEY = 'smart-line-sync-activation-conflict-v1';

async function clearRetiredFocusCloudData(room: {
  getStorage: () => Promise<{ root: { toJSON: () => unknown; delete: (key: string) => void } }>;
  batch: (callback: () => void) => void;
}): Promise<void> {
  const { root } = await room.getStorage();
  const snapshot = root.toJSON() as Record<string, unknown>;
  assertWorkspaceSchemaSupported(snapshot, WORKSPACE_SCHEMA_VERSION);
  workspaceProtocolMetadata(isJsonRecord(snapshot.metadata) ? snapshot.metadata : {});
  const keys = retiredFocusRootKeysToDelete(snapshot);
  if (keys.length === 0) return;
  room.batch(() => keys.forEach((key) => root.delete(key)));
}

let queueFlushInFlight: Promise<{ applied: number; conflict: boolean }> | null = null;
let workspaceConnectionOperation: Promise<unknown> | null = null;
let workspaceConnectionActivity: WorkspaceSyncActivity | null = null;
let workspaceResumeOperation: Promise<UnifiedWorkspaceConnectionResult | null> | null = null;
let workspaceReconnectOperation: Promise<UnifiedWorkspaceConnectionResult | null> | null = null;
let workspaceReconnectGeneration = 0;
export const WORKSPACE_CONFLICT_EVENT = 'smartline:workspace-conflict';
export const WORKSPACE_ACTIVATION_CONFLICT_EVENT = 'smartline:workspace-activation-conflict';
export const WORKSPACE_VERIFIED_EVENT = 'smartline:workspace-verified';

export function readPendingWorkspaceActivationConflict(): PendingWorkspaceActivationConflict | null {
  try {
    const value = JSON.parse(localStorage.getItem(ACTIVATION_CONFLICT_KEY) ?? 'null') as Partial<PendingWorkspaceActivationConflict> | null;
    return value
      && typeof value.roomCode === 'string'
      && (value.remoteSource === 'unified' || value.remoteSource === 'legacy')
      && typeof value.detectedAt === 'string'
      ? value as PendingWorkspaceActivationConflict
      : null;
  } catch {
    return null;
  }
}

export function clearPendingWorkspaceActivationConflict(): void {
  const hadConflict = localStorage.getItem(ACTIVATION_CONFLICT_KEY) !== null;
  localStorage.removeItem(ACTIVATION_CONFLICT_KEY);
  if (hadConflict) window.dispatchEvent(new Event(WORKSPACE_ACTIVATION_CONFLICT_EVENT));
}

function recordPendingWorkspaceActivationConflict(
  roomCode: string,
  remoteSource: 'unified' | 'legacy',
): void {
  localStorage.setItem(ACTIVATION_CONFLICT_KEY, JSON.stringify({
    roomCode,
    remoteSource,
    detectedAt: new Date().toISOString(),
  } satisfies PendingWorkspaceActivationConflict));
  window.dispatchEvent(new Event(WORKSPACE_ACTIVATION_CONFLICT_EVENT));
}

export function isWorkspaceConnectionInProgress({ ignoreReconnect = false } = {}): boolean {
  return workspaceConnectionOperation !== null
    && (!ignoreReconnect || workspaceConnectionOperation !== workspaceReconnectOperation);
}

export function isWorkspaceAutoDiscoveryPaused(): boolean {
  return localStorage.getItem(AUTO_DISCOVERY_PAUSED_KEY) === 'true';
}

function reportWorkspaceConnectionProgress(
  message: string,
  phase: WorkspaceSyncRuntimePhase = 'connecting',
): void {
  workspaceConnectionActivity?.update(phase, message);
}

function runWorkspaceConnectionOperation<T>(
  operation: () => Promise<T>,
  phase: WorkspaceSyncRuntimePhase = 'connecting',
  message = '正在连接统一工作区…',
): Promise<T> {
  if (workspaceConnectionOperation) {
    return Promise.reject(new Error('已有工作区连接任务正在进行，请等待当前任务完成后再试。'));
  }
  const activity = beginWorkspaceSyncActivity(phase, message);
  workspaceConnectionActivity = activity;
  // Defer invocation until the activity is registered. Several async flows
  // report progress before their first await; invoking immediately used to
  // lose that first state update.
  const current = Promise.resolve().then(operation);
  workspaceConnectionOperation = current;
  current.then(
    () => {
      if (workspaceConnectionOperation === current) {
        workspaceConnectionOperation = null;
        workspaceConnectionActivity = null;
        activity.finish('connected', '统一工作区已连接，可以正常使用。');
      }
    },
    (error) => {
      if (workspaceConnectionOperation === current) {
        workspaceConnectionOperation = null;
        workspaceConnectionActivity = null;
        activity.fail(error);
      }
    },
  );
  return current;
}

async function captureWorkspaceMutationsDuring<T>(operation: () => Promise<T>): Promise<T> {
  setWorkspaceConnectionMutationCapture(true);
  try {
    return await operation();
  } finally {
    setWorkspaceConnectionMutationCapture(false);
  }
}

export function readWorkspaceSyncSettings(): WorkspaceSyncSettings {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null') as Partial<WorkspaceSyncSettings> | null;
    if (parsed?.architecture === 'unified' && parsed.roomCode && parsed.unifiedRoomId) {
      return parsed as WorkspaceSyncSettings;
    }
  } catch { /* use legacy default */ }
  const timeline = useTimelineStore.getState();
  return { architecture: 'legacy', roomCode: timeline.syncRoomCode || '' };
}

function writeWorkspaceSyncSettings(settings: WorkspaceSyncSettings): void {
  const previous = readWorkspaceSyncSettings();
  const preserveServerMode = previous.serverManaged && previous.unifiedRoomId === settings.unifiedRoomId;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(preserveServerMode ? { ...settings, serverManaged: true } : settings));
  if (settings.architecture === 'unified') localStorage.removeItem(AUTO_DISCOVERY_PAUSED_KEY);
  if (settings.architecture === 'unified') clearPendingWorkspaceActivationConflict();
}

function enableAll(code: string): void {
  useTimelineStore.getState().enableSync(code);
  useEbbStore.getState().enableSync(code);
  useDailyScheduleStore.getState().enableSync(code);
  useGraphStore.getState().enableSync(code);
  useLifeMapStore.getState().enableSync(code);
}

function enterOrReconnectUnifiedRoom(
  liveblocks: {
    room?: { id: string; getStatus: () => string; reconnect: () => void } | null;
    enterRoom?: (roomId: string) => void;
  } | undefined,
  roomId: string,
): void {
  const currentRoom = liveblocks?.room;
  const currentStatus = currentRoom?.getStatus();
  if (currentRoom?.id === roomId) {
    if (currentStatus === 'initial' || currentStatus === 'disconnected') currentRoom.reconnect();
    // A foreground event can race with a normal connection. Re-entering an
    // already healthy room restarts work without making the data any fresher.
    return;
  }
  liveblocks?.enterRoom?.(roomId);
}

function waitForRoomConnected(
  room: { getStatus: () => string; reconnect?: () => void },
  timeoutMs = 15_000,
): Promise<void> {
  if (room.getStatus() === 'connected') return Promise.resolve();
  const status = room.getStatus();
  if (status === 'initial' || status === 'disconnected') room.reconnect?.();
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (room.getStatus() === 'connected') {
        window.clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        window.clearInterval(timer);
        reject(new Error('连接云端工作区超时，请检查网络后重试。'));
      }
    }, 100);
  });
}

export function disconnectWorkspace(disable = false): void {
  stopWorkspaceServerConnection();
  stopWorkspaceVerificationMonitor();
  resetWorkspaceQueueFlushSchedule();
  setWorkspaceSyncRuntimeOutcome('idle', disable ? '同步已关闭。' : '工作区已断开。');
  const stores = [useTimelineStore.getState(), useEbbStore.getState(), useDailyScheduleStore.getState(), useGraphStore.getState(), useLifeMapStore.getState()];
  stores.forEach((store) => store.liveblocks?.leaveRoom?.());
  if (disable) {
    workspaceReconnectGeneration += 1;
    stores.forEach((store) => store.disableSync());
    localStorage.removeItem(SETTINGS_KEY);
    localStorage.setItem(AUTO_DISCOVERY_PAUSED_KEY, 'true');
    clearPendingWorkspaceActivationConflict();
  }
}

export function connectLegacyWorkspace(fallbackCode?: string): void {
  stopWorkspaceServerConnection();
  stopWorkspaceVerificationMonitor();
  const timeline = useTimelineStore.getState();
  const ebb = useEbbStore.getState();
  const daily = useDailyScheduleStore.getState();
  const graph = useGraphStore.getState();
  const lifeMap = useLifeMapStore.getState();
  const code = fallbackCode || timeline.syncRoomCode || ebb.syncRoomCode || daily.syncRoomCode || graph.syncRoomCode || lifeMap.syncRoomCode;
  if (!code) return;
  const existing = timeline.syncEnabled || ebb.syncEnabled || daily.syncEnabled || graph.syncEnabled || lifeMap.syncEnabled;
  if (!existing) enableAll(code);

  // Life Map was added after the original four legacy modules. Existing users
  // therefore have a valid workspace code but no module-specific Life Map
  // setting. Backfill that setting once so the new module joins the same
  // workspace automatically on every device instead of remaining local-only.
  if (shouldBackfillLegacyLifeMapSync(existing, lifeMap.syncEnabled)) lifeMap.enableSync(code);

  const connectedTimeline = useTimelineStore.getState();
  const connectedEbb = useEbbStore.getState();
  const connectedDaily = useDailyScheduleStore.getState();
  const connectedGraph = useGraphStore.getState();
  const connectedLifeMap = useLifeMapStore.getState();
  if (connectedTimeline.syncEnabled) connectedTimeline.liveblocks?.enterRoom?.(connectedTimeline.syncRoomCode || code);
  if (connectedEbb.syncEnabled) connectedEbb.liveblocks?.enterRoom?.(`${EBB_ROOM_PREFIX}${connectedEbb.syncRoomCode || code}`);
  if (connectedDaily.syncEnabled) connectedDaily.liveblocks?.enterRoom?.(`${DAILY_ROOM_PREFIX}${connectedDaily.syncRoomCode || code}`);
  if (connectedGraph.syncEnabled) connectedGraph.liveblocks?.enterRoom?.(`graph-${connectedGraph.syncRoomCode || code}`);
  if (connectedLifeMap.syncEnabled) connectedLifeMap.liveblocks?.enterRoom?.(`${LIFE_MAP_ROOM_PREFIX}${connectedLifeMap.syncRoomCode || code}`);
}

export async function connectUnifiedWorkspace(
  roomCode: string,
  roomId?: string,
  shouldContinue: () => boolean = () => true,
  verifyInBackground = false,
): Promise<UnifiedWorkspaceConnectionResult> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  const settings = readWorkspaceSyncSettings();
  const targetRoomId = roomId || settings.unifiedRoomId || buildUnifiedRoomId(roomCode);
  const server = await openWorkspaceServerRoom(targetRoomId,
    settings.unifiedRoomId === targetRoomId && settings.serverManaged === true);
  assertCurrent();
  if (server) return await connectWorkspaceServerRoom(server, roomCode, shouldContinue);
  stopWorkspaceServerConnection();
  stopWorkspaceVerificationMonitor();
  setWorkspaceQueueSuppressed(true);
  try {
    reportWorkspaceConnectionProgress('正在建立统一工作区连接…', 'connecting');
    enableAll(roomCode);
    enterOrReconnectUnifiedRoom(useTimelineStore.getState().liveblocks, targetRoomId);
    enterOrReconnectUnifiedRoom(useEbbStore.getState().liveblocks, targetRoomId);
    enterOrReconnectUnifiedRoom(useDailyScheduleStore.getState().liveblocks, targetRoomId);
    enterOrReconnectUnifiedRoom(useGraphStore.getState().liveblocks, targetRoomId);
    enterOrReconnectUnifiedRoom(useLifeMapStore.getState().liveblocks, targetRoomId);
    ensureQueueListener();

    await waitForUnifiedStorage(targetRoomId);
    assertCurrent();
    const connectedRoom = useTimelineStore.getState().liveblocks?.room;
    if (!connectedRoom || connectedRoom.id !== targetRoomId) {
      throw new Error('统一工作区连接已切换，无法补传本机修改。');
    }
    // An explicitly disconnected Room keeps a resolved getStorage() cache.
    // Do not merge the durable queue over that cache until Liveblocks has
    // completed the reconnect handshake and synchronized its storage state.
    await waitForRoomStorageSynchronized(connectedRoom);
    assertCurrent();
    await clearRetiredFocusCloudData(connectedRoom);
    assertCurrent();
    reportWorkspaceConnectionProgress('云端已连接，正在补传本机离线修改…', 'flushing');
    resetWorkspaceQueueFlushSchedule(false);
    let flushed = await flushWorkspaceQueue();
    assertCurrent();
    // Edits made while the flush was in flight create a newer durable
    // revision. Drain those in bounded rounds instead of reporting a false
    // "still waiting to upload" connection failure.
    for (let round = 0; round < 4 && !flushed.conflict; round += 1) {
      const pendingNow = await readPendingWorkspaceSync();
      if (!pendingNow || Object.keys(pendingNow.fields).length === 0) break;
      assertCurrent();
      flushed = await flushWorkspaceQueue();
      assertCurrent();
    }
    const remaining = await readPendingWorkspaceSync();
    assertWorkspaceQueueDrained({
      pendingFieldCount: Object.keys(remaining?.fields ?? {}).length,
      conflictDetected: flushed.conflict,
    });

    const room = useTimelineStore.getState().liveblocks?.room;
    if (!room || room.getStatus() !== 'connected') {
      throw new Error('统一工作区连接在补传完成前中断，请检查网络后重试。');
    }
    await waitForRoomStorageSynchronized(room);
    assertCurrent();
    if (verifyInBackground) {
      reportWorkspaceConnectionProgress('云端已连接，完整一致性校验将在后台继续。', 'connected');
      startWorkspaceVerificationMonitor(targetRoomId);
      window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
      return { roomId: targetRoomId, applied: flushed.applied, repairedFields: [] };
    }
    reportWorkspaceConnectionProgress('补传已确认，正在校验五个数据域的一致性…', 'verifying');
    const repairedFields = await ensureUnifiedWorkspaceConvergence(targetRoomId, shouldContinue);
    assertCurrent();
    recordWorkspaceVerification(targetRoomId, repairedFields);
    startWorkspaceVerificationMonitor(targetRoomId);
    window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
    return { roomId: targetRoomId, applied: flushed.applied, repairedFields };
  } finally {
    window.setTimeout(() => setWorkspaceQueueSuppressed(false), 0);
  }
}

export async function activateUnifiedWorkspace(roomCode: string, identity: string): Promise<UnifiedWorkspaceConnectionResult> {
  return await activateUnifiedWorkspaceSafely(roomCode, identity);
}

async function reconnectConfiguredWorkspaceInternal(
  identity?: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceConnectionResult | null> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  const settings = readWorkspaceSyncSettings();
  const anyEnabled = [useTimelineStore, useEbbStore, useDailyScheduleStore, useGraphStore, useLifeMapStore]
    .some((store) => store.getState().syncEnabled);
  if (anyEnabled && settings.architecture === 'unified' && settings.unifiedRoomId) {
    await initializeUnifiedRoomBeforeConnect(
      settings.unifiedRoomId,
      createWorkspaceBackup(),
      null,
      false,
      shouldContinue,
    );
    assertCurrent();
    const connected = await connectUnifiedWorkspace(settings.roomCode, settings.unifiedRoomId, shouldContinue, true);
    assertCurrent();
    // This binding was already saved when the workspace was activated. Refresh
    // it opportunistically without making every normal startup wait for another
    // room connection and storage acknowledgement.
    if (identity) {
      void tryWriteWorkspaceAccountBinding(identity, {
        roomCode: settings.roomCode,
        unifiedRoomId: settings.unifiedRoomId,
      });
    }
    return connected;
  }
  if (anyEnabled) {
    if (identity && settings.architecture === 'legacy') {
      let binding: WorkspaceAccountBinding | null = null;
      try {
        binding = await readWorkspaceAccountBinding(identity, historicalIdentity);
      } catch (error) {
        assertCurrent();
        reportWorkspaceConnectionProgress(
          `暂时无法检查账号统一工作区，已继续连接旧房间：${error instanceof Error ? error.message : '未知错误'}`,
        );
      }
      assertCurrent();
      if (binding) {
        return await activateUnifiedWorkspaceSafelyInternal(binding.roomCode, identity, historicalIdentity, shouldContinue);
      }
    }
    assertCurrent();
    connectLegacyWorkspace(settings.roomCode);
    return null;
  }

  // A deliberate temporary disconnect keeps the unified binding but disables
  // every module. Re-enable it safely on startup instead of treating the device
  // as permanently unconfigured.
  if (settings.architecture === 'unified' && settings.unifiedRoomId && identity) {
    return await activateUnifiedWorkspaceSafelyInternal(settings.roomCode, identity, historicalIdentity, shouldContinue);
  }
  if (!identity) return null;
  if (isWorkspaceAutoDiscoveryPaused()) return null;

  // The account binding lives in a small owner-scoped Liveblocks room, so a new
  // browser can discover its workspace after GitHub login without copying
  // per-device localStorage settings.
  const binding = await readWorkspaceAccountBinding(identity, historicalIdentity);
  assertCurrent();
  if (!binding) return null;
  return await activateUnifiedWorkspaceSafelyInternal(binding.roomCode, identity, historicalIdentity, shouldContinue);
}

export function reconnectConfiguredWorkspace(
  identity?: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceConnectionResult | null> {
  const generation = workspaceReconnectGeneration;
  const operation = runWorkspaceConnectionOperation(() => captureWorkspaceMutationsDuring(
    () => reconnectConfiguredWorkspaceInternal(identity, historicalIdentity,
      () => generation === workspaceReconnectGeneration && shouldContinue()),
  ));
  if (workspaceConnectionOperation === operation) {
    workspaceReconnectOperation = operation;
    const clear = () => { if (workspaceReconnectOperation === operation) workspaceReconnectOperation = null; };
    void operation.then(clear, clear);
  }
  return operation;
}

/**
 * Restores normal syncing after a foreground/network event without replacing a
 * healthy room.  The expensive initialization path remains reserved for an
 * actual reconnect, migration, or first activation.
 */
export function resumeConfiguredWorkspace(
  identity?: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceConnectionResult | null> {
  if (workspaceResumeOperation) return workspaceResumeOperation;
  if (workspaceConnectionOperation) {
    return workspaceConnectionOperation as Promise<UnifiedWorkspaceConnectionResult | null>;
  }

  const operation = (async (): Promise<UnifiedWorkspaceConnectionResult | null> => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
    const settings = readWorkspaceSyncSettings();
    if (stopServerMonitor && activeServerRoom?.id === settings.unifiedRoomId && activeServerRoom
      && activeServerRoom.getStatus() === 'connected') {
      const server = activeServerRoom;
      const repairedFields = await hydrateWorkspaceServerRoom(server, shouldContinue);
      if (!shouldContinue()) throw new Error('工作区连接已切换。');
      if (await readPendingWorkspaceSync()) scheduleWorkspaceQueueFlush('leading');
      return { roomId: server.id, applied: 0, repairedFields };
    }
    if (
      settings.architecture === 'unified'
      && settings.unifiedRoomId
      && isUnifiedStorageReady(settings.unifiedRoomId)
    ) {
      ensureQueueListener();
      startWorkspaceVerificationMonitor(settings.unifiedRoomId);
      const pending = await readPendingWorkspaceSync();
      const activeConflictCount = (await listWorkspaceConflicts())
        .filter(isActiveWorkspaceConflict).length;
      if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
      if (pending) scheduleWorkspaceQueueFlush('leading');
      if (activeConflictCount > 0) {
        setWorkspaceSyncRuntimeOutcome(
          'conflict',
          `云端连接已复用，但仍有 ${activeConflictCount} 条同步冲突等待处理。`,
        );
      } else if (pending) {
        setWorkspaceSyncRuntimeOutcome(
          'idle',
          '云端连接已复用，本机修改等待云端确认。',
        );
      } else {
        setWorkspaceSyncRuntimeOutcome('connected', '云端连接已复用。');
      }
      return { roomId: settings.unifiedRoomId, applied: 0, repairedFields: [] };
    }
    return await reconnectConfiguredWorkspace(identity, historicalIdentity, shouldContinue);
  })();
  workspaceResumeOperation = operation;
  void operation.then(
    () => { if (workspaceResumeOperation === operation) workspaceResumeOperation = null; },
    () => { if (workspaceResumeOperation === operation) workspaceResumeOperation = null; },
  );
  return operation;
}

// The queue flush scheduler lives in its own module; wire it to the real
// connection-level state here. `let` bindings are hoisted, so configuring at
// module evaluation time is safe as long as the callbacks are only invoked
// later.
configureWorkspaceQueueFlush({
  getInFlight: () => queueFlushInFlight,
  setInFlight: (value) => { queueFlushInFlight = value; },
  isConnecting: () => workspaceConnectionActivity !== null,
  flushInternal: () => flushWorkspaceQueueInternal(),
  resumeWorkspace: () => resumeConfiguredWorkspace(),
  readArchitecture: () => readWorkspaceSyncSettings().architecture,
});

// The periodic verification/convergence loop also lives in its own module.
// Wire its callbacks back to the orchestrator (queue flush, failure reporting,
// and the exported verification event name).
configureWorkspaceConvergence({
  flushQueue: () => flushWorkspaceQueue(),
  reportFailure: (error) => reportQueueFlushFailure(error),
  verifiedEvent: WORKSPACE_VERIFIED_EVENT,
});

function waitForUnifiedStorage(targetRoomId: string, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const evaluate = () => {
      const stores = [useTimelineStore.getState(), useEbbStore.getState(), useDailyScheduleStore.getState(), useGraphStore.getState(), useLifeMapStore.getState()];
      return stores.every((store) => (
        store.liveblocks?.room?.id === targetRoomId
        && store.liveblocks?.status === 'connected'
        && !store.liveblocks?.isStorageLoading
      ));
    };
    if (evaluate()) {
      resolve();
      return;
    }
    const timer = window.setInterval(() => {
      if (evaluate()) {
        window.clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        window.clearInterval(timer);
        reject(new Error('统一工作区连接超时，已保留旧房间，可稍后重试。'));
      }
    }, 250);
  });
}

function isUnifiedStorageReady(targetRoomId: string): boolean {
  const stores = [
    useTimelineStore.getState(),
    useEbbStore.getState(),
    useDailyScheduleStore.getState(),
    useGraphStore.getState(),
    useLifeMapStore.getState(),
  ];
  return stores.every((store) => (
    store.liveblocks?.room?.id === targetRoomId
    && store.liveblocks?.room?.getStatus() === 'connected'
    && store.liveblocks?.status === 'connected'
    && !store.liveblocks?.isStorageLoading
  ));
}

async function inspectRoom(roomId: string, label: string): Promise<Record<string, unknown>> {
  const { room, leave } = await openUnifiedWorkspaceStorage(roomId);
  try {
    // getStorage() remains resolved while an existing Room is disconnected and
    // would otherwise expose its stale pre-disconnect cache as "cloud" data.
    await waitForRoomConnected(room);
    const { root } = await withTimeout(
      room.getStorage(),
      15_000,
      `读取${label}超时。请检查网络、登录状态和 Liveblocks Secret Key 后重试。`,
    );
    await waitForRoomStorageSynchronized(room);
    return materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
  } finally {
    leave();
  }
}

function parseWorkspaceAccountBinding(
  value: unknown,
  identity: string,
  historicalIdentity?: string,
): WorkspaceAccountBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1
    || typeof record.roomCode !== 'string'
    || typeof record.unifiedRoomId !== 'string'
    || typeof record.updatedAt !== 'string') return null;
  const allowedRoomIds = buildUnifiedRoomCandidates(record.roomCode, identity, historicalIdentity);
  if (!allowedRoomIds.includes(record.unifiedRoomId)) return null;
  return record as unknown as WorkspaceAccountBinding;
}

async function readWorkspaceAccountBinding(
  identity: string,
  historicalIdentity?: string,
): Promise<WorkspaceAccountBinding | null> {
  // The stable GitHub-id room is authoritative. A stale historical-login
  // binding must not permanently block auto-connect after the stable binding
  // has been written by a newer client.
  const primaryRoot = await inspectRoom(buildWorkspaceBindingRoomId(identity), '账号工作区绑定');
  const primary = parseWorkspaceAccountBinding(primaryRoot.workspaceBinding, identity, historicalIdentity);
  if (primary) return primary;

  if (!historicalIdentity || buildWorkspaceBindingRoomId(historicalIdentity) === buildWorkspaceBindingRoomId(identity)) {
    return null;
  }
  const historicalRoot = await inspectRoom(buildWorkspaceBindingRoomId(historicalIdentity), '历史账号工作区绑定');
  return parseWorkspaceAccountBinding(historicalRoot.workspaceBinding, identity, historicalIdentity);
}

async function writeWorkspaceAccountBinding(
  identity: string,
  binding: Omit<WorkspaceAccountBinding, 'version' | 'updatedAt'>,
): Promise<void> {
  const roomId = buildWorkspaceBindingRoomId(identity);
  const { room, leave } = createLiveblocksClient().enterRoom(roomId, { initialPresence: {} });
  try {
    const { root } = await withTimeout(
      room.getStorage(),
      15_000,
      '保存账号工作区绑定超时，请检查网络后重试。',
    );
    root.set('workspaceBinding', {
      version: 1,
      ...binding,
      updatedAt: new Date().toISOString(),
    } as Json);
    await waitForRoomStorageSynchronized(room);
  } finally {
    leave();
  }
}

async function tryWriteWorkspaceAccountBinding(
  identity: string,
  binding: Omit<WorkspaceAccountBinding, 'version' | 'updatedAt'>,
): Promise<string | undefined> {
  try {
    await writeWorkspaceAccountBinding(identity, binding);
    return undefined;
  } catch (error) {
    const detail = error instanceof Error ? error.message : '未知错误';
    const warning = `数据同步已经完成，但账号自动发现绑定保存失败：${detail} 下次重连会自动重试；其他设备仍可手动输入同一房间号。`;
    reportWorkspaceConnectionProgress(warning);
    return warning;
  }
}

interface InspectedUnifiedWorkspaceTarget {
  roomId: string;
  root: Record<string, unknown>;
  hasStorage: boolean;
}

async function inspectUnifiedWorkspaceTarget(
  roomCode: string,
  identity: string,
  historicalIdentity: string | undefined,
  local: WorkspaceBackup,
): Promise<InspectedUnifiedWorkspaceTarget> {
  const candidates = buildUnifiedRoomCandidates(roomCode, identity, historicalIdentity);
  const candidateRoots = await Promise.all(candidates.map((roomId, index) =>
    inspectRoom(roomId, index === 0 ? '统一工作区' : '历史统一工作区'),
  ));
  const candidateHasStorage = candidateRoots.map((root) => EXPECTED_KEYS.some((key) => root[key] !== undefined));
  let selectedIndex = candidateHasStorage[0] ? 0 : candidateHasStorage.findIndex(Boolean);
  if (selectedIndex < 0) selectedIndex = 0;

  const populatedIndexes = candidateHasStorage
    .map((hasStorage, index) => hasStorage ? index : -1)
    .filter((index) => index >= 0);
  if (populatedIndexes.length > 1) {
    const hashes = await Promise.all(populatedIndexes.map((index) =>
      hashWorkspaceBackup(rootToBackup(candidateRoots[index], local)),
    ));
    if (new Set(hashes).size > 1) {
      throw new Error('检测到 GitHub ID 房间和历史用户名房间同时存在不同数据，已阻止自动连接。请先导出两端备份后再合并。');
    }
    selectedIndex = 0;
  }

  return {
    roomId: candidates[selectedIndex],
    root: candidateRoots[selectedIndex],
    hasStorage: candidateHasStorage[selectedIndex],
  };
}

/**
 * First-time unified activation is deliberately fail-closed.  Empty devices
 * may join an existing cloud workspace and equal workspaces may reconnect, but
 * two different non-empty workspaces are never silently overlaid.
 */
async function activateUnifiedWorkspaceSafelyInternal(
  roomCode: string,
  identity: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceActivationResult> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  reportWorkspaceConnectionProgress('正在读取本机工作区并创建安全快照…');
  const local = createWorkspaceBackup();
  await createLocalSnapshot('首次连接统一工作区前');
  assertCurrent();
  reportWorkspaceConnectionProgress('安全快照已完成，正在查找账号对应的云端工作区…');
  const target = await inspectUnifiedWorkspaceTarget(roomCode, identity, historicalIdentity, local);
  assertCurrent();
  const targetRoomId = target.roomId;
  const remoteRoot = target.root;
  assertWorkspaceSchemaSupported(remoteRoot, WORKSPACE_SCHEMA_VERSION);
  const hasRemoteStorage = target.hasStorage;

  reportWorkspaceConnectionProgress('已读取云端数据，正在修复旧格式并比较本机内容…');
  const remote = rootToBackup(remoteRoot, local);
  const [localHash, remoteHash] = await Promise.all([
    hashWorkspaceBackup(local),
    hashWorkspaceBackup(remote),
  ]);
  assertCurrent();
  const [localSummary, remoteSummary] = [summaryOf(local), summaryOf(remote)];
  // A newly opened device contains only product samples until it downloads the
  // workspace. Count that state as empty so it can safely adopt cloud data.
  const localDecisionSummary = isBundledDemoWorkspace(local)
    ? { ...localSummary, tasks: 0, groups: 0, lifeStages: 0, lifeMapItems: 0, reviewTasks: 0, dailyDays: 0, graphNodes: 0 }
    : localSummary;
  const decision = decideUnifiedWorkspaceActivation(hasRemoteStorage, localHash, remoteHash, localDecisionSummary, remoteSummary);
  if (decision !== 'conflict') {
    await initializeUnifiedRoomBeforeConnect(
      targetRoomId,
      decision === 'new' ? local : remote,
      remoteRoot,
      decision === 'new',
      shouldContinue,
    );
    assertCurrent();
    writeWorkspaceSyncSettings({ architecture: 'unified', roomCode, unifiedRoomId: targetRoomId });
    const connected = await connectUnifiedWorkspace(roomCode, targetRoomId, shouldContinue);
    assertCurrent();
    reportWorkspaceConnectionProgress('数据已一致，正在保存账号工作区绑定…');
    const warning = await tryWriteWorkspaceAccountBinding(identity, { roomCode, unifiedRoomId: targetRoomId });
    if (!warning) reportWorkspaceConnectionProgress('统一工作区连接及完整校验均已完成。');
    return {
      roomId: connected.roomId,
      source: decision,
      applied: connected.applied,
      repairedFields: connected.repairedFields,
      warning,
    };
  }

  recordPendingWorkspaceActivationConflict(roomCode, 'unified');
  throw new UnifiedWorkspaceConflictError(localSummary, remoteSummary);
}

export function activateUnifiedWorkspaceSafely(
  roomCode: string,
  identity: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceActivationResult> {
  return runWorkspaceConnectionOperation(() => captureWorkspaceMutationsDuring(
    () => activateUnifiedWorkspaceSafelyInternal(roomCode, identity, historicalIdentity, shouldContinue),
  ));
}

async function activateWorkspaceWithLegacyDiscoveryInternal(
  roomCode: string,
  identity: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceActivationResult> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  const local = createWorkspaceBackup();
  reportWorkspaceConnectionProgress('正在检查统一工作区及旧版五个云端房间…');
  const unifiedTarget = await inspectUnifiedWorkspaceTarget(roomCode, identity, historicalIdentity, local);
  assertCurrent();
  if (unifiedTarget.hasStorage) {
    return await activateUnifiedWorkspaceSafelyInternal(roomCode, identity, historicalIdentity, shouldContinue);
  }

  // A new browser has no per-device legacy flags. Probe the old five-room
  // layout before creating an empty unified room, otherwise the new device can
  // accidentally strand the tablet's existing data in the legacy rooms.
  const legacy = await inspectLegacyWorkspaceWithBase(roomCode, createEmptyWorkspaceBase());
  assertCurrent();
  if (!workspaceHasUserContent(legacy.summary)) {
    return await activateUnifiedWorkspaceSafelyInternal(roomCode, identity, historicalIdentity, shouldContinue);
  }

  const [localHash, localSummary] = await Promise.all([
    hashWorkspaceBackup(local),
    Promise.resolve(summaryOf(local)),
  ]);
  assertCurrent();
  const localDecisionSummary = isBundledDemoWorkspace(local)
    ? { ...localSummary, tasks: 0, groups: 0, lifeStages: 0, lifeMapItems: 0, reviewTasks: 0, dailyDays: 0, graphNodes: 0 }
    : localSummary;
  const discoveryDecision = decideLegacyWorkspaceDiscovery(
    false,
    true,
    localHash,
    legacy.hash,
    localDecisionSummary,
  );
  if (discoveryDecision === 'conflict') {
    recordPendingWorkspaceActivationConflict(roomCode, 'legacy');
    throw new UnifiedWorkspaceConflictError(localSummary, legacy.summary, 'legacy');
  }

  const pendingBeforeAdoption = await readPendingWorkspaceSync();
  await createWorkspaceSnapshot(legacy.backup, '首次连接时发现的旧房间云端副本');
  assertCurrent();
  if (discoveryDecision === 'legacy-cloud') {
    reportWorkspaceConnectionProgress('已发现旧房间数据，正在安全加载并迁移到统一工作区…');
    setWorkspaceQueueSuppressed(true);
    try {
      await restoreWorkspaceBackup(legacy.backup, { suppressSyncJournal: true });
      if (pendingBeforeAdoption) await clearPendingWorkspaceSync(pendingBeforeAdoption);
    } finally {
      setWorkspaceQueueSuppressed(false);
    }
  }
  assertCurrent();
  const migration = await migrateLegacyWorkspaceInternal(roomCode, identity, shouldContinue);
  reportWorkspaceConnectionProgress('旧房间数据已迁移，统一工作区连接和校验均已完成。');
  return {
    roomId: migration.targetRoomId,
    source: discoveryDecision === 'legacy-matching' ? 'matching' : 'cloud',
    applied: 0,
    repairedFields: [],
  };
}

export function activateWorkspaceWithLegacyDiscovery(
  roomCode: string,
  identity: string,
  historicalIdentity?: string,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceActivationResult> {
  return runWorkspaceConnectionOperation(() => captureWorkspaceMutationsDuring(
    () => activateWorkspaceWithLegacyDiscoveryInternal(roomCode, identity, historicalIdentity, shouldContinue),
  ));
}

async function overwriteUnifiedRoomFromBackup(
  roomId: string,
  backup: WorkspaceBackup,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  const { room, leave } = await openUnifiedWorkspaceStorage(roomId);
  try {
    const { root } = await withTimeout(
      room.getStorage(),
      15_000,
      '连接云端工作区超时，请检查网络后重试。',
    );
    assertCurrent();
    const fields = workspaceRootFromBackup(backup);
    const storageFields = encodeWorkspaceStorageFields(fields);
    const currentRoot = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
    const writeId = crypto.randomUUID();
    const entityWrites = buildWorkspaceEntityWrites(currentRoot, fields, writeId);
    const metadata = isJsonRecord(currentRoot.metadata) ? currentRoot.metadata : {};
    const nextMetadata = workspaceProtocolMetadata(metadata);
    assertCurrent();
    room.batch(() => {
      for (const [key, value] of Object.entries(storageFields)) root.set(key, value as Json);
      for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
      root.set('metadata', nextMetadata);
    });
    await waitForRoomStorageSynchronized(room);
  } finally {
    leave();
  }
}

async function initializeUnifiedRoomBeforeConnect(
  roomId: string,
  backup: WorkspaceBackup,
  inspectedRoot: Record<string, unknown> | null,
  overwriteExisting: boolean,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  reportWorkspaceConnectionProgress('正在确认云端工作区结构和初始化状态…', 'initializing');
  const { room, leave } = await openUnifiedWorkspaceStorage(roomId);
  try {
    const { root } = await withTimeout(
      room.getStorage(),
      15_000,
      '初始化统一工作区超时，请检查网络后重试。',
    );
    assertCurrent();
    const rawCurrentRoot = root.toJSON() as Record<string, unknown>;
    const currentRoot = materializeWorkspaceEntityRoot(rawCurrentRoot);
    assertWorkspaceSchemaSupported(currentRoot, WORKSPACE_SCHEMA_VERSION);
    if (inspectedRoot && hasWorkspaceFieldSnapshotChanged(
      inspectedRoot,
      currentRoot,
      [...EXPECTED_KEYS, 'metadata'],
    )) {
      throw new Error('统一工作区在初始化期间发生变化，已停止连接以避免覆盖，请重试。');
    }
    const initializationFields = buildWorkspaceInitializationFields(
      currentRoot,
      workspaceRootFromBackup(backup),
      overwriteExisting,
    );
    const currentMetadata = isJsonRecord(currentRoot.metadata) ? currentRoot.metadata : {};
    const expectedRoot = { ...currentRoot, ...initializationFields };
    if (currentMetadata.schemaVersion !== WORKSPACE_SCHEMA_VERSION && expectedRoot.groups !== undefined) {
      // Schema upgrades re-encode the top-level `groups` field with child
      // references so the legacy full task copies inside group children are
      // removed from the root LiveObject.
      initializationFields.groups = expectedRoot.groups;
    }
    const expectedFields = Object.fromEntries(EXPECTED_KEYS.map((key) => [key, expectedRoot[key]]));
    const needsEntityInitialization = currentMetadata.entityStorageVersion !== WORKSPACE_ENTITY_STORAGE_VERSION
      || currentMetadata.schemaVersion !== WORKSPACE_SCHEMA_VERSION
      || !hasCompleteWorkspaceEntitySidecar(rawCurrentRoot, expectedFields);
    const entityWrites = needsEntityInitialization
      ? buildWorkspaceEntityInitializationWrites(
        expectedFields,
        crypto.randomUUID(),
      )
      : {};
    if (Object.keys(initializationFields).length === 0
      && !needsEntityInitialization
      && currentMetadata.schemaVersion === WORKSPACE_SCHEMA_VERSION
      && currentMetadata.writerProtocolVersion === WORKSPACE_WRITER_PROTOCOL_VERSION) return;
    assertCurrent();
    const storageInitializationFields = encodeWorkspaceStorageFields(initializationFields, expectedRoot.tasks);
    const nextMetadata = workspaceProtocolMetadata(currentMetadata);
    room.batch(() => {
      for (const [key, value] of Object.entries(storageInitializationFields)) root.set(key, value as Json);
      for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
      root.set('metadata', nextMetadata);
    });
    await waitForRoomStorageSynchronized(room);
    assertCurrent();
    assertCurrent();
    const confirmedRoot = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
    if (EXPECTED_KEYS.some((key) => confirmedRoot[key] === undefined)
      || hasWorkspaceFieldSnapshotChanged(expectedRoot, confirmedRoot, EXPECTED_KEYS)) {
      throw new Error('统一工作区初始化确认失败，已停止连接以避免覆盖，请重试。');
    }
  } finally {
    leave();
  }
}

async function resolveLegacyWorkspaceConflictInternal(
  roomCode: string,
  identity: string,
  resolution: UnifiedWorkspaceConflictResolution,
  historicalIdentity?: string,
  domainResolution?: Partial<Record<WorkspaceStorageField, 'cloud' | 'local'>>,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceConnectionResult> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  const local = createWorkspaceBackup();
  const legacy = await inspectLegacyWorkspaceWithBase(roomCode, createEmptyWorkspaceBase());
  assertCurrent();
  if (!workspaceHasUserContent(legacy.summary)) {
    throw new Error('旧房间当前已没有可迁移内容，请重新执行普通连接。');
  }
  const pendingBeforeResolution = await readPendingWorkspaceSync();
  assertCurrent();

  if (resolution === 'cloud') {
    await createWorkspaceSnapshot(legacy.backup, '采用旧房间云端数据前保存的副本');
    assertCurrent();
    reportWorkspaceConnectionProgress('旧房间数据已保存，正在恢复本机并迁移到统一工作区…');
    setWorkspaceQueueSuppressed(true);
    try {
      await restoreWorkspaceBackup(legacy.backup, { suppressSyncJournal: true });
      if (pendingBeforeResolution) await clearPendingWorkspaceSync(pendingBeforeResolution);
    } finally {
      setWorkspaceQueueSuppressed(false);
    }
    assertCurrent();
    const migration = await migrateLegacyWorkspaceInternal(roomCode, identity, shouldContinue);
    return { roomId: migration.targetRoomId, applied: 0, repairedFields: [] };
  }

  const selected = resolution === 'mixed' && domainResolution
    ? createMergedBackup(local, legacy.backup, domainResolution)
    : local;
  await Promise.all([
    createLocalSnapshot(resolution === 'mixed' ? '按域合并旧房间前的本机工作区' : '选择本机数据并保留旧房间前'),
    createWorkspaceSnapshot(legacy.backup, resolution === 'mixed' ? '按域合并前的旧房间副本' : '被本机统一工作区取代前的旧房间副本'),
  ]);
  assertCurrent();
  if (resolution === 'mixed') {
    if (!domainResolution) throw new Error('按域合并缺少数据来源选择。');
    setWorkspaceQueueSuppressed(true);
    try {
      await restoreWorkspaceBackup(selected, { suppressSyncJournal: true });
    } finally {
      setWorkspaceQueueSuppressed(false);
    }
    assertCurrent();
  }
  const target = await inspectUnifiedWorkspaceTarget(roomCode, identity, historicalIdentity, selected);
  assertCurrent();
  if (target.hasStorage) {
    const currentUnified = rootToBackup(target.root, selected);
    const [selectedHash, unifiedHash] = await Promise.all([
      hashWorkspaceBackup(selected),
      hashWorkspaceBackup(currentUnified),
    ]);
    if (selectedHash !== unifiedHash) {
      recordPendingWorkspaceActivationConflict(roomCode, 'unified');
      throw new UnifiedWorkspaceConflictError(summaryOf(selected), summaryOf(currentUnified));
    }
  } else {
    await overwriteUnifiedRoomFromBackup(target.roomId, selected, shouldContinue);
  }
  assertCurrent();
  if (pendingBeforeResolution) await clearPendingWorkspaceSync(pendingBeforeResolution);
  assertCurrent();
  writeWorkspaceSyncSettings({ architecture: 'unified', roomCode, unifiedRoomId: target.roomId });
  const connected = await connectUnifiedWorkspace(roomCode, target.roomId, shouldContinue);
  assertCurrent();
  const warning = await tryWriteWorkspaceAccountBinding(identity, { roomCode, unifiedRoomId: target.roomId });
  return { ...connected, warning };
}

async function resolveUnifiedWorkspaceConflictInternal(
  roomCode: string,
  identity: string,
  resolution: UnifiedWorkspaceConflictResolution,
  historicalIdentity?: string,
  remoteSource: 'unified' | 'legacy' = 'unified',
  domainResolution?: Partial<Record<WorkspaceStorageField, 'cloud' | 'local'>>,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceConnectionResult> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  if (remoteSource === 'legacy') {
    return await resolveLegacyWorkspaceConflictInternal(
      roomCode,
      identity,
      resolution,
      historicalIdentity,
      domainResolution,
      shouldContinue,
    );
  }
  reportWorkspaceConnectionProgress('正在重新读取双方数据并创建冲突恢复点…');
  const local = normalizeWorkspaceBackupForMigrationComparison(createWorkspaceBackup());
  const target = await inspectUnifiedWorkspaceTarget(roomCode, identity, historicalIdentity, local);
  assertCurrent();
  if (!target.hasStorage) throw new Error('云端工作区为空，不需要执行冲突覆盖。请直接重新连接。');
  assertWorkspaceSchemaSupported(target.root, WORKSPACE_SCHEMA_VERSION);
  const remote = rootToBackup(target.root, local);
  summaryOf(remote);
  const pendingBeforeResolution = await readPendingWorkspaceSync();
  assertCurrent();

  if (resolution === 'cloud') {
    await createWorkspaceSnapshot(remote, '冲突处理时读取的云端工作区副本');
    assertCurrent();
    reportWorkspaceConnectionProgress('已保存云端副本，正在用云端数据恢复本机…');
    setWorkspaceQueueSuppressed(true);
    try {
      // restoreWorkspaceBackup creates a second checkpoint containing the
      // pre-resolution local workspace, so either side remains recoverable.
      await restoreWorkspaceBackup(remote, { suppressSyncJournal: true });
      if (pendingBeforeResolution) await clearPendingWorkspaceSync(pendingBeforeResolution);
    } finally {
      setWorkspaceQueueSuppressed(false);
    }
    assertCurrent();
  } else if (resolution === 'mixed' && domainResolution) {
    // Per-domain resolution: create merged backup and apply to both sides
    await Promise.all([
      createLocalSnapshot('自定义合并前的本机工作区'),
      createWorkspaceSnapshot(remote, '自定义合并前的云端工作区副本'),
    ]);
    assertCurrent();
    reportWorkspaceConnectionProgress('双方恢复点已保存，正在按自定义选择合并数据…');

    const mergedBackup = createMergedBackup(local, remote, domainResolution);

    setWorkspaceQueueSuppressed(true);
    try {
      await restoreWorkspaceBackup(mergedBackup, { suppressSyncJournal: true });
      if (pendingBeforeResolution) await clearPendingWorkspaceSync(pendingBeforeResolution);
    } finally {
      setWorkspaceQueueSuppressed(false);
    }
    assertCurrent();

    reportWorkspaceConnectionProgress('本机已更新，正在上传合并后的数据到云端…');
    await overwriteUnifiedRoomFromBackup(target.roomId, mergedBackup, shouldContinue);
  } else {
    await Promise.all([
      createLocalSnapshot('以本机数据覆盖云端前'),
      createWorkspaceSnapshot(remote, '被本机数据替换前的云端工作区副本'),
    ]);
    assertCurrent();
    reportWorkspaceConnectionProgress('双方恢复点已保存，正在用本机数据更新云端…');
    await overwriteUnifiedRoomFromBackup(target.roomId, local, shouldContinue);
    if (pendingBeforeResolution) await clearPendingWorkspaceSync(pendingBeforeResolution);
  }

  assertCurrent();
  writeWorkspaceSyncSettings({ architecture: 'unified', roomCode, unifiedRoomId: target.roomId });
  const connected = await connectUnifiedWorkspace(roomCode, target.roomId, shouldContinue);
  assertCurrent();
  reportWorkspaceConnectionProgress('正在保存账号工作区绑定…');
  const warning = await tryWriteWorkspaceAccountBinding(identity, { roomCode, unifiedRoomId: target.roomId });
  if (!warning) reportWorkspaceConnectionProgress('冲突方向已确认，五个数据域已重新连接并校验完成。');
  return { ...connected, warning };
}

export function resolveUnifiedWorkspaceConflict(
  roomCode: string,
  identity: string,
  resolution: UnifiedWorkspaceConflictResolution,
  historicalIdentity?: string,
  remoteSource: 'unified' | 'legacy' = 'unified',
  domainResolution?: Partial<Record<WorkspaceStorageField, 'cloud' | 'local'>>,
  shouldContinue: () => boolean = () => true,
): Promise<UnifiedWorkspaceConnectionResult> {
  return runWorkspaceConnectionOperation(() => captureWorkspaceMutationsDuring(
    () => resolveUnifiedWorkspaceConflictInternal(
      roomCode,
      identity,
      resolution,
      historicalIdentity,
      remoteSource,
      domainResolution,
      shouldContinue,
    ),
  ));
}

interface LegacyWorkspaceInspection {
  backup: WorkspaceBackup;
  summary: WorkspaceBackupSummary;
  hash: string;
}

async function inspectLegacyWorkspaceWithBase(
  roomCode: string,
  base: WorkspaceBackup,
): Promise<LegacyWorkspaceInspection> {
  const roomIds = [roomCode, `${EBB_ROOM_PREFIX}${roomCode}`, `${DAILY_ROOM_PREFIX}${roomCode}`, `graph-${roomCode}`, `${LIFE_MAP_ROOM_PREFIX}${roomCode}`];
  const labels = ['旧时间轴房间', '旧 EBB 房间', '旧每日安排房间', '旧知识大盘房间'];
  const [timeline, ebb, daily, graph, lifeMap] = await Promise.all(roomIds.map((roomId, index) => inspectRoom(roomId, labels[index] ?? '旧人生地图房间')));
  const backup = rootToBackup({ ...timeline, ...ebb, ...daily, ...graph, ...lifeMap }, base);
  return { backup, summary: summaryOf(backup), hash: await hashWorkspaceBackup(backup) };
}

export async function inspectLegacyWorkspace(roomCode: string): Promise<LegacyWorkspaceInspection> {
  return await inspectLegacyWorkspaceWithBase(roomCode, createWorkspaceBackup());
}

async function flushWorkspaceQueueInternal(): Promise<WorkspaceQueueFlushResult> {
  const server = activeServerRoom;
  const room = server ?? useTimelineStore.getState().liveblocks?.room;
  const assertSameRoom = () => {
    if (server && (activeServerRoom !== server || server.getStatus() !== 'connected')) {
      throw new Error('工作区连接已切换，已保留本机待同步修改。');
    }
  };
  if (!room || room.getStatus() !== 'connected') return { applied: 0, conflict: false, skipped: true };
  const { root } = await room.getStorage();
  assertSameRoom();
  const assertWritableRoot = (snapshot: Record<string, unknown>) => {
    assertSameRoom();
    assertWorkspaceSchemaSupported(snapshot, WORKSPACE_SCHEMA_VERSION);
    workspaceProtocolMetadata(isJsonRecord(snapshot.metadata) ? snapshot.metadata : {});
  };
  const buildQueueEntityWrites = (
    before: Record<string, unknown>,
    fields: Record<string, unknown>,
    revision: string,
    writtenAt?: string,
  ) => {
    const metadata = isJsonRecord(before.metadata) ? before.metadata : {};
    const writes = buildWorkspaceEntityWrites(before, fields, revision, writtenAt);
    if (metadata.entityStorageVersion === WORKSPACE_ENTITY_STORAGE_VERSION) return writes;
    // The first sidecar for a field must include its unchanged entities too.
    // Once the protocol metadata is written, the sidecar is authoritative.
    return { ...buildWorkspaceEntityInitializationWrites(fields, revision), ...writes };
  };
  assertWritableRoot(root.toJSON() as Record<string, unknown>);
  let timelineRepairBlocked = false;
  const uploadTimelineRepair = async (upload: TimelineBlocksRepairUpload): Promise<void> => {
    const rawBefore = root.toJSON() as Record<string, unknown>;
    assertWritableRoot(rawBefore);
    const currentBefore = materializeWorkspaceEntityRoot(rawBefore);
    const repairFields = upload.fields;
    const currentIsBase = workspaceValuesEqual(currentBefore.tasks, upload.baseFields.tasks)
      && workspaceValuesEqual(currentBefore.groups, upload.baseFields.groups);
    const currentIsRepair = workspaceValuesEqual(currentBefore.tasks, repairFields.tasks)
      && workspaceValuesEqual(currentBefore.groups, repairFields.groups);
    if (!currentIsBase && !currentIsRepair) {
      throw new Error('timeline.blocks 修复上传前云端已变化，已保留修复任务和双方数据。');
    }

    const repairRevision = 'schema8-repair:' + upload.repairId;
    const entityWrites = buildQueueEntityWrites(currentBefore, repairFields, repairRevision);
    const remoteMetadata = isJsonRecord(currentBefore.metadata) ? currentBefore.metadata : {};
    room.batch(() => {
      root.set('tasks', repairFields.tasks as unknown as Json);
      root.set(
        'groups',
        encodeWorkspaceGroupsForStorage(repairFields.groups, repairFields.tasks) as unknown as Json,
      );
      for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
      root.set('metadata', workspaceProtocolMetadata({
        ...remoteMetadata,
        queueRevision: repairRevision,
      }));
    });
    await waitForRoomStorageSynchronized(room);
    const confirmedRaw = root.toJSON() as Record<string, unknown>;
    const confirmed = materializeWorkspaceEntityRoot(confirmedRaw);
    const confirmedMetadata = isJsonRecord(confirmed.metadata) ? confirmed.metadata : {};
    const confirmedHash = await hashWorkspaceValue(
      (confirmed.tasks as Array<{ id: string; blocks: unknown[] }>).map((task) => ({
        id: task.id,
        blocks: task.blocks,
      })),
    );
    const confirmedFieldsHash = await hashWorkspaceValue({
      tasks: confirmed.tasks,
      groups: confirmed.groups,
    });
    if (!workspaceFieldsMatchEntityProjection(confirmedRaw, repairFields)
      || confirmedMetadata.queueRevision !== repairRevision
      || confirmedHash !== upload.resultHash) {
      throw new Error('timeline.blocks 修复云端回读校验失败，已保留修复任务并停止出队。');
    }
    await confirmTimelineBlocksRepair(upload.repairId, confirmedHash, confirmedFieldsHash);
    if (upload.pendingAtRepair) {
      const repairedPendingFields = (['tasks', 'groups'] as WorkspaceStorageField[])
        .filter((field) => Object.prototype.hasOwnProperty.call(upload.pendingAtRepair?.fields, field));
      if (repairedPendingFields.length) {
        // A newer queue revision is intentionally retained and flushed after the repair baseline.
        await acknowledgeWorkspaceSyncFields(upload.pendingAtRepair, repairedPendingFields);
      }
    }
  };
  try {
    const pendingRepairUploads = await listPendingTimelineBlocksRepairUploads();
    for (const upload of pendingRepairUploads) await uploadTimelineRepair(upload);

    const localBeforeRepair = createWorkspaceBackup();
    // The full repair plan hashes every block sequentially. Only build it when
    // the cheap structural screen detects a missing/duplicate block id;
    // otherwise every single flush would pay seconds of hashing for nothing.
    if (timelineBlocksHaveStructuralIssue(localBeforeRepair)) {
      const diagnosticPlan = await createTimelineBlocksRepairPlan(localBeforeRepair);
      if (timelineBlocksNeedRepair(diagnosticPlan)) {
        const rawRemoteBeforeRepair = root.toJSON() as Record<string, unknown>;
        const remoteBeforeRepair = materializeWorkspaceEntityRoot(rawRemoteBeforeRepair);
        const remoteMatchesSource = (
          (!Object.prototype.hasOwnProperty.call(remoteBeforeRepair, 'tasks')
            || workspaceValuesEqual(remoteBeforeRepair.tasks, localBeforeRepair.timeline.tasks))
          && (!Object.prototype.hasOwnProperty.call(remoteBeforeRepair, 'groups')
            || workspaceValuesEqual(remoteBeforeRepair.groups, localBeforeRepair.timeline.groups))
        );
        if (!remoteMatchesSource) {
          throw new Error('timeline.blocks 修复源与云端当前值不同，已暂停该字段并保留双方数据。');
        }
        const prepared = await prepareTimelineBlocksRepair({
          workspaceId: room.id,
          local: localBeforeRepair,
          remoteRoot: rawRemoteBeforeRepair,
        });
        const repaired = await executePreparedTimelineBlocksRepair(localBeforeRepair, prepared);
        await uploadTimelineRepair(await readTimelineBlocksRepairUpload(repaired.plan.repairId));
      }
    }
  } catch (error) {
    timelineRepairBlocked = true;
    console.warn('[workspace-repair] timeline.blocks 修复暂停：', error);
  }
  let recoveredApplied = 0;
  const activeConflicts = (await listWorkspaceConflicts()).filter(isActiveWorkspaceConflict);
  for (const conflict of activeConflicts) {
    const conflictKeys = Object.keys(conflict.pending.fields) as WorkspaceStorageField[];
    if (conflictKeys.some((key) =>
      !Object.prototype.hasOwnProperty.call(conflict.pending.baseFields ?? {}, key)
      && !(conflict.pending.forceFields ?? []).includes(key))) {
      continue;
    }
    const currentRemote = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
    assertWritableRoot(currentRemote);
    const currentMetadata = isJsonRecord(currentRemote.metadata) ? currentRemote.metadata : {};
    const resolved = await mergeWorkspaceFieldChangesDetailed(
      conflict.pending.fields,
      conflict.pending.baseFields ?? {},
      currentRemote,
    );
    for (const key of conflict.pending.forceFields ?? []) {
      if (Object.prototype.hasOwnProperty.call(conflict.pending.fields, key)) {
        resolved.fields[key] = conflict.pending.fields[key];
        resolved.alternates = resolved.alternates.filter((alternate) =>
          alternate.path.split(/[.[]/, 1)[0] !== key);
      }
    }
    const alternateRecords = buildWorkspaceAlternateRecords(
      conflict.pending,
      resolved.alternates,
      typeof currentMetadata.queueRevision === 'string' ? currentMetadata.queueRevision : undefined,
    );
    await persistWorkspaceAlternates(alternateRecords);
    const recoveryIds = alternateRecords.map((record) => record.recoveryId);
    const resolutionRevision = 'schema8-auto-resolution:' + conflict.id;
    const entityWrites = buildQueueEntityWrites(
      currentRemote,
      resolved.fields,
      resolutionRevision,
      conflict.pending.updatedAt,
    );
    const latestRemote = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
    if (hasWorkspaceFieldSnapshotChanged(
      currentRemote,
      latestRemote,
      [...conflictKeys, 'metadata'],
    )) {
      throw new Error('旧冲突裁决期间云端已变化，已保留原冲突记录等待重试。');
    }
    const storageResolvedFields = encodeWorkspaceStorageFields(resolved.fields, currentRemote.tasks);
    room.batch(() => {
      for (const [key, value] of Object.entries(storageResolvedFields)) root.set(key, value as Json);
      for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
      root.set('metadata', workspaceProtocolMetadata({
        ...currentMetadata,
        queueRevision: resolutionRevision,
      }));
    });
    await waitForRoomStorageSynchronized(room);
    const confirmed = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
    const confirmedMetadata = isJsonRecord(confirmed.metadata) ? confirmed.metadata : {};
    const confirmedFields = Object.fromEntries(conflictKeys.map((key) => [key, confirmed[key]]));
    if (!conflictKeys.every((key) => workspaceValuesEqual(confirmed[key], resolved.fields[key]))
      || confirmedMetadata.queueRevision !== resolutionRevision
      || !await verifyWorkspaceAlternatesPersisted(recoveryIds)) {
      throw new Error('旧冲突自动归档未能通过云端回读，已保留原冲突记录。');
    }
    await applyWorkspaceFields(
      resolved.fields as Partial<Record<WorkspaceStorageField, unknown>>,
      'remote-hydration',
    );
    await markWorkspaceConflictResolved(conflict.id, 'current');
    // The resolved copy is recovery data only: drop fields that already match
    // the confirmed cloud values so the copy keeps just recoverable content.
    // This is best-effort cleanup and must never abort the flush after the
    // conflict is already resolved and confirmed in the cloud.
    try {
      await slimResolvedWorkspaceConflict(conflict.id, confirmedFields);
    } catch (error) {
      console.warn('[workspace-sync] 已解决冲突副本瘦身失败（不影响同步）：', error);
    }
    recoveredApplied += conflictKeys.length;
  }
  const unresolvedActiveConflict = (await listWorkspaceConflicts())
    .some(isActiveWorkspaceConflict);

  const pending = await readPendingWorkspaceSync();
  if (!pending) {
    return {
      applied: recoveredApplied,
      conflict: timelineRepairBlocked || unresolvedActiveConflict,
    };
  }
  const rootJson = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
  const pendingKeys = Object.keys(pending.fields) as WorkspaceStorageField[];
  const forcedKeys = new Set(pending.forceFields ?? []);
  const metadata = isJsonRecord(rootJson.metadata) ? rootJson.metadata : {};
  assertWorkspaceSchemaSupported(rootJson, WORKSPACE_SCHEMA_VERSION);
  const remoteDeviceId = typeof metadata.deviceId === 'string' ? metadata.deviceId : '';
  const legacyFields = Object.fromEntries(
    Object.entries(pending.fields).filter(([key]) =>
      !Object.prototype.hasOwnProperty.call(pending.baseFields ?? {}, key),
    ),
  );
  const legacyConflictFields = await findWorkspaceFieldConflicts(
     legacyFields,
     pending.baseHashes ?? {},
     rootJson,
    );
  const fieldsWithoutBaseline = pendingKeys.filter((key) =>
    !forcedKeys.has(key)
      && !Object.prototype.hasOwnProperty.call(pending.baseFields ?? {}, key));
  // A clock-based metadataConflict is unreliable: device clocks can be skewed,
  // and "remoteUpdatedAt > pending.updatedAt" can be false even when the remote
  // legitimately wrote a new field. Instead, conflict if the remote already has
  // a value for a no-baseline field: the user made the same edit independently
  // on two devices and both wrote it without a common ancestor.
  const remoteHasNoBaselineField = fieldsWithoutBaseline.some((key) =>
    Object.prototype.hasOwnProperty.call(rootJson, key),
  );
  const metadataConflict = fieldsWithoutBaseline.length > 0
    && remoteHasNoBaselineField
    && remoteDeviceId
    && remoteDeviceId !== pending.deviceId;
  // Entity/property-level blocking: only the conflicting entity/properties are
  // withheld from this flush; unrelated entities in the same field continue to
  // sync. Legacy paths with no entity id (e.g. a whole-field conflict) still
  // block the whole field.
  const blockedFieldKeys = new Set<WorkspaceStorageField>([
    ...legacyConflictFields
      .filter((path) => {
        const parsed = parseWorkspaceConflictPath(path);
        return !parsed.entityId;
      })
      .map((path) => path.split(/[.[]/, 1)[0] as WorkspaceStorageField),
    ...(metadataConflict ? fieldsWithoutBaseline : []),
  ].filter((key) => !forcedKeys.has(key)));
  const blockedEntities = collectBlockedEntitiesFromConflictPaths(
    legacyConflictFields.filter((path) => !forcedKeys.has(path.split(/[.[]/, 1)[0] as WorkspaceStorageField)),
  );
  if (timelineRepairBlocked) {
    if (pendingKeys.includes('tasks')) blockedFieldKeys.add('tasks');
    if (pendingKeys.includes('groups')) blockedFieldKeys.add('groups');
  }
  const flushKeys = pendingKeys.filter((key) => !blockedFieldKeys.has(key));
  const flushFields = Object.fromEntries(flushKeys.map((key) => [key, pending.fields[key]]));
  const flushBaseFields = Object.fromEntries(flushKeys.flatMap((key) =>
    Object.prototype.hasOwnProperty.call(pending.baseFields ?? {}, key)
      ? [[key, pending.baseFields?.[key]]]
      : []));
  const merged = await mergeWorkspaceFieldChangesDetailed(flushFields, flushBaseFields, rootJson);
  // The merge itself already resolves every disjoint and property-level edit.
  // Only the leaves that truly conflict (reported as alternates) need to be
  // withheld; unrelated entities/properties in the same field still commit.
  const mergeConflictPaths = merged.alternates.map((alternate) => alternate.path);
  const allConflictPaths = [
    ...mergeConflictPaths,
    ...legacyConflictFields.filter((path) => !forcedKeys.has(path.split(/[.[]/, 1)[0] as WorkspaceStorageField)),
  ];
  const allBlockedEntities: Record<string, Set<string>> = { ...blockedEntities };
  for (const [field, ids] of Object.entries(collectBlockedEntitiesFromConflictPaths(allConflictPaths))) {
    const target = (allBlockedEntities[field] ??= new Set());
    for (const id of ids) target.add(id);
  }
  for (const field of Object.keys(allBlockedEntities) as WorkspaceStorageField[]) {
    if (!flushKeys.includes(field)) continue;
    merged.fields[field] = filterConflictingLeaves(
      field,
      merged.fields[field],
      rootJson[field],
      allConflictPaths,
    );
  }
  for (const key of forcedKeys) {
    if (flushKeys.includes(key)) merged.fields[key] = pending.fields[key];
  }
  const blockedEntitiesEmpty = Object.values(allBlockedEntities).every((set) => set.size === 0);
  // Record-keyed fields (e.g. `schedules` by date) and list-order conflicts
  // carry no entity id, so the blocked sets alone would under-report them.
  const hasConflictPaths = allConflictPaths.length > 0;
  merged.alternates = merged.alternates.filter((alternate) =>
    !forcedKeys.has(alternate.path.split(/[.[]/, 1)[0] as WorkspaceStorageField));
  if (flushKeys.length === 0) {
    // Every pending field was withheld this round. A transient timeline repair
    // pause (or other non-baseline gate) is not a broken queue: keep the
    // pending revision intact and report conflict so the next flush retries.
    // Only fields that genuinely lack a restorable baseline raise the
    // actionable missing-base error.
    const blockedWithoutRepair = new Set<WorkspaceStorageField>([
      ...legacyConflictFields
        .filter((path) => !parseWorkspaceConflictPath(path).entityId)
        .map((path) => path.split(/[.[]/, 1)[0] as WorkspaceStorageField),
      ...(metadataConflict ? fieldsWithoutBaseline : []),
    ].filter((key) => !forcedKeys.has(key)));
    if (pendingKeys.every((key) => !blockedWithoutRepair.has(key))) {
      return { applied: recoveredApplied, conflict: true };
    }
    throw new Error('同步暂停：旧队列缺少可恢复的完整 base，已保留原队列且未覆盖云端。');
  }

  // Record the entity/property-level conflicts that could not be auto-merged
  // (the conflicting leaves were queued as alternates) so the sync dialog can
  // show exactly which entity/property needs a user decision.
  if (mergeConflictPaths.length > 0) {
    try {
      await preserveWorkspaceConflict(
        pending,
        typeof metadata.updatedAt === 'string' ? metadata.updatedAt : new Date().toISOString(),
        Object.fromEntries(
          [...new Set(allConflictPaths.map((path) => path.split(/[.[]/, 1)[0] as WorkspaceStorageField))]
            .map((field) => [field, rootJson[field]]),
        ),
        [...new Set(allConflictPaths.map((path) => path.split(/[.[]/, 1)[0] as WorkspaceStorageField))],
        allConflictPaths,
      );
    } catch (error) {
      console.warn('[workspace-sync] 记录实体/属性级冲突副本失败（不影响同步）：', error);
    }
  }

  const queueRevision = getPendingWorkspaceSyncToken(pending);
  const alternateRecords = buildWorkspaceAlternateRecords(
    pending,
    merged.alternates,
    typeof metadata.queueRevision === 'string' ? metadata.queueRevision : undefined,
  );
  await persistWorkspaceAlternates(alternateRecords);
  const recoveryIds = alternateRecords.map((record) => record.recoveryId);
  const entityWrites = buildQueueEntityWrites(
    rootJson,
    merged.fields,
    queueRevision,
    pending.updatedAt,
  );
  // Tombstones older than the retention window are no longer needed: an
  // offline device converges through the three-way merge instead of relying on
  // them. Collects at most a bounded batch per flush so the batch stays small.
  const tombstoneCutoff = new Date(Date.now() - WORKSPACE_ENTITY_TOMBSTONE_RETENTION_MS).toISOString();
  const staleTombstoneKeys = collectStaleWorkspaceEntityTombstones(rootJson, tombstoneCutoff);
  // Finish every asynchronous preparation before the final queue/root checks.
  // Keep journaling enabled while awaiting so newer user edits remain durable.
  const latest = await readPendingWorkspaceSync();
  if (!latest) return { applied: 0, conflict: false };
  const rawRootSnapshot = root.toJSON() as Record<string, unknown>;
  assertSameRoom();
  if (getPendingWorkspaceSyncToken(latest) !== queueRevision
    || hasWorkspaceFieldSnapshotChanged(rootJson,
      materializeWorkspaceEntityRoot(rawRootSnapshot), [...pendingKeys, 'metadata'])) {
    deferWorkspaceQueueFlush();
    return { applied: 0, conflict: false };
  }
  const storageFields = encodeWorkspaceStorageFields(merged.fields, rootJson.tasks);
  // Fail fast with an actionable message instead of writing a batch the room
  // cannot accept (which would hang on confirmation).
    if (!server) assertWorkspaceBatchFitsCapacity(rawRootSnapshot, storageFields, entityWrites, staleTombstoneKeys);
  // No await between checking the root and entering the synchronous batch.
  setWorkspaceQueueSuppressed(true);
  const confirmed: { snapshot: Record<string, unknown> | null } = { snapshot: null };
  try {
    // The local queue is the last durable copy of offline edits. Keep it until
    // Liveblocks confirms that the batch reached the cloud; a disconnect or
    // timeout must leave the queue intact so the next reconnect can retry.
    let queueAdvancedDuringConfirmation = false;
    await commitWorkspaceQueueRevisionSafely({
      apply: () => room.batch(() => {
        for (const [key, value] of Object.entries(storageFields)) root.set(key, value as Json);
        for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
        for (const key of staleTombstoneKeys) {
          if (!Object.prototype.hasOwnProperty.call(entityWrites, key)) root.delete(key);
        }
        root.set('metadata', workspaceProtocolMetadata({
          ...metadata,
          updatedAt: pending.updatedAt,
          deviceId: pending.deviceId,
          queueRevision,
          ...(staleTombstoneKeys.length > 0 ? { entityTombstoneGcAt: new Date().toISOString() } : {}),
        }));
      }),
      confirm: async () => {
        await waitForRoomStorageSynchronized(room);
        assertSameRoom();
        const confirmedRaw = root.toJSON() as Record<string, unknown>;
        confirmed.snapshot = confirmedRaw;
        const confirmedMaterialized = materializeWorkspaceEntityRoot(confirmedRaw);
        const confirmedMetadata = confirmedMaterialized.metadata && typeof confirmedMaterialized.metadata === 'object'
          ? confirmedMaterialized.metadata as Record<string, unknown>
          : {};
        // Both the raw root value and the materialized entity projection must
        // equal the submitted fields; that already proves the confirmed values
        // match, so a second full-payload hash compare is redundant.
        const fieldsConfirmed = workspaceFieldsMatchEntityProjection(confirmedRaw, merged.fields);
        const alternatesConfirmed = await verifyWorkspaceAlternatesPersisted(recoveryIds);
        if (!fieldsConfirmed
          || confirmedMetadata.queueRevision !== queueRevision
          || !alternatesConfirmed) {
          throw new Error('云端在本次提交期间发生变化，已保留本机队列并停止清除，请重试同步。');
        }
      },
      // Keep tracking suppressed until the exact queue revision applied above
      // is durably removed. Releasing suppression first lets the Liveblocks
      // echo recreate an identical pending record while IndexedDB is clearing.
      clear: async () => {
        assertSameRoom();
        // A user edit can land after the last pre-batch read. That newer
        // revision must remain queued, but it is not a failed confirmation of
        // the revision we just wrote. Continue draining it below.
        const acknowledgement = await acknowledgeOrRebaseWorkspaceSyncFields(
          pending,
          flushKeys,
          merged.fields as Partial<Record<WorkspaceStorageField, unknown>>,
        );
        queueAdvancedDuringConfirmation = acknowledgement !== 'acknowledged';
        recordWorkspaceCloudConfirmed(pending.updatedAt);
        resetWorkspaceQueueRetry();
      },
    });
    if (queueAdvancedDuringConfirmation) {
      // A later local revision remains durable. Do not immediately recurse:
      // the scheduler sends it after its trailing/max-wait deadline.
      deferWorkspaceQueueFlush();
      return { applied: recoveredApplied + Object.keys(merged.fields).length, conflict: false };
    }
    await applyWorkspaceFields(merged.fields as Partial<Record<WorkspaceStorageField, unknown>>, 'remote-hydration');
    // A newer local revision may have landed after the last pre-batch check.
    // Never report a successful flush while a journal entry is still pending:
    // keep suppression active and immediately drain the newest revision. This
    // also absorbs a same-value storage echo without deleting a genuinely
    // newer edit blindly.
    let remaining = await readPendingWorkspaceSync();
    if (remaining && await acknowledgeAppliedWorkspaceSync(pending.fields)) {
      remaining = await readPendingWorkspaceSync();
    }
    if (remaining && blockedFieldKeys.size === 0 && blockedEntitiesEmpty) {
      deferWorkspaceQueueFlush();
    }
  } finally {
    window.setTimeout(() => setWorkspaceQueueSuppressed(false), 0);
  }
  if (!server) scheduleWorkspaceStorageUsageCheck(confirmed.snapshot);
  window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
  return {
    applied: recoveredApplied + Object.keys(merged.fields).length,
    conflict: timelineRepairBlocked || blockedFieldKeys.size > 0 || !blockedEntitiesEmpty || hasConflictPaths || unresolvedActiveConflict,
  };
}

async function migrateLegacyWorkspaceInternal(
  roomCode: string,
  identity: string,
  shouldContinue: () => boolean = () => true,
): Promise<WorkspaceMigrationReport> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前标签页已失去同步领导权，已取消旧连接。');
  };
  assertCurrent();
  const startedAt = new Date().toISOString();
  const local = createWorkspaceBackup();
  const initialSource = await inspectLegacyWorkspaceWithBase(roomCode, local);
  assertCurrent();
  // Legacy Liveblocks rooms can still contain stale group child projections or
  // fields that are repaired by rootToBackup. Compare both sides in the same
  // canonical form; otherwise a repairable old shape is mistaken for different
  // user data and blocks migration even though every connected store is current.
  const canonicalLocal = normalizeWorkspaceBackupForMigrationComparison(local);
  const localHash = await hashWorkspaceBackup(canonicalLocal);
  assertCurrent();
  if (localHash !== initialSource.hash) {
    throw new Error('本机规范化后的数据与旧房间仍不一致。请保持联网，等待五个模块全部连接后重新检查。');
  }
  await createLocalSnapshot('统一工作区迁移前');
  assertCurrent();

  // Re-read the legacy rooms after the safety snapshot. Edits made locally
  // during discovery are captured in the durable queue and three-way merged
  // over this latest cloud state; they are never flushed into whichever legacy
  // room happens to be attached to the timeline store.
  const latestLegacy = await inspectLegacyWorkspaceWithBase(roomCode, initialSource.backup);
  assertCurrent();
  // This is the migration cut-over point. Stop accepting further legacy-room
  // hydration before deriving and seeding the unified source. Local actions are
  // still accepted and journaled by captureWorkspaceMutationsDuring.
  disconnectWorkspace();
  try {
    const pending = await readPendingWorkspaceSync();
    assertCurrent();
    let sourceBackup = latestLegacy.backup;
    if (pending) {
      const migrationMerge = mergePendingWorkspaceMigrationFields(
        workspaceRootFromBackup(latestLegacy.backup),
        pending,
      );
      if (migrationMerge.conflicts.length > 0) {
        throw new Error(`迁移期间本机和旧云端修改了同一数据，已保留待传队列并停止迁移：${migrationMerge.conflicts.slice(0, 5).join('、')}`);
      }
      sourceBackup = rootToBackup(migrationMerge.root, latestLegacy.backup);
    }
    const sourceHash = await hashWorkspaceBackup(sourceBackup);
    assertCurrent();
    const sourceSummary = summaryOf(sourceBackup);
    const targetRoomId = buildUnifiedRoomId(roomCode, identity);
    const existingRoot = await inspectRoom(targetRoomId, '统一工作区目标房间');
    assertCurrent();
    assertWorkspaceSchemaSupported(existingRoot, WORKSPACE_SCHEMA_VERSION);
    const hasExistingData = EXPECTED_KEYS.some((key) => existingRoot[key] !== undefined);

    if (hasExistingData) {
      const existingBackup = rootToBackup(existingRoot, sourceBackup);
      const existingHash = await hashWorkspaceBackup(existingBackup);
      if (existingHash !== sourceHash) {
        recordPendingWorkspaceActivationConflict(roomCode, 'unified');
        throw new UnifiedWorkspaceConflictError(sourceSummary, summaryOf(existingBackup), 'unified');
      }
    }

    // Seed and verify the target before attaching any store to it. If this
    // fails, settings and the pending queue stay intact.
    const { room: targetRoom, leave } = await openUnifiedWorkspaceStorage(targetRoomId);
    try {
      const { root } = await withTimeout(
        targetRoom.getStorage(),
        15_000,
        '连接统一工作区目标房间超时，请检查网络后重试。',
      );
      assertCurrent();
      const currentRoot = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
      assertWorkspaceSchemaSupported(currentRoot, WORKSPACE_SCHEMA_VERSION);
      const targetAlreadyHasData = EXPECTED_KEYS.some((key) => currentRoot[key] !== undefined);
      if (targetAlreadyHasData) {
        const currentBackup = rootToBackup(currentRoot, sourceBackup);
        if (await hashWorkspaceBackup(currentBackup) !== sourceHash) {
          recordPendingWorkspaceActivationConflict(roomCode, 'unified');
          throw new UnifiedWorkspaceConflictError(sourceSummary, summaryOf(currentBackup), 'unified');
        }
      }
      const sourceFields = workspaceRootFromBackup(sourceBackup);
      const fieldsToSeed = targetAlreadyHasData
        ? Object.fromEntries(EXPECTED_KEYS.map((key) => [key, currentRoot[key]]))
        : sourceFields;
      const metadata = isJsonRecord(currentRoot.metadata) ? currentRoot.metadata : {};
      const entityWrites = metadata.entityStorageVersion === WORKSPACE_ENTITY_STORAGE_VERSION
        ? {}
        : buildWorkspaceEntityInitializationWrites(fieldsToSeed, crypto.randomUUID());
      assertCurrent();
      const storageSourceFields = encodeWorkspaceStorageFields(sourceFields);
      const nextMetadata = workspaceProtocolMetadata({
        ...metadata,
        sourceRoomCode: roomCode,
        migratedAt: new Date().toISOString(),
        migrationHash: sourceHash,
      });
      targetRoom.batch(() => {
        if (!targetAlreadyHasData) {
          for (const [key, value] of Object.entries(storageSourceFields)) root.set(key, value as Json);
        }
        for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
        root.set('metadata', nextMetadata);
      });
      await waitForRoomStorageSynchronized(targetRoom);
      assertCurrent();
      const seededBackup = rootToBackup(
        materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>),
        sourceBackup,
      );
      if (await hashWorkspaceBackup(seededBackup) !== sourceHash) {
        throw new Error('目标房间写入后哈希不一致，已停止切换并保留旧房间和待传队列。');
      }
      assertCurrent();
    } finally {
      leave();
    }

    // The account binding is the durable pointer to the verified target. Write
    // it before attaching the stores, so a failure can reconnect the old
    // architecture with the exact pending queue still retryable.
    assertCurrent();
    await writeWorkspaceAccountBinding(identity, { roomCode, unifiedRoomId: targetRoomId });
    assertCurrent();
    const connection = await connectUnifiedWorkspace(roomCode, targetRoomId, shouldContinue);
    assertCurrent();
    const target = connection.roomId;
    const timelineRoom = activeServerRoom ?? useTimelineStore.getState().liveblocks?.room;
    if (!timelineRoom) throw new Error('统一工作区连接未建立。');
    const { root } = await timelineRoom.getStorage();
    await waitForRoomStorageSynchronized(timelineRoom);
    assertCurrent();
    const verifiedRoot = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
    const finalLocal = normalizeWorkspaceBackupForMigrationComparison(createWorkspaceBackup());
    const verifiedBackup = rootToBackup(verifiedRoot, finalLocal);
    const targetHash = await hashWorkspaceBackup(verifiedBackup);
    const finalLocalHash = await hashWorkspaceBackup(finalLocal);
    assertCurrent();
    const finalSourceSummary = summaryOf(finalLocal);
    const targetSummary = summaryOf(verifiedBackup);
    if (targetHash !== finalLocalHash) throw new Error('迁移后本机与统一工作区哈希不一致，已停止切换并保留恢复点。');

    const completedAt = new Date().toISOString();
    assertCurrent();
    writeWorkspaceSyncSettings({
      architecture: 'unified', roomCode, unifiedRoomId: target,
      migratedAt: completedAt, migrationHash: targetHash,
    });
    return {
      version: 1, sourceRoomCode: roomCode, targetRoomId: target,
      startedAt, completedAt, sourceHash: finalLocalHash, targetHash,
      sourceSummary: finalSourceSummary, targetSummary,
      verified: true, legacyRoomsPreserved: true,
    };
  } catch (error) {
    if (shouldContinue()) connectLegacyWorkspace(roomCode);
    throw error;
  }
}

export function migrateLegacyWorkspace(
  roomCode: string,
  identity: string,
  shouldContinue: () => boolean = () => true,
): Promise<WorkspaceMigrationReport> {
  return runWorkspaceConnectionOperation(() => captureWorkspaceMutationsDuring(
    () => migrateLegacyWorkspaceInternal(roomCode, identity, shouldContinue),
  ), 'migrating', '正在创建迁移恢复点并读取旧工作区…');
}

export function downloadMigrationReport(report: WorkspaceMigrationReport): void {
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `smart-line-migration-${report.completedAt.slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function resetToLegacyArchitecture(roomCode: string): void {
  writeWorkspaceSyncSettings({ architecture: 'legacy', roomCode });
  connectLegacyWorkspace(roomCode);
}
