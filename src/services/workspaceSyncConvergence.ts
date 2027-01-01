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
import { materializeWorkspaceEntityRoot, buildWorkspaceEntityWrites } from './workspaceEntityStorage';
import { readPendingWorkspaceSync, listWorkspaceConflicts, type WorkspaceStorageField } from './workspaceSyncQueueCore';
import { saveWorkspaceDailyHistoryOnce } from './workspaceHistory';
import {
  beginWorkspaceSyncActivity,
  setWorkspaceSyncRuntimeOutcome,
  type WorkspaceSyncActivity,
} from './workspaceSyncRuntime';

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

export function stopWorkspaceVerificationMonitor(): void {
  if (workspaceVerificationTimer) window.clearTimeout(workspaceVerificationTimer);
  workspaceVerificationTimer = null;
  workspaceVerificationRoomId = null;
  workspaceVerificationGeneration += 1;
  workspaceVerificationActivity?.cancel();
  workspaceVerificationActivity = null;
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
        return conflicts.some((conflict) => conflict.status !== 'resolved') ? 'conflict' : 'connected';
      })();
      workspaceVerificationInFlight = operation;
      void operation.then(
        (outcome) => {
          if (!isCurrent() || outcome === 'deferred') {
            runtimeActivity.cancel();
            return;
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
    void createWorkspaceBackupWithMindMap({ includeWhiteboards: false }).then(saveWorkspaceDailyHistoryOnce).catch(() => undefined);
  }
}

function compareWorkspaceFieldsAsync(
  lefts: Record<string, unknown>[],
  right: Record<string, unknown>,
  fields: readonly string[],
): Promise<string[][]> {
  const fallback = () => compareWorkspaceFields(lefts, right, fields);
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return Promise.resolve(fallback());
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./workspaceCompare.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      resolve(fallback());
      return;
    }
    let completed = false;
    const finish = (result?: string[][]) => {
      if (completed) return;
      completed = true;
      window.clearTimeout(timer);
      worker.terminate();
      resolve(result ?? fallback());
    };
    const timer = window.setTimeout(() => finish(), 15_000);
    worker.onmessage = (event: MessageEvent<string[][]>) => finish(event.data);
    worker.onerror = () => finish();
    try {
      worker.postMessage({ lefts, right, fields: [...fields] });
    } catch {
      finish();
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
    const [localMismatches, projectionMismatches, canonicalMismatches] = await compareWorkspaceFieldsAsync(
      [local, rawRemote, canonicalRemote], remote, EXPECTED_KEYS,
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
          && !workspaceValuesEqual(latestRaw[key], latestRemote[key])
        )),
      ])];
      if (fieldsToBackfill.length === 0) continue;
      const backfillFields = Object.fromEntries(fieldsToBackfill.map((key) => [key, latestLocal[key]]));
      const entityWrites = buildWorkspaceEntityWrites(latestRemote, backfillFields, crypto.randomUUID());
      const metadata = isJsonRecord(latestRemote.metadata) ? latestRemote.metadata : {};
      assertCurrent();
      room.batch(() => {
        for (const [key, value] of Object.entries(backfillFields)) root.set(key, value as Json);
        for (const [key, value] of Object.entries(entityWrites)) root.set(key, value as unknown as Json);
        root.set('metadata', workspaceProtocolMetadata(metadata));
      });
    }
  }

  const finalRemote = materializeWorkspaceEntityRoot(root.toJSON() as Record<string, unknown>);
  const finalLocal = workspaceRootFromBackup(createWorkspaceBackup()) as Record<string, unknown>;
  const [remaining] = await compareWorkspaceFieldsAsync([finalLocal], finalRemote, EXPECTED_KEYS);
  throw new Error(`云端已连接，但 ${remaining.join('、') || '部分数据'} 未能在本机收敛，请重新连接后重试。`);
}

export function waitForRoomStorageSynchronized(
  room: { getStatus: () => string; getStorageStatus?: () => string },
  timeoutMs = 20_000,
): Promise<void> {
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
