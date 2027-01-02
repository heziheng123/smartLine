import { boardContentIsEqual, boardIdIsValid, explainBoardInvalid, explainImageInvalid, imageContentKey, imageIsValid,
  imageKeyIsValid, mergeBoardContent, parseBoard, type BoardContent, type BoardImage, type CloudBoard } from './model';
import { applyCloudBoard, confirmCloudBoard, fromBoardContent, getBoard, listBoardSyncEntries, setWhiteboardAccount,
  subscribeToBoards, toBoardContent, type Whiteboard } from './repository';
import { fetchWithTimeout } from './platform';
import { subscribeToWhiteboardEvents, syncOriginToken } from './realtime';
import { syncBackoffDelay } from '../services/syncBackoff';

type CloudVersion = NonNullable<Whiteboard['cloud']>;
type SyncState = 'syncing' | 'synced' | 'offline' | 'error';
const conflictOwners = new Set<string>();
export const whiteboardHasConflictCopy = (owner: string) => conflictOwners.has(owner);
const jobs = new Map<string, Promise<void>>();
const jobStartedAt = new Map<string, number>();
const states = new Map<string, SyncState>();
const localChanges = new Map<string, number>();
const listeners = new Set<() => void>();
interface WhiteboardRetryState { attempts: number; nextAt: number; timer?: number }
const retries = new Map<string, WhiteboardRetryState>();
const DIRECTORY_HEARTBEAT_MS = 15_000;

// Deadlines are generous on purpose: tablets and phones decode base64 images on
// slow Wi-Fi, and a single image may legitimately take far longer than a JSON poll.
const DIRECTORY_TIMEOUT_MS = 10_000;
const BOARD_DOWNLOAD_TIMEOUT_MS = 15_000;
const BOARD_UPLOAD_TIMEOUT_MS = 15_000;
const IMAGE_TIMEOUT_MS = 30_000;
const BOARD_CONCURRENCY = 2;
const IMAGE_ATTEMPTS = 2;
// A suspended tablet tab can leave an awaited IDB transaction or fetch pending
// forever; after this long a fresh sync run is allowed to start.
const SYNC_WATCHDOG_MS = 60_000;

export type WhiteboardSyncStage = 'directory' | 'board-download' | 'board-upload' | 'image-download' | 'image-upload' | 'local-write' | 'unknown';

export interface WhiteboardSyncDiagnostic {
  stage: WhiteboardSyncStage;
  message: string;
  boardId?: string;
  imageKey?: string;
  status?: number;
  at: number;
}

const diagnostics = new Map<string, WhiteboardSyncDiagnostic>();

/** Last failure reason for an account, cleared once a sync run succeeds. */
export const whiteboardSyncDiagnostic = (owner: string): WhiteboardSyncDiagnostic | null => diagnostics.get(owner) ?? null;

export class WhiteboardSyncError extends Error {
  readonly stage: WhiteboardSyncStage;
  readonly boardId?: string;
  readonly imageKey?: string;
  readonly status?: number;

  constructor(stage: WhiteboardSyncStage, message: string, detail: { boardId?: string; imageKey?: string; status?: number } = {}) {
    super(message);
    this.name = 'WhiteboardSyncError';
    this.stage = stage;
    this.boardId = detail.boardId;
    this.imageKey = detail.imageKey;
    this.status = detail.status;
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '未知错误';
}

function recordDiagnostic(owner: string, error: unknown, fallbackStage: WhiteboardSyncStage): WhiteboardSyncDiagnostic {
  const diagnostic: WhiteboardSyncDiagnostic = error instanceof WhiteboardSyncError
    ? { stage: error.stage, message: error.message, boardId: error.boardId, imageKey: error.imageKey, status: error.status, at: Date.now() }
    : { stage: fallbackStage, message: messageOf(error), at: Date.now() };
  diagnostics.set(owner, diagnostic);
  // Visible in the console so a tablet can be diagnosed without a debugger.
  console.warn('[白板同步失败]', JSON.stringify(diagnostic));
  return diagnostic;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads the server's explanation from a failed response (`{ error, detail }`) for diagnostics. */
async function responseDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      const value = JSON.parse(text) as { error?: unknown; detail?: unknown };
      const parts = [value.error, value.detail].filter((part): part is string => typeof part === 'string' && Boolean(part));
      if (parts.length) return parts.join(' | ').slice(0, 180);
    } catch { /* Fall back to raw text. */ }
    return text.slice(0, 180);
  } catch {
    return '';
  }
}

/** Cloudflare or intermediate proxies may hand back weak ETags; stored entity tags are strong. */
function normalizeEtag(etag: string | null | undefined): string | undefined {
  if (!etag) return undefined;
  const trimmed = etag.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('W/') ? trimmed.slice(2) : trimmed;
}

function failed(label: string, status: number, detail: string): string {
  return detail ? `${label}（${status}）：${detail}` : `${label}（${status}）。`;
}

export const whiteboardSyncState = (owner: string) => states.get(owner) ?? 'offline';
export function subscribeToWhiteboardSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(owner: string, state: SyncState) {
  states.set(owner, state);
  listeners.forEach((listener) => listener());
}

async function request(owner: string, path: string, options: RequestInit = {}, timeoutMs = DIRECTORY_TIMEOUT_MS) {
  const headers = new Headers(options.headers);
  headers.set('X-SmartLine-Account', owner);
  if (options.body) headers.set('Content-Type', 'application/json');
  // Echoed back in the change broadcast so this tab ignores its own write.
  if (options.method === 'PUT') headers.set('X-SmartLine-Sync-Origin', syncOriginToken());
  // Not `AbortSignal.timeout`: Safari < 16 has no such static method and would
  // throw before the request is even sent.
  return fetchWithTimeout(path, {
    ...options,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  }, timeoutMs);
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
  const delayMs = syncBackoffDelay(state.attempts);
  state.attempts += 1;
  state.nextAt = Date.now() + delayMs;
  state.timer = window.setTimeout(() => {
    state.timer = undefined;
    if (navigator.onLine && Date.now() >= state.nextAt && !jobs.has(owner)) void syncWhiteboards(owner);
  }, delayMs);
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
    let response: Response;
    try {
      response = await request(owner, `/api/whiteboards${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { headers });
    } catch (error) {
      throw new WhiteboardSyncError('directory', `无法连接白板服务：${messageOf(error)}`);
    }
    if (!cursor && cached && response.status === 304) return cached.entries;
    if (!response.ok) {
      const detail = await responseDetail(response);
      throw new WhiteboardSyncError('directory', failed('白板目录同步失败', response.status, detail), { status: response.status });
    }
    if (!cursor) etag = normalizeEtag(response.headers.get('ETag'));
    const page = await response.json() as { entries?: unknown; cursor?: unknown };
    if (!Array.isArray(page.entries)) throw new WhiteboardSyncError('directory', '云端白板目录格式无效。');
    for (const entry of page.entries) {
      if (!boardIdIsValid(entry?.id)) throw new WhiteboardSyncError('directory', '云端白板目录格式无效。');
      directory.set(entry.id, typeof entry.etag === 'string' ? entry.etag : undefined);
    }
    cursor = typeof page.cursor === 'string' ? page.cursor : undefined;
    if (cursor && cursors.has(cursor)) throw new WhiteboardSyncError('directory', '云端白板目录未能读取完整。');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (etag) writeCachedDirectory(owner, etag, directory);
  else clearCachedDirectory(owner);
  return directory;
}

async function getCloudBoard(owner: string, id: string, previous?: CloudVersion): Promise<CloudVersion | null> {
  let response: Response;
  try {
    response = await request(owner, `/api/whiteboards/${id}`, {
      headers: previous ? { 'If-None-Match': previous.etag } : undefined,
    }, BOARD_DOWNLOAD_TIMEOUT_MS);
  } catch (error) {
    throw new WhiteboardSyncError('board-download', `白板下载失败：${messageOf(error)}`, { boardId: id });
  }
  if (response.status === 304 && previous) return previous;
  if (response.status === 404) return null;
  if (!response.ok) {
    const detail = await responseDetail(response);
    throw new WhiteboardSyncError('board-download', failed('白板下载失败', response.status, detail), { boardId: id, status: response.status });
  }
  const etag = normalizeEtag(response.headers.get('ETag'));
  const payload: unknown = await response.json();
  const base = parseBoard(payload, imageKeyIsValid);
  if (!base || base.id !== id || !etag) {
    const reason = base ? `返回的 id ${String(base.id).slice(0, 60)} 与请求的 ${id.slice(0, 60)} 不一致` : explainBoardInvalid(payload, imageKeyIsValid) ?? '格式无效';
    throw new WhiteboardSyncError('board-download', `云端白板格式无效：${reason}。`, { boardId: id });
  }
  return { etag, base };
}

async function packBoard(board: BoardContent, boardId: string): Promise<{ cloud: CloudBoard; images: Map<string, BoardImage> }> {
  const images = new Map<string, BoardImage>();
  const files = Object.fromEntries(await Promise.all(Object.entries(board.files).map(async ([id, image]) => {
    const invalidImage = explainImageInvalid(image);
    if (invalidImage) throw new WhiteboardSyncError('board-upload', `白板包含无法同步的图片：${invalidImage}。`, { boardId });
    if (image.id !== id) throw new WhiteboardSyncError('board-upload', `白板图片引用不一致：${id.slice(0, 40)} ≠ ${image.id.slice(0, 40)}。`, { boardId });
    const key = await imageContentKey(image);
    images.set(key, image);
    return [id, key];
  })));
  const cloud: CloudBoard = { ...board, files };
  // Validate locally before uploading so a rejected document reports which rule it broke.
  const invalidBoard = explainBoardInvalid(cloud, imageKeyIsValid);
  if (invalidBoard) throw new WhiteboardSyncError('board-upload', `白板内容不符合云端格式：${invalidBoard}。`, { boardId });
  return { cloud, images };
}

/**
 * Image transfers get a longer deadline than metadata, one retry on transient
 * failures, and their own failure stage so a single slow picture is identifiable.
 */
async function imageRequest(owner: string, path: string, init: RequestInit, context: {
  stage: 'image-download' | 'image-upload'; boardId: string; imageKey: string;
}): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < IMAGE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await delay(600);
    try {
      const response = await request(owner, path, init, IMAGE_TIMEOUT_MS);
      if (attempt + 1 < IMAGE_ATTEMPTS && (response.status === 408 || response.status === 429 || response.status >= 500)) continue;
      return response;
    } catch (error) {
      lastError = error;
    }
  }
  const label = context.stage === 'image-download' ? '白板图片下载失败' : '白板图片上传失败';
  throw new WhiteboardSyncError(context.stage, `${label}：${messageOf(lastError)}`, context);
}

async function unpackBoard(owner: string, cloud: CloudBoard, localImages: Map<string, BoardImage>): Promise<Whiteboard> {
  const boardId = cloud.id;
  const files = Object.fromEntries(await Promise.all(Object.entries(cloud.files).map(async ([id, key]) => {
    let image = localImages.get(key);
    if (!image) {
      const context = { stage: 'image-download' as const, boardId, imageKey: key };
      const response = await imageRequest(owner, `/api/whiteboard-images/${key}`, {}, context);
      if (!response.ok) {
        const detail = await responseDetail(response);
        throw new WhiteboardSyncError('image-download', failed('白板图片下载失败', response.status, detail), { boardId, imageKey: key, status: response.status });
      }
      const value: unknown = await response.json();
      if (!imageIsValid(value) || await imageContentKey(value) !== key) {
        throw new WhiteboardSyncError('image-download', '白板图片内容不完整。', { boardId, imageKey: key });
      }
      image = value;
    }
    if (image.id !== id) throw new WhiteboardSyncError('image-download', '白板图片引用不一致。', { boardId, imageKey: key });
    return [id, image];
  })));
  return fromBoardContent({ ...cloud, files });
}

async function pushBoard(owner: string, packed: Awaited<ReturnType<typeof packBoard>>,
  revision: string | undefined, previous?: CloudVersion) {
  const boardId = packed.cloud.id;
  const existingKeys = new Set(Object.values(previous?.base.files ?? {}));
  for (const [key, image] of packed.images) {
    if (existingKeys.has(key)) continue;
    const context = { stage: 'image-upload' as const, boardId, imageKey: key };
    const response = await imageRequest(owner, `/api/whiteboard-images/${key}`, { method: 'PUT', body: JSON.stringify(image) }, context);
    if (!response.ok) {
      const detail = await responseDetail(response);
      throw new WhiteboardSyncError('image-upload', failed('白板图片上传失败', response.status, detail), { boardId, imageKey: key, status: response.status });
    }
  }
  let response: Response;
  try {
    response = await request(owner, `/api/whiteboards/${boardId}`, {
      method: 'PUT',
      headers: previous ? { 'If-Match': previous.etag } : { 'If-None-Match': '*' },
      body: JSON.stringify(packed.cloud),
    }, BOARD_UPLOAD_TIMEOUT_MS);
  } catch (error) {
    throw new WhiteboardSyncError('board-upload', `白板上传失败：${messageOf(error)}`, { boardId });
  }
  if (response.status === 409) throw new WhiteboardSyncError('board-upload', '白板已在另一台设备更新，稍后会自动合并。', { boardId, status: 409 });
  const etag = normalizeEtag(response.headers.get('ETag'));
  if (!response.ok || !etag) {
    const detail = response.ok ? `响应缺少 ETag` : await responseDetail(response);
    throw new WhiteboardSyncError('board-upload', failed('白板上传失败', response.status, detail), { boardId, status: response.status });
  }
  await localWrite(boardId, () => confirmCloudBoard(owner, boardId, previous?.etag, { etag, base: packed.cloud, confirmedRevision: revision }));
}

/** Wraps local IndexedDB failures so they are reported as storage problems, not network ones. */
async function localWrite<T>(boardId: string | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WhiteboardSyncError) throw error;
    throw new WhiteboardSyncError('local-write', `本机白板存储失败：${messageOf(error)}`, { boardId });
  }
}

async function syncBoard(owner: string, id: string, listedEtag?: string): Promise<void> {
  try {
    await syncBoardContent(owner, id, listedEtag);
  } catch (error) {
    if (error instanceof WhiteboardSyncError) throw error;
    throw new WhiteboardSyncError('board-download', messageOf(error), { boardId: id });
  }
}

async function syncBoardContent(owner: string, id: string, listedEtag?: string): Promise<void> {
  let local = await localWrite(id, () => getBoard(id, owner));
  if (listedEtag && listedEtag === local?.cloud?.etag && local.revision
    && local.cloud.confirmedRevision === local.revision) return;
  let remote = await getCloudBoard(owner, id, local?.cloud);
  if (!local && !remote) return;
  if (!local && remote) {
    const cloud = remote;
    const board = await unpackBoard(owner, cloud.base, new Map());
    await localWrite(id, () => applyCloudBoard(owner, null, board, cloud, false, true));
    return;
  }
  if (!local) return;
  if (remote && remote.etag === local.cloud?.etag && local.revision
    && local.cloud.confirmedRevision === local.revision) return;
  let packed = await packBoard(toBoardContent(local), id);
  if (remote && local.cloud?.etag !== remote.etag) {
    const observed = local;
    const cloud = remote;
    const same = boardContentIsEqual(packed.cloud, cloud.base);
    if (same) {
      const confirmed = { ...cloud, confirmedRevision: observed.revision };
      const previousEtag = observed.cloud?.etag;
      await localWrite(id, () => confirmCloudBoard(owner, id, previousEtag, confirmed));
      return;
    }
    const merge = observed.cloud
      ? mergeBoardContent(observed.cloud.base, packed.cloud, cloud.base)
      : { board: cloud.base, conflict: true };
    const board = await unpackBoard(owner, merge.board, packed.images);
    const applied = await localWrite(id, () => applyCloudBoard(owner, observed, board, cloud, merge.conflict, boardContentIsEqual(merge.board, cloud.base)));
    if (!applied) return;
    local = await localWrite(id, () => getBoard(id, owner));
    if (!local) return;
    packed = await packBoard(toBoardContent(local), id);
    remote = local.cloud ?? null;
  }
  if (!remote || !boardContentIsEqual(packed.cloud, remote.base)) {
    await pushBoard(owner, packed, local.revision, remote ?? undefined);
  } else if (remote.confirmedRevision !== local.revision) {
    const confirmed = { ...remote, confirmedRevision: local.revision };
    const etag = remote.etag;
    await localWrite(id, () => confirmCloudBoard(owner, id, etag, confirmed));
  }
}

export function syncWhiteboards(owner: string): Promise<void> {
  const existing = jobs.get(owner);
  if (existing && Date.now() - (jobStartedAt.get(owner) ?? 0) < SYNC_WATCHDOG_MS) return existing;
  if (!navigator.onLine) {
    clearWhiteboardRetry(owner);
    publish(owner, 'offline');
    return Promise.resolve();
  }
  const localChange = localChanges.get(owner);
  publish(owner, 'syncing');
  const work = (async () => {
    const [local, remote] = await Promise.all([
      listBoardSyncEntries(owner).catch((error) => {
        throw new WhiteboardSyncError('local-write', `读取本机白板失败：${messageOf(error)}`);
      }),
      getCloudDirectory(owner),
    ]);
    const ids = new Set([...remote.keys(), ...local.map(({ id }) => id)]);
    for (const { id, confirmedEtag } of local) {
      if (confirmedEtag && confirmedEtag === remote.get(id)) ids.delete(id);
    }
    const changed = [...ids];
    let failed = false;
    let failure: unknown;
    let next = 0;
    const worker = async () => {
      while (next < changed.length) {
        const id = changed[next]!;
        next += 1;
        try {
          await syncBoard(owner, id, remote.get(id));
        } catch (error) {
          failed = true;
          failure ??= error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BOARD_CONCURRENCY, changed.length) }, () => worker()));
    const latest = changed.length ? await listBoardSyncEntries(owner) : local;
    if (latest.some(({ conflictAt }) => conflictAt)) conflictOwners.add(owner);
    else conflictOwners.delete(owner);
    const pending = localChange !== localChanges.get(owner) || latest.some(({ confirmedEtag }) => !confirmedEtag);
    if (!navigator.onLine) {
      clearWhiteboardRetry(owner);
      publish(owner, 'offline');
    } else if (failed) {
      recordDiagnostic(owner, failure, 'board-download');
      publish(owner, 'error');
      scheduleWhiteboardRetry(owner);
    } else {
      diagnostics.delete(owner);
      clearWhiteboardRetry(owner);
      publish(owner, pending ? 'syncing' : 'synced');
    }
  })().catch((error) => {
    if (navigator.onLine) {
      recordDiagnostic(owner, error, 'directory');
      publish(owner, 'error');
      scheduleWhiteboardRetry(owner);
    } else {
      clearWhiteboardRetry(owner);
      publish(owner, 'offline');
    }
  }).finally(() => {
    if (jobs.get(owner) === work) {
      jobs.delete(owner);
      jobStartedAt.delete(owner);
    }
  });
  jobs.set(owner, work);
  jobStartedAt.set(owner, Date.now());
  return work;
}

export function startWhiteboardSync(owner?: string): () => void {
  setWhiteboardAccount(owner);
  if (!owner) return () => undefined;
  let timeout: number | undefined;
  let remoteTimeout: number | undefined;
  let stopped = false;
  const sync = () => { if (!stopped) void syncWhiteboards(owner); };
  const retryNow = () => {
    if (stopped) return;
    if (!navigator.onLine) { clearWhiteboardRetry(owner); publish(owner, 'offline'); return; }
    clearWhiteboardRetry(owner);
    sync();
  };
  // A remote write may land while a sync pass is already in flight (that pass
  // read the directory before the write), so chain one more pass afterwards.
  const syncSoon = (delayMs: number) => {
    if (stopped) return;
    if (!navigator.onLine) { clearWhiteboardRetry(owner); publish(owner, 'offline'); return; }
    clearWhiteboardRetry(owner);
    window.clearTimeout(remoteTimeout);
    remoteTimeout = window.setTimeout(() => {
      const inFlight = jobs.get(owner);
      if (inFlight) void inFlight.then(() => { if (!stopped) sync(); });
      else sync();
    }, delayMs);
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
  // Other devices announce saves over the realtime room; pull right away instead
  // of waiting for the next heartbeat. Bursts of saves are coalesced.
  const stopRealtime = subscribeToWhiteboardEvents(owner, {
    onRemoteChange: () => syncSoon(150),
    onReconnect: () => syncSoon(0),
  });
  sync();
  return () => {
    stopped = true;
    stopRealtime();
    setWhiteboardAccount(undefined);
    onLocal();
    window.clearTimeout(timeout);
    window.clearTimeout(remoteTimeout);
    window.clearInterval(interval);
    clearWhiteboardRetry(owner);
    window.removeEventListener('online', retryNow);
    window.removeEventListener('offline', offline);
    document.removeEventListener('visibilitychange', onHeartbeat);
  };
}
