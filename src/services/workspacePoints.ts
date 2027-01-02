/**
 * Shared cloud recovery points (时间点恢复).
 *
 * Manual, scheduled and pre-restore recovery points are stored locally in
 * IndexedDB and uploaded to the owner-scoped R2 store so every signed-in
 * device sees the same list. The local store acts as an offline cache plus an
 * upload queue, and the automatic snapshot interval is shared per account.
 */
import {
  cacheCloudSnapshot,
  getLocalSnapshot,
  listLocalSnapshots,
  loadSnapshotChunkPayload,
  markLocalSnapshotMirrored,
  materializeWorkspaceSnapshot,
  pruneMirroredSnapshots,
  removeLocalSnapshot,
  subscribeWorkspaceSnapshotCreation,
  validateWorkspaceBackup,
  workspaceSnapshotFingerprint,
  workspaceSnapshotKind,
  type WorkspaceBackup,
  type WorkspaceSnapshot,
  type WorkspaceSnapshotChunk,
  type WorkspaceSnapshotKind,
} from './workspaceBackup';
import { syncBackoffDelay } from './syncBackoff';
import {
  AUTO_SNAPSHOT_SETTINGS_EVENT,
  isValidAutoSnapshotIntervalMinutes,
  readAutoSnapshotIntervalMinutes,
  saveAutoSnapshotIntervalMinutes,
  setWorkspaceSnapshotOwner,
  workspaceSnapshotStorageKey,
} from './workspaceSnapshotSettings';

export type WorkspaceRecoveryPointSyncState = 'synced' | 'pending' | 'local';

export interface WorkspaceRecoveryPoint {
  id: string;
  createdAt: string;
  reason: string;
  kind: WorkspaceSnapshotKind;
  deviceId?: string;
  deviceName?: string;
  storedBytes?: number;
  isCheckpoint: boolean;
  syncState: WorkspaceRecoveryPointSyncState;
  cloudRejected?: boolean;
}

export interface WorkspaceRecoveryPointsResult {
  mode: 'cloud' | 'local';
  points: WorkspaceRecoveryPoint[];
  error?: string;
}

interface WorkspacePointMeta {
  version: 1;
  id: string;
  createdAt: string;
  reason: string;
  kind: WorkspaceSnapshotKind;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
  storedBytes: number;
  sections: Record<string, string>;
}

interface PointOutbox {
  uploads: string[];
  deletes: string[];
}

export const WORKSPACE_POINTS_EVENT = 'smart-line-workspace-points-changed';

const OUTBOX_KEY = 'smart-line-workspace-point-outbox-v1';
const REJECTED_KEY = 'smart-line-workspace-point-rejected-v1';
const CACHE_KEY = 'smart-line-workspace-points-cache-v1';
const SETTINGS_PENDING_KEY = 'smart-line-workspace-point-settings-pending';
const DEVICE_ID_KEY = 'smart-line-device-id';
const REQUEST_TIMEOUT_MS = 20_000;

class PermanentPointError extends Error {}

let cloudEnabled = false;
let activeOwner: string | undefined;
let activeSyncToken = 0;
const activeRequests = new Set<AbortController>();
let flushing = false;
let flushAgain = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
let cachedCloudMetas: WorkspacePointMeta[] = [];
let applyingRemoteInterval = false;
let lastCloudIntervalMinutes: number | null = null;
let pendingLocalIntervalMinutes: number | null = null;
let settingsEpoch = 0;
let settingsPush: Promise<void> | null = null;

function assertCurrentSync(token: number): void {
  if (token !== activeSyncToken) throw new Error('恢复点同步账号已切换。');
}

function snapshotVisible(snapshot: WorkspaceSnapshot, owner: string | undefined): boolean {
  return snapshot.owner === owner && (Boolean(owner) || !snapshot.mirrored);
}

function hasStorage(): boolean {
  return typeof localStorage !== 'undefined';
}

function readOutbox(): PointOutbox {
  if (!hasStorage()) return { uploads: [], deletes: [] };
  try {
    const raw = localStorage.getItem(workspaceSnapshotStorageKey(OUTBOX_KEY));
    if (!raw) return { uploads: [], deletes: [] };
    const parsed = JSON.parse(raw) as Partial<PointOutbox> | null;
    return {
      uploads: Array.isArray(parsed?.uploads) ? parsed.uploads.filter((id): id is string => typeof id === 'string') : [],
      deletes: Array.isArray(parsed?.deletes) ? parsed.deletes.filter((id): id is string => typeof id === 'string') : [],
    };
  } catch {
    return { uploads: [], deletes: [] };
  }
}

function writeOutbox(outbox: PointOutbox): void {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(workspaceSnapshotStorageKey(OUTBOX_KEY), JSON.stringify(outbox));
  } catch {
    // Quota or privacy mode: the local snapshot still exists; retry on the next change.
  }
}

function removeOutboxEntry(kind: keyof PointOutbox, id: string): PointOutbox {
  const outbox = readOutbox();
  const next = outbox[kind].filter((item) => item !== id);
  if (next.length !== outbox[kind].length) {
    const updated = { ...outbox, [kind]: next };
    writeOutbox(updated);
    return updated;
  }
  return outbox;
}

function readRejected(): Set<string> {
  if (!hasStorage()) return new Set();
  try {
    const raw = localStorage.getItem(workspaceSnapshotStorageKey(REJECTED_KEY));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function addRejected(id: string): void {
  if (!hasStorage()) return;
  const rejected = [...readRejected()];
  if (!rejected.includes(id)) rejected.push(id);
  try {
    localStorage.setItem(workspaceSnapshotStorageKey(REJECTED_KEY), JSON.stringify(rejected));
  } catch {
    // ignore
  }
}

function parseClientMeta(value: unknown): WorkspacePointMeta | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return null;
  if (typeof record.id !== 'string' || typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) return null;
  if (typeof record.reason !== 'string' || record.reason.length === 0) return null;
  if (record.kind !== 'manual' && record.kind !== 'auto' && record.kind !== 'pre-restore') return null;
  if (typeof record.fingerprint !== 'string' || typeof record.storedBytes !== 'number') return null;
  if (typeof record.sections !== 'object' || record.sections === null || Array.isArray(record.sections)) return null;
  const sections: Record<string, string> = {};
  for (const [section, hash] of Object.entries(record.sections as Record<string, unknown>)) {
    if (typeof hash !== 'string' || !hash) return null;
    sections[section] = hash;
  }
  return {
    version: 1,
    id: record.id,
    createdAt: record.createdAt,
    reason: record.reason,
    kind: record.kind,
    deviceId: typeof record.deviceId === 'string' ? record.deviceId : '',
    deviceName: typeof record.deviceName === 'string' ? record.deviceName : '',
    fingerprint: record.fingerprint,
    storedBytes: record.storedBytes,
    sections,
  };
}

function parseClientChunk(value: unknown): WorkspaceSnapshotChunk | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.encoding !== 'gzip' && record.encoding !== 'json') return null;
  if (typeof record.data !== 'string') return null;
  if (typeof record.rawBytes !== 'number' || typeof record.storedBytes !== 'number') return null;
  return {
    encoding: record.encoding,
    data: record.data,
    rawBytes: record.rawBytes,
    storedBytes: record.storedBytes,
  };
}

function readCachedCloudMetas(): WorkspacePointMeta[] {
  if (!hasStorage()) return [];
  try {
    const raw = localStorage.getItem(workspaceSnapshotStorageKey(CACHE_KEY));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { points?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.points)) return [];
    return parsed.points
      .map(parseClientMeta)
      .filter((meta): meta is WorkspacePointMeta => meta !== null)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  } catch {
    return [];
  }
}

function persistCachedCloudMetas(metas: WorkspacePointMeta[]): void {
  if (!hasStorage()) return;
  try {
    localStorage.setItem(workspaceSnapshotStorageKey(CACHE_KEY), JSON.stringify({ points: metas }));
  } catch {
    // ignore cache write failures
  }
}

function emitPointsChanged(): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new Event(WORKSPACE_POINTS_EVENT));
  } catch {
    // ignore
  }
}

function readDeviceId(): string {
  if (!hasStorage()) return 'unknown-device';
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return 'unknown-device';
  }
}

/** Short human-readable device label such as "Chrome · Windows". */
export function describeWorkspaceDevice(): string {
  if (typeof navigator === 'undefined') return '未知设备';
  const ua = navigator.userAgent || '';
  const platform = /iPhone/i.test(ua)
    ? 'iPhone'
    : /iPad/i.test(ua)
      ? 'iPad'
      : /Android/i.test(ua)
        ? 'Android'
        : /Mac OS X/i.test(ua)
          ? 'Mac'
          : /Windows/i.test(ua)
            ? 'Windows'
            : /Linux/i.test(ua)
              ? 'Linux'
              : '设备';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /OPR\//i.test(ua)
      ? 'Opera'
      : /Chrome\//i.test(ua)
        ? 'Chrome'
        : /Firefox\//i.test(ua)
          ? 'Firefox'
          : /Safari\//i.test(ua)
            ? 'Safari'
            : '浏览器';
  return `${browser} · ${platform}`;
}

function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function hasPendingOutbox(): boolean {
  const outbox = readOutbox();
  return outbox.uploads.length > 0 || outbox.deletes.length > 0;
}

function localSnapshotToPoint(snapshot: WorkspaceSnapshot, syncState: WorkspaceRecoveryPointSyncState): WorkspaceRecoveryPoint {
  return {
    id: snapshot.id,
    createdAt: snapshot.createdAt,
    reason: snapshot.reason,
    kind: workspaceSnapshotKind(snapshot.reason),
    deviceId: readDeviceId(),
    deviceName: describeWorkspaceDevice(),
    storedBytes: snapshot.storedBytes,
    isCheckpoint: snapshot.isCheckpoint === true,
    syncState,
  };
}

function sortAndMarkCheckpoints(points: WorkspaceRecoveryPoint[]): WorkspaceRecoveryPoint[] {
  return [...points]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, 96)
    .map((point, index) => ({ ...point, isCheckpoint: index < 3 }));
}

async function buildLocalPoints(): Promise<WorkspaceRecoveryPoint[]> {
  const snapshots = await listLocalSnapshots();
  return sortAndMarkCheckpoints(snapshots.filter((snapshot) => snapshotVisible(snapshot, activeOwner))
    .map((snapshot) => localSnapshotToPoint(snapshot, 'local')));
}

async function buildCloudPoints(metas: WorkspacePointMeta[]): Promise<WorkspaceRecoveryPoint[]> {
  const token = activeSyncToken;
  const outbox = readOutbox();
  const deletes = new Set(outbox.deletes);
  const visibleMetas = metas.filter(({ id }) => !deletes.has(id));
  const items: WorkspaceRecoveryPoint[] = visibleMetas.map((meta) => ({
    id: meta.id,
    createdAt: meta.createdAt,
    reason: meta.reason,
    kind: meta.kind,
    deviceId: meta.deviceId,
    deviceName: meta.deviceName,
    storedBytes: meta.storedBytes,
    isCheckpoint: false,
    syncState: 'synced',
  }));
  const cloudIds = new Set(visibleMetas.map((meta) => meta.id));
  const pendingIds = new Set(outbox.uploads);
  const rejected = readRejected();
  const snapshots = await listLocalSnapshots();
  assertCurrentSync(token);
  for (const snapshot of snapshots) {
    if (!snapshotVisible(snapshot, activeOwner) || cloudIds.has(snapshot.id) || deletes.has(snapshot.id)
      || (snapshot.mirrored && !snapshot.localOriginal)) continue;
    items.push({
      ...localSnapshotToPoint(snapshot, pendingIds.has(snapshot.id) ? 'pending' : 'local'),
      cloudRejected: rejected.has(snapshot.id),
    });
  }
  return sortAndMarkCheckpoints(items);
}

async function readApiError(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => null) as { error?: unknown } | null;
  return typeof data?.error === 'string' && data.error ? data.error : `${fallback}（${response.status}）`;
}

async function requestJson(path: string, init: RequestInit = {}): Promise<Response> {
  if (typeof fetch !== 'function') throw new Error('当前环境不支持网络请求。');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (controller) activeRequests.add(controller);
  const timer = controller && typeof setTimeout === 'function'
    ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    : null;
  try {
    const headers = new Headers(init.headers);
    if (activeOwner) headers.set('X-SmartLine-Account', activeOwner);
    return await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('云端恢复点请求超时。');
    throw error;
  } finally {
    if (controller) activeRequests.delete(controller);
    if (timer) clearTimeout(timer);
  }
}

async function fetchCloudPointList(): Promise<WorkspacePointMeta[]> {
  const response = await requestJson('/api/workspace-points', { method: 'GET' });
  if (!response.ok) {
    const message = await readApiError(response, '读取云端恢复点失败');
    if (response.status === 404 || response.status === 405) throw new PermanentPointError(message);
    throw new Error(message);
  }
  const data = await response.json().catch(() => null) as { points?: unknown } | null;
  if (!data || !Array.isArray(data.points)) throw new Error('云端恢复点返回格式不正确。');
  return data.points
    .map(parseClientMeta)
    .filter((meta): meta is WorkspacePointMeta => meta !== null)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

async function fetchCloudPointPayload(id: string): Promise<{ meta: WorkspacePointMeta; chunks: Record<string, WorkspaceSnapshotChunk> }> {
  const response = await requestJson(`/api/workspace-points/${encodeURIComponent(id)}`, { method: 'GET' });
  if (!response.ok) {
    const message = await readApiError(response, '读取云端恢复点数据失败');
    if (response.status === 404 || response.status === 405) throw new PermanentPointError(message);
    throw new Error(message);
  }
  const data = await response.json().catch(() => null) as { meta?: unknown; chunks?: unknown } | null;
  const meta = data ? parseClientMeta(data.meta) : null;
  if (!meta || meta.id !== id || !data || typeof data.chunks !== 'object' || data.chunks === null || Array.isArray(data.chunks)) {
    throw new Error('云端恢复点数据格式不正确。');
  }
  const chunks: Record<string, WorkspaceSnapshotChunk> = {};
  for (const [hash, value] of Object.entries(data.chunks as Record<string, unknown>)) {
    const chunk = parseClientChunk(value);
    if (chunk) chunks[hash] = chunk;
  }
  for (const hash of Object.values(meta.sections)) {
    if (!chunks[hash]) throw new Error('云端恢复点数据不完整。');
  }
  return { meta, chunks };
}

/**
 * Aligns the local snapshot store with the cloud list: caches missing cloud
 * points for offline restore and queues local points belonging to this account.
 */
async function reconcileCloudMirror(metas: WorkspacePointMeta[], token: number): Promise<void> {
  const local = await listLocalSnapshots();
  assertCurrentSync(token);
  const owner = activeOwner;
  const cloudIds = new Set(metas.map((meta) => meta.id));
  const outbox = readOutbox();
  const pending = new Set(outbox.uploads);
  const rejected = readRejected();
  let outboxChanged = false;

  for (const snapshot of local) {
    if (!snapshotVisible(snapshot, owner) || cloudIds.has(snapshot.id) || snapshot.mirrored
      || pending.has(snapshot.id) || rejected.has(snapshot.id) || outbox.deletes.includes(snapshot.id)) continue;
    if (!snapshot.chunks) continue;
    outbox.uploads.push(snapshot.id);
    pending.add(snapshot.id);
    outboxChanged = true;
  }
  if (outboxChanged) writeOutbox(outbox);

  const localIds = new Map(local.filter((snapshot) => snapshotVisible(snapshot, owner))
    .map((snapshot) => [snapshot.id, snapshot]));
  const missing = metas.filter((meta) => !localIds.has(meta.id));
  const pendingCache = [...missing];
  const workers = Array.from({ length: Math.min(3, pendingCache.length) }, async () => {
    while (token === activeSyncToken && pendingCache.length > 0) {
      const meta = pendingCache.shift();
      if (!meta) return;
      try {
        const payload = await fetchCloudPointPayload(meta.id);
        assertCurrentSync(token);
        const snapshot: WorkspaceSnapshot = {
          id: meta.id,
          createdAt: meta.createdAt,
          reason: meta.reason,
          format: 2,
          chunks: payload.meta.sections,
          storedBytes: payload.meta.storedBytes,
          mirrored: true,
          owner,
        };
        await cacheCloudSnapshot(snapshot, payload.chunks);
      } catch (error) {
        console.warn('[workspace] 无法缓存云端恢复点：', meta.id, error);
      }
    }
  });
  await Promise.all(workers);
  assertCurrentSync(token);
  await pruneMirroredSnapshots(cloudIds, owner);
  if (outboxChanged) emitPointsChanged();
}

async function refreshFromCloud(): Promise<WorkspacePointMeta[]> {
  if (!activeOwner) throw new Error('请先登录，再读取云端恢复点。');
  const token = activeSyncToken;
  const metas = await fetchCloudPointList();
  assertCurrentSync(token);
  cachedCloudMetas = metas;
  persistCachedCloudMetas(metas);
  await reconcileCloudMirror(metas, token);
  assertCurrentSync(token);
  if (hasPendingOutbox()) scheduleFlush(0);
  return metas;
}

type UploadResult =
  | { status: 'uploaded'; meta: WorkspacePointMeta }
  | { status: 'duplicate' }
  | { status: 'missing' };

async function uploadLocalPoint(id: string): Promise<UploadResult> {
  const token = activeSyncToken;
  const snapshot = await getLocalSnapshot(id);
  assertCurrentSync(token);
  if (!snapshot || snapshot.owner !== activeOwner || !snapshot.chunks) return { status: 'missing' };
  const fingerprint = workspaceSnapshotFingerprint(snapshot.chunks);
  let chunks: Record<string, WorkspaceSnapshotChunk>;
  try {
    chunks = await loadSnapshotChunkPayload(snapshot);
  } catch (error) {
    throw new PermanentPointError(error instanceof Error ? error.message : '快照数据块缺失。');
  }
  assertCurrentSync(token);
  const meta: WorkspacePointMeta = {
    version: 1,
    id: snapshot.id,
    createdAt: snapshot.createdAt,
    reason: snapshot.reason,
    kind: workspaceSnapshotKind(snapshot.reason),
    deviceId: readDeviceId(),
    deviceName: describeWorkspaceDevice(),
    fingerprint,
    storedBytes: snapshot.storedBytes ?? 0,
    sections: { ...snapshot.chunks } as Record<string, string>,
  };
  const response = await requestJson(`/api/workspace-points/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1, meta, chunks }),
  });
  if (response.ok) {
    const data = await response.json().catch(() => null) as { meta?: unknown } | null;
    const finalMeta = data ? parseClientMeta(data.meta) : null;
    assertCurrentSync(token);
    if (!finalMeta || finalMeta.fingerprint !== fingerprint) throw new Error('云端恢复点回执无效。');
    const confirmed = await fetchCloudPointPayload(finalMeta.id);
    const checked = validateWorkspaceBackup(await materializeWorkspaceSnapshot({
      id: confirmed.meta.id,
      createdAt: confirmed.meta.createdAt,
      reason: confirmed.meta.reason,
      format: 2,
      chunks: confirmed.meta.sections,
    }, confirmed.chunks));
    if (!checked.backup) throw new Error('云端恢复点回读无法还原工作区。');
    assertCurrentSync(token);
    if (!cachedCloudMetas.some((item) => item.id === finalMeta.id)) {
      cachedCloudMetas = [finalMeta, ...cachedCloudMetas].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      persistCachedCloudMetas(cachedCloudMetas);
    }
    return finalMeta.id === id ? { status: 'uploaded', meta: finalMeta } : { status: 'duplicate' };
  }
  const message = await readApiError(response, '上传恢复点失败');
  if ([400, 404, 405, 409, 410, 413, 422].includes(response.status)) throw new PermanentPointError(message);
  throw new Error(message);
}

async function deleteCloudPoint(id: string): Promise<void> {
  const response = await requestJson(`/api/workspace-points/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (response.ok || response.status === 404) return;
  const message = await readApiError(response, '删除云端恢复点失败');
  if (response.status === 400 || response.status === 405) throw new PermanentPointError(message);
  throw new Error(message);
}

function clearRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleFlush(delayMs = 400): void {
  if (!cloudEnabled) return;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushOutbox();
  }, Math.max(0, delayMs));
}

function scheduleRetry(): void {
  if (!cloudEnabled) return;
  clearRetry();
  const delay = syncBackoffDelay(retryAttempt, { baseMs: 1500, maxMs: 60_000 });
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushOutbox();
  }, delay);
}

async function flushOutbox(): Promise<void> {
  if (!cloudEnabled || !isOnline()) return;
  if (flushing) {
    flushAgain = true;
    return;
  }
  flushing = true;
  const token = activeSyncToken;
  const owner = activeOwner;
  let failed = false;
  let changed = false;
  try {
    let outbox = readOutbox();
    for (const id of [...outbox.deletes]) {
      try {
        await deleteCloudPoint(id);
        assertCurrentSync(token);
        outbox = removeOutboxEntry('deletes', id);
        changed = true;
      } catch (error) {
        if (token !== activeSyncToken) return;
        if (error instanceof PermanentPointError) {
          outbox = removeOutboxEntry('deletes', id);
          continue;
        }
        failed = true;
        break;
      }
    }
    if (!failed) {
      outbox = readOutbox();
      for (const id of [...outbox.uploads]) {
        try {
          const result = await uploadLocalPoint(id);
          assertCurrentSync(token);
          outbox = removeOutboxEntry('uploads', id);
          if (result.status !== 'missing') {
            await markLocalSnapshotMirrored(id, owner);
            changed = true;
          }
        } catch (error) {
          if (token !== activeSyncToken) return;
          if (error instanceof PermanentPointError) {
            removeOutboxEntry('uploads', id);
            addRejected(id);
            console.warn('[workspace] 恢复点无法上传到云端：', error.message);
            continue;
          }
          failed = true;
          break;
        }
      }
    }
  } finally {
    if (token === activeSyncToken) {
      flushing = false;
      if (failed) {
        scheduleRetry();
      } else {
        retryAttempt = 0;
        clearRetry();
      }
      emitPointsChanged();
      if (!failed && changed) {
        void refreshFromCloud().catch((error) => {
          console.warn('[workspace] 刷新云端恢复点列表失败：', error);
        });
      }
      if (flushAgain) {
        flushAgain = false;
        scheduleFlush(0);
      }
    }
  }
}

/** Lists the recovery points shown in the panel (shared cloud list or local fallback). */
export async function listWorkspaceRecoveryPoints(
  options: { remote: boolean },
): Promise<WorkspaceRecoveryPointsResult> {
  if (!options.remote) {
    return { mode: 'local', points: await buildLocalPoints() };
  }
  const token = activeSyncToken;
  try {
    const metas = await refreshFromCloud();
    return { mode: 'cloud', points: await buildCloudPoints(metas) };
  } catch (error) {
    if (token !== activeSyncToken) return { mode: 'local', points: [] };
    const message = error instanceof Error ? error.message : '读取云端恢复点失败。';
    if (cachedCloudMetas.length > 0) {
      const points = await buildCloudPoints(cachedCloudMetas);
      return { mode: 'cloud', points, error: `暂时无法连接云端（${message}），显示的是上次同步的列表。` };
    }
    const points = await buildLocalPoints();
    return { mode: 'local', points, error: `云端恢复点当前不可用（${message}），仅显示本机恢复点。` };
  }
}

/** Loads the full backup for a recovery point (local cache first, then cloud). */
export async function loadWorkspaceRecoveryPointBackup(id: string): Promise<WorkspaceBackup> {
  const token = activeSyncToken;
  const local = await getLocalSnapshot(id);
  assertCurrentSync(token);
  if (local && snapshotVisible(local, activeOwner)) {
    const backup = await materializeWorkspaceSnapshot(local);
    assertCurrentSync(token);
    return backup;
  }
  if (!activeOwner) throw new Error('本机没有此恢复点。');
  const payload = await fetchCloudPointPayload(id);
  assertCurrentSync(token);
  const snapshot: WorkspaceSnapshot = {
    id: payload.meta.id,
    createdAt: payload.meta.createdAt,
    reason: payload.meta.reason,
    format: 2,
    chunks: payload.meta.sections,
    storedBytes: payload.meta.storedBytes,
    mirrored: true,
    owner: activeOwner,
  };
  try {
    await cacheCloudSnapshot(snapshot, payload.chunks);
  } catch (error) {
    console.warn('[workspace] 缓存云端恢复点失败：', error);
  }
  const backup = await materializeWorkspaceSnapshot(snapshot, payload.chunks);
  assertCurrentSync(token);
  return backup;
}

/** Deletes a recovery point locally and on every other device. */
export async function deleteWorkspaceRecoveryPoint(id: string): Promise<void> {
  const token = activeSyncToken;
  const owner = activeOwner;
  const local = await getLocalSnapshot(id);
  assertCurrentSync(token);
  const isCloudPoint = cachedCloudMetas.some((meta) => meta.id === id);
  if (!isCloudPoint && !(local && snapshotVisible(local, owner))) return;
  const outbox = readOutbox();
  let changed = false;
  const uploading = outbox.uploads.includes(id);
  if (outbox.uploads.includes(id)) {
    outbox.uploads = outbox.uploads.filter((item) => item !== id);
    changed = true;
  }
  if (cloudEnabled && (isCloudPoint || uploading) && !outbox.deletes.includes(id)) {
    outbox.deletes.push(id);
    changed = true;
  }
  if (changed) writeOutbox(outbox);
  cachedCloudMetas = cachedCloudMetas.filter((meta) => meta.id !== id);
  persistCachedCloudMetas(cachedCloudMetas);
  await removeLocalSnapshot(id, owner);
  assertCurrentSync(token);
  emitPointsChanged();
  if (cloudEnabled) scheduleFlush(0);
}

export async function pullCloudAutoSnapshotInterval(): Promise<number | null> {
  if (settingsPush) return null;
  const token = activeSyncToken;
  const epoch = settingsEpoch;
  // A failed push leaves the local setting newer than the cloud. Retry the
  // push instead of letting a stale cloud value roll this device back.
  if (pendingLocalIntervalMinutes !== null) {
    const desired = pendingLocalIntervalMinutes;
    try {
      await pushCloudAutoSnapshotInterval(desired);
    } catch {
      return desired;
    }
    return desired;
  }
  const localMinutes = readAutoSnapshotIntervalMinutes();
  const response = await requestJson('/api/workspace-settings', { method: 'GET' });
  if (!response.ok) {
    if (response.status === 404 || response.status === 405) throw new PermanentPointError('云端恢复点设置接口不可用。');
    throw new Error(await readApiError(response, '读取自动保存间隔失败'));
  }
  const data = await response.json().catch(() => null) as { autoSnapshotIntervalMinutes?: unknown } | null;
  assertCurrentSync(token);
  if (epoch !== settingsEpoch || settingsPush) return null;
  const minutes = data?.autoSnapshotIntervalMinutes;
  if (typeof minutes !== 'number' || !isValidAutoSnapshotIntervalMinutes(minutes)) {
    // First sync for this account: seed the cloud with this device's interval.
    if (lastCloudIntervalMinutes === null && isValidAutoSnapshotIntervalMinutes(localMinutes)) {
      void pushCloudAutoSnapshotInterval(localMinutes).catch(() => undefined);
    }
    return null;
  }
  lastCloudIntervalMinutes = minutes;
  if (localMinutes !== minutes) {
    applyingRemoteInterval = true;
    try {
      saveAutoSnapshotIntervalMinutes(minutes);
    } finally {
      applyingRemoteInterval = false;
    }
  }
  return minutes;
}

export async function pushCloudAutoSnapshotInterval(minutes: number): Promise<void> {
  if (!isValidAutoSnapshotIntervalMinutes(minutes)) return;
  if (minutes === lastCloudIntervalMinutes && pendingLocalIntervalMinutes === null) return;
  if (minutes !== pendingLocalIntervalMinutes) {
    pendingLocalIntervalMinutes = minutes;
    settingsEpoch += 1;
    try { localStorage.setItem(workspaceSnapshotStorageKey(SETTINGS_PENDING_KEY), String(minutes)); } catch { /* in memory */ }
  }
  if (settingsPush) return await settingsPush;
  const token = activeSyncToken;
  const operation = (async () => {
    let conflicts = 0;
    while (pendingLocalIntervalMinutes !== null) {
      const desired: number = pendingLocalIntervalMinutes;
      const baseline = await requestJson('/api/workspace-settings', { method: 'GET' });
      assertCurrentSync(token);
      if (!baseline.ok) throw new Error(await readApiError(baseline, '读取自动保存间隔失败'));
      if (desired !== pendingLocalIntervalMinutes) continue;
      const etag = baseline.headers.get('ETag');
      const response = await requestJson('/api/workspace-settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
        },
        body: JSON.stringify({ autoSnapshotIntervalMinutes: desired }),
      });
      assertCurrentSync(token);
      if (response.status === 412 && ++conflicts < 4) continue;
      if (!response.ok) throw new Error(await readApiError(response, '同步自动保存间隔失败'));
      conflicts = 0;
      lastCloudIntervalMinutes = desired;
      if (pendingLocalIntervalMinutes === desired) {
        pendingLocalIntervalMinutes = null;
        try { localStorage.removeItem(workspaceSnapshotStorageKey(SETTINGS_PENDING_KEY)); } catch { /* in memory */ }
      }
    }
  })();
  settingsPush = operation;
  try { await operation; } finally { if (settingsPush === operation) settingsPush = null; }
}

/**
 * Enables cloud recovery-point sync: uploads pending points, refreshes the
 * shared list, mirrors cloud points for offline use and keeps the automatic
 * snapshot interval in step across devices. Returns a cleanup function.
 */
export function startWorkspacePointCloudSync(owner: string): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const token = ++activeSyncToken;
  activeOwner = owner;
  setWorkspaceSnapshotOwner(owner);
  cachedCloudMetas = readCachedCloudMetas();
  lastCloudIntervalMinutes = null;
  pendingLocalIntervalMinutes = null;
  try {
    const desired = Number(localStorage.getItem(workspaceSnapshotStorageKey(SETTINGS_PENDING_KEY)));
    if (isValidAutoSnapshotIntervalMinutes(desired)) pendingLocalIntervalMinutes = desired;
  } catch { /* settings remain available in memory */ }
  cloudEnabled = true;
  let disposed = false;

  const kick = () => {
    if (disposed || !isOnline()) return;
    void refreshFromCloud().catch((error) => {
      console.warn('[workspace] 刷新云端恢复点失败：', error);
    });
  };
  const onOnline = () => {
    retryAttempt = 0;
    clearRetry();
    kick();
    scheduleFlush(0);
    void pullCloudAutoSnapshotInterval().catch(() => undefined);
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible' && hasPendingOutbox()) scheduleFlush(0);
  };
  const onSettings = () => {
    if (disposed || applyingRemoteInterval) return;
    void pushCloudAutoSnapshotInterval(readAutoSnapshotIntervalMinutes()).catch(() => undefined);
  };

  kick();
  emitPointsChanged();
  void pullCloudAutoSnapshotInterval().catch(() => undefined);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener(AUTO_SNAPSHOT_SETTINGS_EVENT, onSettings);
  const flushTick = window.setInterval(() => {
    if (!disposed && isOnline() && hasPendingOutbox() && !flushing) void flushOutbox();
  }, 45_000);
  const refreshTick = window.setInterval(() => {
    if (disposed || !isOnline() || document.visibilityState === 'hidden') return;
    kick();
    void pullCloudAutoSnapshotInterval().catch(() => undefined);
  }, 5 * 60_000);

  return () => {
    disposed = true;
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener(AUTO_SNAPSHOT_SETTINGS_EVENT, onSettings);
    window.clearInterval(flushTick);
    window.clearInterval(refreshTick);
    if (activeSyncToken === token) {
      activeSyncToken += 1;
      for (const controller of activeRequests) controller.abort();
      activeRequests.clear();
      cloudEnabled = false;
      activeOwner = undefined;
      setWorkspaceSnapshotOwner();
      cachedCloudMetas = [];
      settingsPush = null;
      pendingLocalIntervalMinutes = null;
      lastCloudIntervalMinutes = null;
      flushing = false;
      flushAgain = false;
      retryAttempt = 0;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      clearRetry();
      emitPointsChanged();
    }
  };
}

subscribeWorkspaceSnapshotCreation((snapshot) => {
  if (!cloudEnabled || snapshot.mirrored || snapshot.owner !== activeOwner) return;
  if (readRejected().has(snapshot.id)) return;
  const outbox = readOutbox();
  if (!outbox.uploads.includes(snapshot.id)) {
    outbox.uploads.push(snapshot.id);
    writeOutbox(outbox);
  }
  emitPointsChanged();
  scheduleFlush(500);
});
