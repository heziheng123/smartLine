import type { Json } from '@liveblocks/client';
import { useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import { useGraphStore } from '@/graph/store';
import { useLifeMapStore } from '@/lifeMap/store';
import { liveblocksAuthMode } from '@/store/client';
import {
  createWorkspaceBackup,
  createWorkspaceBackupWithMindMap,
  WORKSPACE_SCHEMA_VERSION,
} from './workspaceBackup';
import {
  assertWorkspaceSchemaSupported,
  findWorkspaceFieldsSafeToBackfill,
  hasWorkspaceFieldSnapshotChanged,
  workspaceValuesEqual,
} from './workspaceSyncCore';
import {
  EXPECTED_KEYS,
  isJsonRecord,
  rootToBackup,
  workspaceProtocolMetadata,
  workspaceRootFromBackup,
} from './workspaceSyncFormat';
import { compareWorkspaceFields } from './workspaceHashCore';
import { applyWorkspaceFields } from './workspaceOfflineQueue';
import {
  materializeWorkspaceEntityRoot,
  buildWorkspaceEntityWrites,
  encodeWorkspaceStorageFields,
  workspaceRawFieldForComparison,
} from './workspaceEntityStorage';
import { isActiveWorkspaceConflict, readPendingWorkspaceSync, listWorkspaceConflicts, type WorkspaceStorageField } from './workspaceSyncQueueCore';
import { saveWorkspaceDailyHistoryOnce } from './workspaceHistory';
import {
  beginWorkspaceSyncActivity,
  setWorkspaceSyncRuntimeOutcome,
  type WorkspaceSyncActivity,
} from './workspaceSyncRuntime';
import { getWorkspaceSyncDirtyCounter, markWorkspaceSyncDirty } from './workspaceSyncDirty';
import { getWorkspaceSnapshotOwner } from './workspaceSnapshotSettings';

export interface WorkspaceConvergenceBridge {
  /** The periodic verification currently running, if any. */
  flushQueue: () => Promise<{ applied: number; conflict: boolean }>;
  /** Reports a queue failure through the orchestrator's error path. */
  reportFailure: (error: unknown) => void;
  /** Event name for verification completion (e.g. WORKSPACE_VERIFIED_EVENT). */
  verifiedEvent: string;
}

export const WORKSPACE_VERIFICATION_INTERVAL_MS = 60_000;

const bridge: WorkspaceConvergenceBridge = {
  flushQueue: () => Promise.resolve({ applied: 0, conflict: false }),
  reportFailure: () => undefined,
  verifiedEvent: 'smartline:workspace-verified',
};

export function configureWorkspaceConvergence(next: WorkspaceConvergenceBridge): void {
  Object.assign(bridge, next);
}

let workspaceVerificationTimer: number | null = null;
let workspaceVerificationInFlight: Promise<'connected' | 'pending' | 'conflict' | 'deferred'> | null = null;
let workspaceVerificationRoomId: string | null = null;
let workspaceVerificationGeneration = 0;
let workspaceVerificationActivity: WorkspaceSyncActivity | null = null;
/**
 * Dirty counter value of the last clean verification pass. When the counter is
 * unchanged (no local queue write and no storage change since then) the next
 * tick skips the full comparison entirely.
 */
let lastCleanDirtyCounter: number | null = null;
let storageSubscriptionCleanup: (() => void) | null = null;

/**
 * Subscribes to the room root so any local or remote storage change marks the
 * verification dirty. Returns true only while the subscription is active;
 * without it the monitor never skips a pass.
 */
function ensureStorageSubscription(roomId: string): boolean {
  if (storageSubscriptionCleanup) return true;
  const room = useTimelineStore.getState().liveblocks?.room;
  if (!room || room.id !== roomId) return false;
  let root: unknown = null;
  try {
    root = room.getStorageOrNull?.() ?? null;
  } catch {
    root = null;
  }
  if (!root) return false;
  try {
    const subscribe = room.subscribe as unknown as (
      node: unknown,
      callback: () => void,
    ) => () => void;
    const unsubscribe = subscribe.call(room, root, () => markWorkspaceSyncDirty());
    storageSubscriptionCleanup = () => {
      try { unsubscribe(); } catch { /* room already gone */ }
    };
    return true;
  } catch {
    return false;
  }
}

export function stopWorkspaceVerificationMonitor(): void {
  if (workspaceVerificationTimer) window.clearTimeout(workspaceVerificationTimer);
  workspaceVerificationTimer = null;
  workspaceVerificationRoomId = null;
  workspaceVerificationGeneration += 1;
  workspaceVerificationActivity?.cancel();
  workspaceVerificationActivity = null;
  lastCleanDirtyCounter = null;
  storageSubscriptionCleanup?.();
  storageSubscriptionCleanup = null;
}

/** Pause background verification without disconnecting the workspace or dropping its queue. */
export function pauseWorkspaceVerification(): void {
  stopWorkspaceVerificationMonitor();
}

export function startWorkspaceVerificationMonitor(roomId: string): void {
  stopWorkspaceVerificationMonitor();
  workspaceVerificationRoomId = roomId;
  const generation = ++workspaceVerificationGeneration;
  const isCurrent = () => (
    workspaceVerificationGeneration === generation
    && workspaceVerificationRoomId === roomId
    && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
  );

  const schedule = () => {
    if (!isCurrent()) return;
    workspaceVerificationTimer = window.setTimeout(() => {
      workspaceVerificationTimer = null;
      if (!isCurrent() || !isUnifiedStorageReady(roomId)) {
        schedule();
        return;
      }
      if (workspaceVerificationInFlight) {
        schedule();
        return;
      }
      const subscribed = ensureStorageSubscription(roomId);
      if (subscribed && lastCleanDirtyCounter !== null
        && lastCleanDirtyCounter === getWorkspaceSyncDirtyCounter()) {
        // No local queue write and no storage change since the last clean
        // pass: skip the full four-snapshot comparison entirely.
        schedule();
        return;
      }

      const startedDirtyCounter = getWorkspaceSyncDirtyCounter();
      const runtimeActivity = beginWorkspaceSyncActivity('verifying', '正在进行周期性云端一致性校验…');
      workspaceVerificationActivity = runtimeActivity;
      const operation = (async (): Promise<'connected' | 'pending' | 'conflict' | 'deferred'> => {
        if (!isCurrent()) return 'deferred';
        const pending = await readPendingWorkspaceSync();
        if (!isCurrent()) return 'deferred';
        if (pending) {
          const flushed = await bridge.flushQueue();
          if (!isCurrent()) return 'deferred';
          if (flushed.conflict) return 'conflict';
          if (await readPendingWorkspaceSync()) return 'pending';
        }
        const repairedFields = await ensureUnifiedWorkspaceConvergence(roomId, isCurrent);
        if (!isCurrent()) return 'deferred';
        if (repairedFields.length > 0) recordWorkspaceVerification(roomId, repairedFields);
        const conflicts = await listWorkspaceConflicts();
        if (!isCurrent()) return 'deferred';
        return conflicts.some(isActiveWorkspaceConflict) ? 'conflict' : 'connected';
      })();
      workspaceVerificationInFlight = operation;
      void operation.then(
        (outcome) => {
          if (!isCurrent() || outcome === 'deferred') {
            runtimeActivity.cancel();
            return;
          }
          // Only remember a clean pass when nothing changed while it ran;
          // otherwise the next tick re-verifies the newer state.
          if (getWorkspaceSyncDirtyCounter() === startedDirtyCounter) {
            lastCleanDirtyCounter = startedDirtyCounter;
          }
          runtimeActivity.finish(
            outcome === 'conflict' ? 'conflict' : outcome === 'pending' ? 'idle' : 'connected',
            outcome === 'conflict'
              ? '云端校验完成，但修复或自动归档门禁尚未通过。'
              : outcome === 'pending'
                ? '本机仍有修改等待补传。'
                : '周期性云端一致性校验已完成。',
          );
        },
        (error) => {
          // A page being backgrounded, a follower handoff, or a reconnect can
          // invalidate this run after it has started. That is not a data error
          // and must not overwrite a newer successful connection in the UI.
          if (!isCurrent() || !isUnifiedStorageReady(roomId)) {
            runtimeActivity.cancel();
            return;
          }
          runtimeActivity.fail(error);
          bridge.reportFailure(error);
        },
      ).finally(() => {
        if (workspaceVerificationInFlight === operation) workspaceVerificationInFlight = null;
        if (workspaceVerificationActivity === runtimeActivity) workspaceVerificationActivity = null;
        schedule();
      });
    }, WORKSPACE_VERIFICATION_INTERVAL_MS);
  };

  schedule();
}

export function recordWorkspaceVerification(roomId: string, repairedFields: string[]): void {
  const verifiedAt = new Date().toISOString();
  try {
    const current = JSON.parse(localStorage.getItem('smart-line-sync-last-connected') ?? '{}') as Record<string, string>;
    localStorage.setItem('smart-line-sync-last-connected', JSON.stringify({
      ...current,
      workspace: verifiedAt,
      workspaceRoomId: roomId,
    }));
  } catch {
    // Verification remains valid when optional localStorage is unavailable.
  }
  window.dispatchEvent(new CustomEvent(bridge.verifiedEvent, {
    detail: { roomId, verifiedAt, repairedFields },
  }));
  setWorkspaceSyncRuntimeOutcome('connected', repairedFields.length > 0
    ? `云端校验完成，并修复 ${repairedFields.length} 个数据字段。`
    : '云端五个数据域校验一致。');
  if (liveblocksAuthMode === 'authenticated') {
    // Optional R2 history must never hold up or downgrade real-time sync.
    const owner = getWorkspaceSnapshotOwner();
    if (owner) void createWorkspaceBackupWithMindMap({ includeWhiteboards: false })
      .then((backup) => saveWorkspaceDailyHistoryOnce(backup, owner)).catch(() => undefined);
  }
}

let compareWorker: Worker | null = null;
let compareWorkerUnavailable = false;
let compareWorkerNextId = 0;
let compareWorkerTimeouts = 0;
const COMPARE_JOB_TIMEOUT_MS = 15_000;
const compareWorkerJobs = new Map<number, { resolve: (result?: string[][]) => void; timer: number }>();

function settleCompareJob(id: number, result?: string[][]): void {
  const job = compareWorkerJobs.get(id);
  if (!job) return;
  compareWorkerJobs.delete(id);
  window.clearTimeout(job.timer);
  job.resolve(result);
}

function disposeCompareWorker(): void {
  const worker = compareWorker;
  compareWorker = null;
  try { worker?.terminate(); } catch { /* already gone */ }
  for (const id of [...compareWorkerJobs.keys()]) settleCompareJob(id, undefined);
}

function getCompareWorker(): Worker | null {
  if (compareWorkerUnavailable) return null;
  if (compareWorker) return compareWorker;
  try {
    const worker = new Worker(new URL('./workspaceCompare.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<{ id: number; result?: string[][] }>) => {
      compareWorkerTimeouts = 0;
      settleCompareJob(event.data.id, event.data.result);
    };
    worker.onerror = () => disposeCompareWorker();
    compareWorker = worker;
  } catch {
    compareWorker = null;
    compareWorkerUnavailable = true;
  }
  return compareWorker;
}

/**
 * Compares workspace fields off the main thread. One persistent worker is
 * reused across periodic verifications instead of spawning a new worker on
 * every compare; a slow job falls back on the main thread without tearing the
 * worker down (two consecutive timeouts mean the worker is stuck and it is
 * recreated).
 */
function compareWorkspaceFieldsAsync(
  lefts: Record<string, unknown>[],
  right: Record<string, unknown>,
  fields: readonly string[],
): Promise<string[][]> {
  const fallback = () => compareWorkspaceFields(lefts, right, fields);
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return Promise.resolve(fallback());
  const worker = getCompareWorker();
  if (!worker) return Promise.resolve(fallback());
  return new Promise((resolve) => {
    const id = ++compareWorkerNextId;
    const timer = window.setTimeout(() => {
      compareWorkerTimeouts += 1;
      if (compareWorkerTimeouts >= 2) {
        compareWorkerTimeouts = 0;
        disposeCompareWorker();
        return;
      }
      settleCompareJob(id, undefined);
    }, COMPARE_JOB_TIMEOUT_MS);
    compareWorkerJobs.set(id, {
      timer,
      resolve: (result) => resolve(result ?? fallback()),
    });
    try {
      worker.postMessage({ id, lefts, right, fields: [...fields] });
    } catch {
      settleCompareJob(id, undefined);
    }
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

export async function ensureUnifiedWorkspaceConvergence(
  targetRoomId: string,
  shouldContinue: () => boolean = () => true,
): Promise<string[]> {
  const assertCurrent = () => {
    if (!shouldContinue()) throw new Error('当前云端校验已被新的连接恢复任务取代。');
    const currentRoom = useTimelineStore.getState().liveblocks?.room;
    if (!currentRoom || currentRoom.id !== targetRoomId) {
      throw new Error('统一工作区连接已切换，无法完成数据一致性校验。');
    }
    if (currentRoom.getStatus() !== 'connected') {
      throw new Error('统一工作区连接正在恢复，已暂停本次一致性校验。');
    }
    return currentRoom;
  };
  const room = assertCurrent();
  const { root } = await room.getStorage();
  const repaired = new Set<string>();

  for (let attempt = 0; attempt < 4; attempt += 1) {
    assertCurrent();
    await waitForRoomStorageSynchronized(room);
    assertCurrent();
    const rawRemote = root.toJSON() as Record<string, unknown>;
    const remote = materializeWorkspaceEntityRoot(rawRemote);
    assertWorkspaceSchemaSupported(remote, WORKSPACE_SCHEMA_VERSION);
    const localBackup = createWorkspaceBackup();
    const local = workspaceRootFromBackup(localBackup) as Record<string, unknown>;
    const canonicalRemote = workspaceRootFromBackup(rootToBackup(remote, localBackup)) as Record<string, unknown>;
    // The raw root stores `groups[].children` as `{ id }` references while the
    // materialized value holds full task copies. Compare in the logical view so
    // the intentional storage projection is not mistaken for stale data.
    const rawComparable = {
      ...rawRemote,
      groups: workspaceRawFieldForComparison(rawRemote, 'groups', remote.tasks),
    };
    const [localMismatches, projectionMismatches, canonicalMismatches] = await compareWorkspaceFieldsAsync(
      [local, rawComparable, canonicalRemote], remote, EXPECTED_KEYS,
    );
    assertCurrent();
    const mismatches = [...new Set([
      ...localMismatches,
      ...projectionMismatches,
      // Even when Liveblocks hydrated the exact raw value into Zustand, legacy
      // data can still require normalization. Compare the cloud snapshot with
      // its canonical representation so those repairs are not skipped merely
      // because local and remote are identically stale.
      ...canonicalMismatches,
    ])];
    if (mismatches.length === 0) return [...repaired];

    const pending = await readPendingWorkspaceSync();
    assertCurrent();
    if (pending) {
      throw new Error('本机仍有修改等待同步，已停止云端一致性修复以避免覆盖。');
    }

    const latestRawBeforeRepair = root.toJSON() as Record<string, unknown>;
    const latestRemoteBeforeRepair = materializeWorkspaceEntityRoot(latestRawBeforeRepair);
    if (hasWorkspaceFieldSnapshotChanged(remote, latestRemoteBeforeRepair, mismatches)
      || hasWorkspaceFieldSnapshotChanged(rawRemote, latestRawBeforeRepair, projectionMismatches)) {
      // Another device updated one of the mismatched fields while this device
      // was checking its durable queue. Restart from the newer cloud snapshot.
      continue;
    }

    const remoteFields: Partial<Record<WorkspaceStorageField, unknown>> = {};
    for (const key of mismatches) {
      repaired.add(key);
      if (Object.prototype.hasOwnProperty.call(remote, key)) {
        remoteFields[key as WorkspaceStorageField] = remote[key];
      }
    }

    // A populated cloud field is authoritative once the durable local queue is
    // empty. Rehydrate stale Zustand slices from that exact cloud snapshot.
    await applyWorkspaceFields(remoteFields, 'convergence');
    assertCurrent();

    // Normalizers can repair legacy values (for example group task copies)
    // while an old room can lack newly introduced fields. Write the canonical
    // values back only if that individual cloud field is still unchanged from
    // the snapshot. A simultaneous remote edit is never overwritten.
    if (!await readPendingWorkspaceSync()) {
      assertCurrent();
      const latestRaw = root.toJSON() as Record<string, unknown>;
      const latestRemote = materializeWorkspaceEntityRoot(latestRaw);
      const latestLocal = workspaceRootFromBackup(createWorkspaceBackup()) as Record<string, unknown>;
      const fieldsToBackfill = [...new Set([
        ...findWorkspaceFieldsSafeToBackfill(remote, latestRemote, latestLocal, mismatches),
        ...projectionMismatches.filter((key) => (
          workspaceValuesEqual(rawRemote[key], latestRaw[key])
          && !workspaceValuesEqual(
            workspaceRawFieldForComparison(latestRaw, key, latestRemote.tasks),
            latestRemote[key],
          )
        )),
      ])];
      if (fieldsToBackfill.length === 0) continue;
      const backfillFields = Object.fromEntries(fieldsToBackfill.map((key) => [key, latestLocal[key]]));
      const storageBackfillFields = encodeWorkspaceStorageFields(backfillFields, latestRemote.tasks);
      const entityWrites = buildWorkspaceEntityWrites(latestRemote, backfillFields, crypto.randomUUID());
      const metadata = isJsonRecord(latestRemote.metadata) ? latestRemote.metadata : {};
      const nextMetadata = workspaceProtocolMetadata(metadata);
      assertCurrent();
      room.batch(() => {
        for (const [key, value] of Object.entries(storageBackfillFields)) root.set(key, value as Json);
        for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
        root.set('metadata', nextMetadata);
      });
    }
  }

  const finalRemote = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
  const finalLocal = workspaceRootFromBackup(createWorkspaceBackup()) as Record<string, unknown>;
  const [remaining] = await compareWorkspaceFieldsAsync([finalLocal], finalRemote, EXPECTED_KEYS);
  throw new Error(`云端已连接，但 ${remaining.join('、') || '部分数据'} 未能在本机收敛，请重新连接后重试。`);
}

export function waitForRoomStorageSynchronized(
  room: { getStatus: () => string; getStorageStatus?: () => string; waitForStorageCommit?: () => Promise<void> },
  timeoutMs = 20_000,
): Promise<void> {
  if (room.waitForStorageCommit) return room.waitForStorageCommit();
  if (typeof room.getStorageStatus !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const evaluate = () => room.getStatus() === 'connected' && room.getStorageStatus?.() === 'synchronized';
    if (evaluate()) {
      resolve();
      return;
    }
    const timer = window.setInterval(() => {
      if (room.getStatus() !== 'connected') {
        window.clearInterval(timer);
        reject(new Error('向云端确认补传结果时连接中断，请检查网络后重试。'));
        return;
      }
      if (room.getStorageStatus?.() === 'synchronized') {
        window.clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        window.clearInterval(timer);
        reject(new Error('本机修改已提交，但云端确认超时。请保持页面开启并稍后重试。'));
      }
    }, 250);
  });
}
