import { boardContentIsEqual, boardIdIsValid, imageContentKey, imageIsValid, imageKeyIsValid, mergeBoardContent, parseBoard,
  type BoardContent, type BoardImage, type CloudBoard } from './model';
import { applyCloudBoard, confirmCloudBoard, fromBoardContent, getBoard, listBoardSyncEntries, setWhiteboardAccount,
  subscribeToBoards, toBoardContent, type Whiteboard } from './repository';
import { syncBackoffDelay } from '../services/syncBackoff';

type CloudVersion = NonNullable<Whiteboard['cloud']>;
type SyncState = 'syncing' | 'synced' | 'offline' | 'error';
const conflictOwners = new Set<string>();
export const whiteboardHasConflictCopy = (owner: string) => conflictOwners.has(owner);
const jobs = new Map<string, Promise<void>>();
const states = new Map<string, SyncState>();
const localChanges = new Map<string, number>();
const listeners = new Set<() => void>();
interface WhiteboardRetryState { attempts: number; nextAt: number; timer?: number }
const retries = new Map<string, WhiteboardRetryState>();
const DIRECTORY_HEARTBEAT_MS = 15_000;

export const whiteboardSyncState = (owner: string) => states.get(owner) ?? 'offline';
export function subscribeToWhiteboardSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(owner: string, state: SyncState) {
  states.set(owner, state);
  listeners.forEach((listener) => listener());
}

async function request(owner: string, path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  headers.set('X-SmartLine-Account', owner);
  if (options.body) headers.set('Content-Type', 'application/json');
  return fetch(path, {
    ...options,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
}

const directoryCacheKey = (owner: string) => `smartline.whiteboards.directory.v1.${owner}`;

interface CachedDirectory { etag: string; entries: Array<[string, string | null]> }

function readCachedDirectory(owner: string): { etag: string; entries: Map<string, string | undefined> } | null {
  try {
    const raw = localStorage.getItem(directoryCacheKey(owner));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<CachedDirectory> | null;
    if (!value || typeof value.etag !== 'string' || !value.etag || !Array.isArray(value.entries)) return null;
    const entries = new Map<string, string | undefined>();
    for (const entry of value.entries) {
      if (!Array.isArray(entry) || !boardIdIsValid(entry[0])) return null;
      entries.set(entry[0], typeof entry[1] === 'string' ? entry[1] : undefined);
    }
    return { etag: value.etag, entries };
  } catch { return null; }
}

function writeCachedDirectory(owner: string, etag: string, directory: Map<string, string | undefined>): void {
  try {
    localStorage.setItem(directoryCacheKey(owner), JSON.stringify({
      etag, entries: [...directory].map(([id, entryEtag]) => [id, entryEtag ?? null]),
    }));
  } catch { /* Storage limits only cost one unconditional directory request per sync. */ }
}

function clearCachedDirectory(owner: string): void {
  try { localStorage.removeItem(directoryCacheKey(owner)); } catch { /* Nothing cached to invalidate. */ }
}

function clearWhiteboardRetry(owner: string): void {
  const state = retries.get(owner);
  if (state?.timer !== undefined) window.clearTimeout(state.timer);
  retries.delete(owner);
}

function retryPending(owner: string): boolean {
  const state = retries.get(owner);
  return Boolean(state) && Date.now() < state!.nextAt;
}

/** Exponential backoff with jitter for directory or board request failures. */
function scheduleWhiteboardRetry(owner: string): void {
  if (!navigator.onLine) { clearWhiteboardRetry(owner); return; }
  const state = retries.get(owner) ?? { attempts: 0, nextAt: 0 };
  if (state.timer !== undefined) window.clearTimeout(state.timer);
  const delay = syncBackoffDelay(state.attempts);
  state.attempts += 1;
  state.nextAt = Date.now() + delay;
  state.timer = window.setTimeout(() => {
    state.timer = undefined;
    if (navigator.onLine && Date.now() >= state.nextAt && !jobs.has(owner)) void syncWhiteboards(owner);
  }, delay);
  retries.set(owner, state);
}

async function getCloudDirectory(owner: string): Promise<Map<string, string | undefined>> {
  const cached = readCachedDirectory(owner);
  const directory = new Map<string, string | undefined>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let etag: string | undefined;
  do {
    const headers = !cursor && cached ? { 'If-None-Match': cached.etag } : undefined;
    const response = await request(owner, `/api/whiteboards${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { headers });
    if (!cursor && cached && response.status === 304) return cached.entries;
    if (!response.ok) throw new Error(`白板目录同步失败（${response.status}）。`);
    if (!cursor) etag = response.headers.get('ETag') ?? undefined;
    const page = await response.json() as { entries?: unknown; cursor?: unknown };
    if (!Array.isArray(page.entries)) throw new Error('云端白板目录格式无效。');
    for (const entry of page.entries) {
      if (!boardIdIsValid(entry?.id)) throw new Error('云端白板目录格式无效。');
      directory.set(entry.id, typeof entry.etag === 'string' ? entry.etag : undefined);
    }
    cursor = typeof page.cursor === 'string' ? page.cursor : undefined;
    if (cursor && cursors.has(cursor)) throw new Error('云端白板目录未能读取完整。');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (etag) writeCachedDirectory(owner, etag, directory);
  else clearCachedDirectory(owner);
  return directory;
}

async function getCloudBoard(owner: string, id: string, previous?: CloudVersion): Promise<CloudVersion | null> {
  const response = await request(owner, `/api/whiteboards/${id}`, {
    headers: previous ? { 'If-None-Match': previous.etag } : undefined,
  });
  if (response.status === 304 && previous) return previous;
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`白板下载失败（${response.status}）。`);
  const etag = response.headers.get('ETag');
  const base = parseBoard(await response.json(), imageKeyIsValid);
  if (!base || base.id !== id || !etag) throw new Error('云端白板格式无效。');
  return { etag, base };
}

async function packBoard(board: BoardContent): Promise<{ cloud: CloudBoard; images: Map<string, BoardImage> }> {
  const images = new Map<string, BoardImage>();
  const files = Object.fromEntries(await Promise.all(Object.entries(board.files).map(async ([id, image]) => {
    if (!imageIsValid(image) || image.id !== id) throw new Error('白板包含无法同步的图片格式。');
    const key = await imageContentKey(image);
    images.set(key, image);
    return [id, key];
  })));
  return { cloud: { ...board, files }, images };
}

async function unpackBoard(owner: string, cloud: CloudBoard, localImages: Map<string, BoardImage>): Promise<Whiteboard> {
  const files = Object.fromEntries(await Promise.all(Object.entries(cloud.files).map(async ([id, key]) => {
    let image = localImages.get(key);
    if (!image) {
      const response = await request(owner, `/api/whiteboard-images/${key}`);
      if (!response.ok) throw new Error(`白板图片下载失败（${response.status}）。`);
      const value: unknown = await response.json();
      if (!imageIsValid(value) || await imageContentKey(value) !== key) throw new Error('白板图片内容不完整。');
      image = value;
    }
    if (image.id !== id) throw new Error('白板图片引用不一致。');
    return [id, image];
  })));
  return fromBoardContent({ ...cloud, files });
}

async function pushBoard(owner: string, packed: Awaited<ReturnType<typeof packBoard>>,
  revision: string | undefined, previous?: CloudVersion) {
  const existingKeys = new Set(Object.values(previous?.base.files ?? {}));
  for (const [key, image] of packed.images) {
    if (existingKeys.has(key)) continue;
    const response = await request(owner, `/api/whiteboard-images/${key}`, { method: 'PUT', body: JSON.stringify(image) });
    if (!response.ok) throw new Error(`白板图片上传失败（${response.status}）。`);
  }
  const response = await request(owner, `/api/whiteboards/${packed.cloud.id}`, {
    method: 'PUT',
    headers: previous ? { 'If-Match': previous.etag } : { 'If-None-Match': '*' },
    body: JSON.stringify(packed.cloud),
  });
  if (response.status === 409) throw new Error('白板已在另一台设备更新，稍后会自动合并。');
  const etag = response.headers.get('ETag');
  if (!response.ok || !etag) throw new Error(`白板上传失败（${response.status}）。`);
  await confirmCloudBoard(owner, packed.cloud.id, previous?.etag, { etag, base: packed.cloud, confirmedRevision: revision });
}

async function syncBoard(owner: string, id: string, listedEtag?: string): Promise<void> {
  let local = await getBoard(id, owner);
  if (listedEtag && listedEtag === local?.cloud?.etag && local.revision
    && local.cloud.confirmedRevision === local.revision) return;
  let remote = await getCloudBoard(owner, id, local?.cloud);
  if (!local && !remote) return;
  if (!local && remote) {
    const board = await unpackBoard(owner, remote.base, new Map());
    await applyCloudBoard(owner, null, board, remote, false, true);
    return;
  }
  if (!local) return;
  if (remote && remote.etag === local.cloud?.etag && local.revision
    && local.cloud.confirmedRevision === local.revision) return;
  let packed = await packBoard(toBoardContent(local));
  if (remote && local.cloud?.etag !== remote.etag) {
    const same = boardContentIsEqual(packed.cloud, remote.base);
    if (same) {
      await confirmCloudBoard(owner, id, local.cloud?.etag, { ...remote, confirmedRevision: local.revision });
      return;
    }
    const merge = local.cloud
      ? mergeBoardContent(local.cloud.base, packed.cloud, remote.base)
      : { board: remote.base, conflict: true };
    const board = await unpackBoard(owner, merge.board, packed.images);
    if (!await applyCloudBoard(owner, local, board, remote, merge.conflict, boardContentIsEqual(merge.board, remote.base))) return;
    local = await getBoard(id, owner);
    if (!local) return;
    packed = await packBoard(toBoardContent(local));
    remote = local.cloud ?? null;
  }
  if (!remote || !boardContentIsEqual(packed.cloud, remote.base)) {
    await pushBoard(owner, packed, local.revision, remote ?? undefined);
  } else if (remote.confirmedRevision !== local.revision) {
    await confirmCloudBoard(owner, id, remote.etag, { ...remote, confirmedRevision: local.revision });
  }
}

export function syncWhiteboards(owner: string): Promise<void> {
  const existing = jobs.get(owner);
  if (existing) return existing;
  if (!navigator.onLine) {
    clearWhiteboardRetry(owner);
    publish(owner, 'offline');
    return Promise.resolve();
  }
  const localChange = localChanges.get(owner);
  publish(owner, 'syncing');
  const work = (async () => {
    const [local, remote] = await Promise.all([listBoardSyncEntries(owner), getCloudDirectory(owner)]);
    const ids = new Set([...remote.keys(), ...local.map(({ id }) => id)]);
    for (const { id, confirmedEtag } of local) {
      if (confirmedEtag && confirmedEtag === remote.get(id)) ids.delete(id);
    }
    const changed = [...ids];
    let failed = false;
    for (let offset = 0; offset < changed.length; offset += 4) {
      const batch = await Promise.allSettled(changed.slice(offset, offset + 4).map((id) => syncBoard(owner, id, remote.get(id))));
      failed ||= batch.some(({ status }) => status === 'rejected');
    }
    const latest = changed.length ? await listBoardSyncEntries(owner) : local;
    if (latest.some(({ conflictAt }) => conflictAt)) conflictOwners.add(owner);
    else conflictOwners.delete(owner);
    const pending = localChange !== localChanges.get(owner) || latest.some(({ confirmedEtag }) => !confirmedEtag);
    if (!navigator.onLine) {
      clearWhiteboardRetry(owner);
      publish(owner, 'offline');
    } else if (failed) {
      publish(owner, 'error');
      scheduleWhiteboardRetry(owner);
    } else {
      clearWhiteboardRetry(owner);
      publish(owner, pending ? 'syncing' : 'synced');
    }
  })().catch(() => {
    if (navigator.onLine) {
      publish(owner, 'error');
      scheduleWhiteboardRetry(owner);
    } else {
      clearWhiteboardRetry(owner);
      publish(owner, 'offline');
    }
  }).finally(() => jobs.delete(owner));
  jobs.set(owner, work);
  return work;
}

export function startWhiteboardSync(owner?: string): () => void {
  setWhiteboardAccount(owner);
  if (!owner) return () => undefined;
  let timeout: number | undefined;
  let stopped = false;
  const sync = () => { if (!stopped) void syncWhiteboards(owner); };
  const retryNow = () => {
    if (stopped) return;
    if (!navigator.onLine) { clearWhiteboardRetry(owner); publish(owner, 'offline'); return; }
    clearWhiteboardRetry(owner);
    sync();
  };
  const onLocal = subscribeToBoards((source) => {
    if (source !== 'local') return;
    localChanges.set(owner, (localChanges.get(owner) ?? 0) + 1);
    clearWhiteboardRetry(owner);
    publish(owner, navigator.onLine ? 'syncing' : 'offline');
    window.clearTimeout(timeout);
    timeout = window.setTimeout(() => {
      const inFlight = jobs.get(owner);
      if (inFlight) void inFlight.then(() => { if (!stopped) sync(); });
      else sync();
    }, 500);
  });
  // The heartbeat still revalidates the directory, but it respects the retry
  // backoff instead of hammering a failing endpoint every few seconds.
  const onHeartbeat = () => {
    if (document.visibilityState !== 'visible' || retryPending(owner)) return;
    sync();
  };
  const offline = () => { clearWhiteboardRetry(owner); publish(owner, 'offline'); };
  const interval = window.setInterval(onHeartbeat, DIRECTORY_HEARTBEAT_MS);
  window.addEventListener('online', retryNow);
  window.addEventListener('offline', offline);
  document.addEventListener('visibilitychange', onHeartbeat);
  sync();
  return () => {
    stopped = true;
    setWhiteboardAccount(undefined);
    onLocal();
    window.clearTimeout(timeout);
    window.clearInterval(interval);
    clearWhiteboardRetry(owner);
    window.removeEventListener('online', retryNow);
    window.removeEventListener('offline', offline);
    document.removeEventListener('visibilitychange', onHeartbeat);
  };
}
