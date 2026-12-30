import { create } from 'zustand';
import { liveblocks } from '@liveblocks/zustand';
import type { WithLiveblocks } from '@liveblocks/zustand';
import { liveblocksClient } from '@/store/client';
import { createCoalescedPersistence, createDedicatedStorage, createScopedStorage, readJsonStorage, writeJsonStorage } from '@/utils/persistence';
import { createWorkspaceTrackedSet } from '@/services/workspaceLocalWriteJournal';
import { LIFE_MAP_FIELDS, createEmptyLifeMapData, normalizeLifeMapData } from './data';
import type { LifeMapData } from './types';

const STORAGE_KEY = 'line-life-map-storage-v1';
const STORAGE_MIRROR_KEY = `${STORAGE_KEY}:mirror`;
const SYNC_SETTINGS_KEY = 'line-life-map-liveblocks';
export const LIFE_MAP_ROOM_PREFIX = 'life-map-';
const lifeMapStorage = createDedicatedStorage('line-life-map', 'life_map_data');
// Read-only migration source used once by installations that stored Life Map
// in the main Smart Timeline database before the two domains were separated.
const legacyLifeMapStorage = createScopedStorage('life_map_data');

interface SyncSettings { roomCode: string; enabled: boolean }
export type LifeMapSyncStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
interface LifeMapStore extends LifeMapData {
  isHydrated: boolean;
  hydrateStore: () => Promise<void>;
  syncEnabled: boolean;
  syncRoomCode: string;
  syncStatus: LifeMapSyncStatus;
  enableSync: (roomCode: string) => void;
  disableSync: () => void;
  setSyncStatus: (status: LifeMapSyncStatus) => void;
  replaceLifeMapData: (data: LifeMapData) => void;
}

function loadSyncSettings(): SyncSettings {
  try {
    const raw = localStorage.getItem(SYNC_SETTINGS_KEY);
    if (raw) return JSON.parse(raw) as SyncSettings;
  } catch { /* ignore malformed settings */ }
  return { roomCode: '', enabled: false };
}

function saveSyncSettings(settings: SyncSettings): void {
  localStorage.setItem(SYNC_SETTINGS_KEY, JSON.stringify(settings));
}

const persistence = createCoalescedPersistence<LifeMapData>({
  mirrorKey: STORAGE_MIRROR_KEY,
  label: 'life-map',
  writeAsync: (data) => lifeMapStorage.setItem(STORAGE_KEY, data).then(() => undefined),
});

export async function persistLifeMapData(data: LifeMapData): Promise<void> {
  await persistence.writeNow(normalizeLifeMapData(data));
}

export const useLifeMapStore = create<WithLiveblocks<LifeMapStore>>()(
  liveblocks(
    (_setState, get, api) => {
      const set = createWorkspaceTrackedSet(api.setState, get, LIFE_MAP_FIELDS);
      const sync = loadSyncSettings();
      const initial = createEmptyLifeMapData();
      return {
        ...initial,
        isHydrated: false,
        hydrateStore: async () => {
          try {
          let raw = readJsonStorage<LifeMapData>(STORAGE_MIRROR_KEY)
            ?? await lifeMapStorage.getItem<LifeMapData>(STORAGE_KEY);
          if (!raw) {
            const legacy = await legacyLifeMapStorage.getItem<LifeMapData>(STORAGE_KEY);
            if (legacy) {
              raw = legacy;
              await lifeMapStorage.setItem(STORAGE_KEY, legacy);
            }
          }
            if (typeof raw === 'string') raw = JSON.parse(raw) as LifeMapData;
            if (raw) {
              set({ ...normalizeLifeMapData(raw), isHydrated: true });
              return;
            }
          } catch (error) {
            console.warn('[life-map] 本地数据加载失败：', error);
          }
          set({ isHydrated: true });
        },
        syncEnabled: sync.enabled,
        syncRoomCode: sync.roomCode,
        syncStatus: 'disconnected',
        enableSync: (roomCode) => {
          saveSyncSettings({ roomCode, enabled: true });
          set({ syncEnabled: true, syncRoomCode: roomCode });
        },
        disableSync: () => {
          saveSyncSettings({ roomCode: '', enabled: false });
          set({ syncEnabled: false, syncRoomCode: '', syncStatus: 'disconnected' });
        },
        setSyncStatus: (syncStatus) => set({ syncStatus }),
        replaceLifeMapData: (data) => set(normalizeLifeMapData(data)),
      };
    },
    {
      client: liveblocksClient,
      storageMapping: Object.fromEntries(LIFE_MAP_FIELDS.map((field) => [field, true])) as Record<(typeof LIFE_MAP_FIELDS)[number], true>,
    },
  ),
);

let lastDataJson = '';
useLifeMapStore.subscribe((state) => {
  if (!state.isHydrated) return;
  const data = normalizeLifeMapData(state);
  const json = JSON.stringify(data);
  if (json === lastDataJson) return;
  lastDataJson = json;
  // 人生地图属于长期、低频但高价值的数据。先同步记录可恢复日志，
  // 防止移动端在 IndexedDB 合并写入窗口内被强制结束而丢失最后一次编辑。
  writeJsonStorage(STORAGE_MIRROR_KEY, data, 'life-map');
  persistence.schedule(data);
});
