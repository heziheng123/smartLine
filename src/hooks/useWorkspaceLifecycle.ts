import { useEffect, useRef } from 'react';
import { useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import { useGraphStore } from '@/graph/store';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import { useLifeMapStore } from '@/lifeMap/store';
import { createAutoRecoveryPoint } from '@/services/workspaceBackup';
import {
  AUTO_SNAPSHOT_INTERVAL_KEY,
  AUTO_SNAPSHOT_SETTINGS_EVENT,
  LAST_AUTO_SNAPSHOT_KEY,
  readAutoSnapshotIntervalMs,
  workspaceSnapshotStorageKey,
} from '@/services/workspaceSnapshotSettings';
import { disconnectWorkspace, pauseWorkspaceVerification, readWorkspaceSyncSettings, resumeConfiguredWorkspace } from '@/services/workspaceSync';
import { startWorkspaceCrossTabDataSync, startWorkspaceQueueTracking } from '@/services/workspaceOfflineQueue';
import { startWorkspacePointCloudSync } from '@/services/workspacePoints';
import { setWorkspaceServerAccount } from '@/services/workspaceServerRoom';
import { liveblocksAuthMode } from '@/auth/config';
import { isCurrentTabSyncLeader, readWorkspaceTabLeadershipEpoch, startWorkspaceTabCoordinator } from '@/services/workspaceTabCoordinator';
import { startWhiteboardSync } from '@/whiteboard/sync';
import type { useAuth } from '@/auth/AuthContext';

interface WorkspaceLifecycle {
  auth: ReturnType<typeof useAuth>;
  setSyncNotice: (message: string) => void;
  isHydrated: boolean;
  isGraphHydrated: boolean;
  isEbbHydrated: boolean;
  isDailyHydrated: boolean;
  isLifeMapHydrated: boolean;
  hydrateStore: () => void;
  hydrateGraphStore: () => void;
  hydrateEbbStore: () => void;
  hydrateDailyStore: () => void;
  hydrateLifeMapStore: () => void;
  timelineLiveStatus?: string;
  ebbLiveStatus?: string;
  dailyLiveStatus?: string;
  graphLiveStatus?: string;
  lifeMapLiveStatus?: string;
}

export function useWorkspaceLifecycle({
  auth, setSyncNotice,
  isHydrated, isGraphHydrated, isEbbHydrated, isDailyHydrated, isLifeMapHydrated,
  hydrateStore, hydrateGraphStore, hydrateEbbStore, hydrateDailyStore, hydrateLifeMapStore,
  timelineLiveStatus, ebbLiveStatus, dailyLiveStatus, graphLiveStatus, lifeMapLiveStatus,
}: WorkspaceLifecycle): void {
  const ready = isHydrated && isGraphHydrated && isEbbHydrated && isDailyHydrated && isLifeMapHydrated;
  const hasStartedHydration = useRef(false);
  const syncOwner = auth.enabled && auth.status === 'authenticated' ? auth.userId : undefined;
  const recoveryPointOwner = liveblocksAuthMode === 'authenticated' ? syncOwner : undefined;
  useEffect(() => {
    setWorkspaceServerAccount(syncOwner);
    return () => setWorkspaceServerAccount();
  }, [syncOwner]);
  useEffect(() => {
    if (!recoveryPointOwner) return;
    return startWorkspacePointCloudSync(recoveryPointOwner);
  }, [recoveryPointOwner]);
  useEffect(() => startWhiteboardSync(syncOwner), [syncOwner]);
  useEffect(() => {
    if (!syncOwner) return;
    const flush = () => {
      if (document.visibilityState === 'hidden' || !navigator.onLine) return;
      try { if (!localStorage.getItem(`smartline.notes.attachments.pending.${syncOwner}`)) return; } catch { return; }
      void import('@/notes/attachments').then(({ syncAttachments }) => syncAttachments(syncOwner))
        .catch(error => console.warn('[notes] 无法恢复附件同步。', error));
    };
    flush();
    window.addEventListener('online', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('online', flush);
      document.removeEventListener('visibilitychange', flush);
    };
  }, [syncOwner]);
  useEffect(() => {
    if (!syncOwner) return;
    let disposed = false;
    let starting = false;
    let release: (() => void) | undefined;
    const resume = () => {
      if (starting || release) return;
      try {
        if (!Object.keys(localStorage).some(key => key.startsWith(`smartline.notes.pending.${syncOwner}.`))) return;
      } catch { return; }
      starting = true;
      void import('@/notes/noteStore').then(({ resumePendingNotes }) => {
        if (!disposed) release = resumePendingNotes(syncOwner)?.release;
      }).catch(error => console.warn('[notes] 无法恢复待同步笔记。', error)).finally(() => { starting = false; });
    };
    resume();
    window.addEventListener('smartline:notes-pending', resume);
    window.addEventListener('online', resume);
    return () => {
      disposed = true;
      window.removeEventListener('smartline:notes-pending', resume);
      window.removeEventListener('online', resume);
      release?.();
    };
  }, [syncOwner]);
  useEffect(() => {
    if (!syncOwner) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void import('@/review/sync').then(({ startReviewBackgroundSync }) => {
      if (!disposed) stop = startReviewBackgroundSync(syncOwner);
    }).catch((error: unknown) => console.warn('[review] 后台同步未能启动。', error));
    return () => { disposed = true; stop?.(); };
  }, [syncOwner]);

  // 异步加载 IndexedDB 数据
  useEffect(() => {
    if (hasStartedHydration.current) return;
    hasStartedHydration.current = true;
    if (!isHydrated) {
      hydrateStore();
    }
    // 旧 Life Store 已停止独立写入，但仍是迁移更新和灾难恢复的数据来源，
    // 因此继续尽早恢复，避免地图工作区读取到默认空状态。
    if (!isLifeMapHydrated) {
      hydrateLifeMapStore();
    }
    const hydrateSecondaryStores = () => {
      if (!isGraphHydrated) hydrateGraphStore();
      if (!isEbbHydrated) hydrateEbbStore();
      if (!isDailyHydrated) hydrateDailyStore();
    };
    const requestIdle = window.requestIdleCallback;
    if (typeof requestIdle === 'function') {
      requestIdle(hydrateSecondaryStores, { timeout: 800 });
    } else {
      globalThis.setTimeout(hydrateSecondaryStores, 50);
    }
  }, [
    isHydrated,
    hydrateStore,
    isGraphHydrated,
    hydrateGraphStore,
    isEbbHydrated,
    hydrateEbbStore,
    isDailyHydrated,
    hydrateDailyStore,
    isLifeMapHydrated,
    hydrateLifeMapStore,
  ]);

  useEffect(() => {
    // “应用已就绪”意味着所有业务与恢复数据域均已恢复，避免自动化或用户操作
    // 与任一模块的异步 hydration 发生竞争。
    if (!ready) return;
    let secondFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        window.dispatchEvent(new Event('smartline:app-ready'));
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
    };
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    const reconnect = () => {
      const leaderEpoch = readWorkspaceTabLeadershipEpoch();
      if (
        !active || document.visibilityState === 'hidden'
        || !isCurrentTabSyncLeader()
      ) return;
      void resumeConfiguredWorkspace(
        auth.userId || auth.login,
        auth.login,
        () => active && isCurrentTabSyncLeader() && readWorkspaceTabLeadershipEpoch() === leaderEpoch,
      ).catch((error) => {
        if (active) setSyncNotice(error instanceof Error ? error.message : '云端工作区重新连接失败。');
      });
    };
    const stopCoordinator = startWorkspaceTabCoordinator({
      onLeader: reconnect,
      onFollower: () => disconnectWorkspace(false),
    });
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        pauseWorkspaceVerification();
        return;
      }
      reconnect();
    };
    window.addEventListener('online', reconnect);
    window.addEventListener('pageshow', reconnect);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      active = false;
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pageshow', reconnect);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopCoordinator();
    };
  }, [ready, auth.login, auth.userId, setSyncNotice]);

  useEffect(() => {
    if (!ready) return;
    const stopTracking = startWorkspaceQueueTracking();
    const stopCrossTab = startWorkspaceCrossTabDataSync();
    return () => { stopTracking(); stopCrossTab(); };
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let inFlight = false;
    let memoryLastSavedAt = 0;
    const readLastSavedAt = () => {
      try {
        const stored = Number(localStorage.getItem(workspaceSnapshotStorageKey(LAST_AUTO_SNAPSHOT_KEY)) ?? 0);
        return Number.isFinite(stored) && stored > 0 ? stored : memoryLastSavedAt;
      } catch {
        return memoryLastSavedAt;
      }
    };
    const markSaved = () => {
      memoryLastSavedAt = Date.now();
      try {
        if (!disposed) localStorage.setItem(workspaceSnapshotStorageKey(LAST_AUTO_SNAPSHOT_KEY), String(memoryLastSavedAt));
      } catch {
        // 本地存储不可用时退回内存计时，避免每次轮询都重复创建恢复点。
      }
    };
    const maybeSaveRecoveryPoint = () => {
      if (disposed || inFlight) return;
      const stores = [
        useTimelineStore.getState(),
        useEbbStore.getState(),
        useDailyScheduleStore.getState(),
        useGraphStore.getState(),
        useLifeMapStore.getState(),
      ];
      const syncEnabled = stores.some((state) => state.syncEnabled);
      const allConnected = [timelineLiveStatus, ebbLiveStatus, dailyLiveStatus, graphLiveStatus, lifeMapLiveStatus]
        .every((status) => status === 'connected')
        || (readWorkspaceSyncSettings().serverManaged && stores.every((state) => state.syncStatus === 'connected'));
      if (syncEnabled && !allConnected) return;
      const intervalMs = readAutoSnapshotIntervalMs();
      const last = readLastSavedAt();
      if (last > 0 && Date.now() - last < intervalMs) return;
      inFlight = true;
      // Unchanged content is skipped (returns null) so idle time does not add
      // duplicate recovery points; the interval timestamp advances either way.
      createAutoRecoveryPoint()
        .then(markSaved)
        .catch((error) => console.warn('[workspace] 自动快照失败：', error))
        .finally(() => { inFlight = false; });
    };
    maybeSaveRecoveryPoint();
    // The interval is user-configurable, so re-check once a minute instead of
    // scheduling a fixed delay, and react immediately when the setting changes
    // in this tab or another tab.
    const timer = window.setInterval(maybeSaveRecoveryPoint, 60 * 1000);
    const handleSettingsChange = () => maybeSaveRecoveryPoint();
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key === workspaceSnapshotStorageKey(AUTO_SNAPSHOT_INTERVAL_KEY)) maybeSaveRecoveryPoint();
    };
    window.addEventListener(AUTO_SNAPSHOT_SETTINGS_EVENT, handleSettingsChange);
    window.addEventListener('storage', handleStorageChange);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener(AUTO_SNAPSHOT_SETTINGS_EVENT, handleSettingsChange);
      window.removeEventListener('storage', handleStorageChange);
    };
  }, [ready, recoveryPointOwner, timelineLiveStatus, ebbLiveStatus, dailyLiveStatus, graphLiveStatus, lifeMapLiveStatus]);

}
