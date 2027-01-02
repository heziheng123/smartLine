import localforage from 'localforage';
import type { ExcalidrawInitialDataState } from '@excalidraw/excalidraw/types';
import { boardContentIsEqual, boardIdIsValid, imageIsValid, mergeBoardContent, parseBoard, type BoardContent, type BoardManagement, type CloudBoard } from './model';

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: number;
  management?: BoardManagement;
  revision?: string;
}

export interface Whiteboard extends BoardSummary {
  scene: ExcalidrawInitialDataState;
  ownerId?: string;
  cloud?: { etag: string; base: CloudBoard; confirmedRevision?: string };
}

const databaseName = 'smart-line-whiteboards';
const storeName = 'boards';
const directoryName = 'directory';
type DirectoryEntry = BoardSummary & { ownerId?: string; confirmedEtag?: string };

function directoryEntry(board: Whiteboard): DirectoryEntry {
  const { id, title, updatedAt, management, ownerId, revision, cloud } = board;
  return { id, title, updatedAt, management, ownerId, revision,
    confirmedEtag: revision && cloud?.confirmedRevision === revision ? cloud.etag : undefined };
}

let databaseConnection: Promise<IDBDatabase> | undefined;

function createDirectory(db: IDBDatabase, transaction: IDBTransaction): void {
  if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
  const directory = db.createObjectStore(directoryName);
  const scan = transaction.objectStore(storeName).openCursor();
  scan.onsuccess = () => {
    const cursor = scan.result;
    if (!cursor) return;
    if (boardIdIsValid(cursor.primaryKey)) {
      const board = cursor.value as Whiteboard;
      if (board?.id === cursor.primaryKey && board.scene) directory.put(directoryEntry(board), board.id);
    }
    cursor.continue();
  };
}

function openDirectory(): Promise<IDBDatabase> {
  databaseConnection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const connect = (db: IDBDatabase) => {
      db.onversionchange = () => { db.close(); databaseConnection = undefined; };
      db.onclose = () => { databaseConnection = undefined; };
      resolve(db);
    };
    const open = indexedDB.open(databaseName);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => createDirectory(open.result, open.transaction!);
    open.onsuccess = () => {
      const db = open.result;
      if (db.objectStoreNames.contains(directoryName)) {
        connect(db);
        return;
      }
      const version = db.version + 1;
      db.close();
      const upgrade = indexedDB.open(databaseName, version);
      let blocked = false;
      upgrade.onerror = () => reject(upgrade.error);
      upgrade.onblocked = () => {
        blocked = true;
        reject(new Error('请关闭其他打开 SmartLine 的标签页，再重试白板存储升级。'));
      };
      upgrade.onsuccess = () => {
        if (blocked) upgrade.result.close();
        else connect(upgrade.result);
      };
      upgrade.onupgradeneeded = () => createDirectory(upgrade.result, upgrade.transaction!);
    };
  }).catch((error) => { databaseConnection = undefined; throw error; });
  return databaseConnection;
}

async function whiteboardTransaction<T>(stores: string[], mode: IDBTransactionMode,
  run: (transaction: IDBTransaction, result: (value: T) => void) => void): Promise<T> {
  const db = await openDirectory();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(stores, mode);
    let value: T;
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = () => reject(transaction.error ?? new Error('白板存储操作已中止。'));
    try {
      run(transaction, (result) => { value = result; });
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

function readBoard(id: string): Promise<Whiteboard | null> {
  return whiteboardTransaction<Whiteboard | null>([storeName], 'readonly', (transaction, result) => {
    const request = transaction.objectStore(storeName).get(id);
    request.onsuccess = () => result((request.result as Whiteboard | undefined) ?? null);
  });
}

function writeBoards(boards: Whiteboard[], add = false): Promise<void> {
  return whiteboardTransaction<void>([directoryName, storeName], 'readwrite', (transaction) => {
    const store = transaction.objectStore(storeName);
    const directory = transaction.objectStore(directoryName);
    for (const board of boards) {
      if (add) store.add(board, board.id);
      else store.put(board, board.id);
      directory.put(directoryEntry(board), board.id);
    }
  });
}

const historyStorage = localforage.createInstance({ name: 'smart-line-whiteboard-history', storeName: 'versions',
  driver: localforage.INDEXEDDB });
const recentBoardKey = 'smart-line-recent-whiteboard';
let writes: Promise<unknown> = Promise.resolve();
let account: string | undefined;
const listeners = new Set<(source: 'local' | 'cloud') => void>();
const lastAutoAttempt = new Map<string, number>();

export function setWhiteboardAccount(userId: string | undefined): void { account = userId; }

export function subscribeToBoards(listener: (source: 'local' | 'cloud') => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function write<T>(operation: () => Promise<T>, source: 'local' | 'cloud' = 'local'): Promise<T> {
  const work = writes.then(() => typeof navigator !== 'undefined' && navigator.locks
    ? navigator.locks.request('smart-line-whiteboards', operation)
    : operation());
  writes = work.catch(() => undefined);
  void work.then(() => listeners.forEach((listener) => listener(source)), () => undefined);
  return work;
}

export function boardIsOpenable(board: BoardSummary): boolean {
  return !board.management?.archived && !board.management?.trashedAt && !board.management?.template;
}

export function toBoardContent(board: Whiteboard): BoardContent {
  const { id, title, updatedAt, scene, management } = board;
  const { viewBackgroundColor, gridSize, gridStep, gridModeEnabled } = scene.appState ?? {};
  const settings = Object.fromEntries(Object.entries({ viewBackgroundColor, gridSize, gridStep, gridModeEnabled })
    .filter(([, value]) => value !== undefined));
  return {
    id, title, updatedAt, settings, management: management ?? {},
    elements: (scene.elements ?? []).filter((element) => !element.isDeleted) as BoardContent['elements'],
    files: Object.fromEntries(Object.entries(scene.files ?? {}).map(([key, { id: fileId, mimeType, created, dataURL }]) =>
      [key, { id: fileId, mimeType, created, dataURL }])),
  };
}

export function fromBoardContent(content: BoardContent): Whiteboard {
  const { id, title, updatedAt, elements, settings, files, management } = content;
  return { id, title, updatedAt, management, scene: {
    elements: elements as unknown as ExcalidrawInitialDataState['elements'],
    appState: settings,
    files: files as ExcalidrawInitialDataState['files'],
  } };
}

const accessible = (board: { ownerId?: string }, owner: string | undefined) => !board.ownerId || board.ownerId === owner;

function makeCopy(board: Whiteboard, id = crypto.randomUUID() as string): Whiteboard {
  return { ...board, id, title: `${board.title.slice(0, 105)}（冲突副本）`, cloud: undefined, management: { conflictAt: Date.now() },
    updatedAt: Date.now(), revision: crypto.randomUUID() };
}

export function saveBoard(board: Whiteboard, base?: Whiteboard, owner = account): Promise<Whiteboard> {
  return write(async () => {
    const current = await readBoard(board.id);
    if (current && !accessible(current, owner)) throw new Error('白板属于另一个账号。');
    let next: Whiteboard = { ...board, ownerId: owner ?? current?.ownerId, cloud: current?.cloud, revision: crypto.randomUUID() };
    const staged: Whiteboard[] = [];
    if (base && current && base.revision !== current.revision) {
      const merged = mergeBoardContent(toBoardContent(base), toBoardContent(board), toBoardContent(current));
      if (merged.conflict) {
        const copy = makeCopy(next);
        staged.push(copy);
      }
      next = { ...next, ...fromBoardContent(merged.board) };
    }
    await writeBoards([...staged, next]);
    if (current && !boardContentIsEqual(toBoardContent(current), toBoardContent(next))) {
      await rememberVersion(current).catch(() => undefined);
    }
    return next;
  });
}

export function changeBoardManagement(id: string, patch: Partial<BoardManagement>, owner = account): Promise<Whiteboard> {
  return write(async () => {
    const current = await readBoard(id);
    if (!current || !accessible(current, owner)) throw new Error('白板不存在。');
    const management = Object.fromEntries(Object.entries({ ...current.management, ...patch }).filter(([, value]) => value !== undefined));
    const next = { ...current, management, revision: crypto.randomUUID(), updatedAt: Date.now() };
    await writeBoards([next]);
    return next;
  });
}

export function renameBoard(id: string, title: string, owner = account): Promise<Whiteboard> {
  return write(async () => {
    const current = await readBoard(id);
    if (!current || !accessible(current, owner)) throw new Error('白板不存在。');
    const next = { ...current, title: title.trim().slice(0, 120) || '未命名白板',
      revision: crypto.randomUUID(), updatedAt: Date.now() };
    await writeBoards([next]);
    return next;
  });
}

export function duplicateBoard(board: Whiteboard, title: string, template: boolean, owner = account): Promise<Whiteboard> {
  return saveBoard({ id: crypto.randomUUID(), title: title.trim().slice(0, 120) || '未命名白板',
    scene: board.scene, updatedAt: Date.now(), ...(template && { management: { template: true } }) }, undefined, owner);
}

export interface BoardVersion {
  id: string;
  label: string;
  createdAt: number;
  automatic: boolean;
  board: BoardContent;
}

async function rememberVersion(board: Whiteboard, label?: string): Promise<BoardVersion | undefined> {
  const automatic = label === undefined;
  const now = Date.now();
  if (automatic && (!board.scene.elements?.some((element) => !element.isDeleted)
    || now - (lastAutoAttempt.get(board.id) ?? 0) < 300_000)) return undefined;
  if (automatic) lastAutoAttempt.set(board.id, now);
  const versions = await historyStorage.getItem<BoardVersion[]>(board.id) ?? [];
  const snapshot = toBoardContent(board);
  const latestAuto = versions.find((version) => version.automatic);
  // Keep one recovery point per five minutes of editing and skip identical snapshots.
  if (automatic && (!snapshot.elements.length || (latestAuto && now - latestAuto.createdAt < 300_000)
    || (versions[0] && boardContentIsEqual(versions[0].board, snapshot)))) return undefined;
  const version = { id: crypto.randomUUID(), label: label || '自动保存', createdAt: now, automatic, board: snapshot };
  let autoCount = 0;
  await historyStorage.setItem(board.id, [version, ...versions].filter((item) => !item.automatic || ++autoCount <= 8));
  return version;
}

export function saveBoardVersion(id: string, label: string, owner = account): Promise<BoardVersion | undefined> {
  return write(async () => {
    const current = await readBoard(id);
    if (!current || !accessible(current, owner)) throw new Error('白板不存在。');
    return rememberVersion(current, label.trim() || '手动版本');
  }, 'cloud');
}

export async function listBoardVersions(id: string, owner = account): Promise<BoardVersion[]> {
  if (!await getBoard(id, owner)) return [];
  return await historyStorage.getItem<BoardVersion[]>(id) ?? [];
}

export function applyCloudBoard(owner: string, observed: Whiteboard | null, board: Whiteboard,
  cloud: NonNullable<Whiteboard['cloud']>, preserveLocal: boolean, confirmed: boolean): Promise<boolean> {
  return write(async () => {
    const current = await readBoard(board.id);
    if (Boolean(current) !== Boolean(observed) || current?.revision !== observed?.revision
      || current?.cloud?.etag !== observed?.cloud?.etag || (current && !accessible(current, owner))) return false;
    const staged: Whiteboard[] = [];
    if (preserveLocal && current) {
      const copy = makeCopy({ ...current, ownerId: owner }, `conflict-${current.revision ?? current.id}`);
      if (!(await readBoard(copy.id))) staged.push(copy);
    }
    const revision = crypto.randomUUID();
    await writeBoards([...staged, { ...board, ownerId: owner, revision,
      cloud: { ...cloud, confirmedRevision: confirmed ? revision : undefined } }]);
    if (current && !boardContentIsEqual(toBoardContent(current), toBoardContent(board))) {
      await rememberVersion(current).catch(() => undefined);
    }
    return true;
  }, 'cloud');
}

export function confirmCloudBoard(owner: string, id: string, previousEtag: string | undefined,
  cloud: NonNullable<Whiteboard['cloud']>): Promise<void> {
  return write(async () => {
    const current = await readBoard(id);
    if (current && accessible(current, owner) && current.cloud?.etag === previousEtag) {
      await writeBoards([{ ...current, ownerId: owner, cloud }]);
    }
  }, 'cloud');
}

export async function getBoard(id: string, owner = account): Promise<Whiteboard | null> {
  await writes;
  const board = await readBoard(id);
  return board && accessible(board, owner) ? board : null;
}

async function readDirectory(owner: string | undefined): Promise<DirectoryEntry[]> {
  await writes;
  return whiteboardTransaction<DirectoryEntry[]>([directoryName], 'readonly', (transaction, result) => {
    const request = transaction.objectStore(directoryName).getAll();
    request.onsuccess = () => result((request.result as DirectoryEntry[]).filter((board) => accessible(board, owner)));
  });
}

export async function listBoards(owner = account): Promise<BoardSummary[]> {
  return (await readDirectory(owner))
    .map(({ id, title, updatedAt, management, revision }) => ({ id, title, updatedAt, management, revision }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function listBoardSyncEntries(owner: string) {
  return (await readDirectory(owner)).map(({ id, confirmedEtag, management }) => ({
    id, confirmedEtag, conflictAt: management?.trashedAt ? undefined : management?.conflictAt,
  }));
}

export interface WhiteboardBackup { version: 1; boards: BoardContent[] }

export function parseWhiteboardBackup(value: unknown): WhiteboardBackup | null {
  const backup = value as Partial<WhiteboardBackup> | null;
  if (backup?.version !== 1 || !Array.isArray(backup.boards)) return null;
  const boards = backup.boards.map((board) => parseBoard(board, imageIsValid));
  if (boards.some((board) => !board) || new Set(boards.map((board) => board?.id)).size !== boards.length) return null;
  return { version: 1, boards: boards as BoardContent[] };
}

export async function exportWhiteboardBackup(owner = account): Promise<WhiteboardBackup | undefined> {
  if (typeof indexedDB === 'undefined') return undefined;
  await writes;
  const boards = await whiteboardTransaction<BoardContent[]>([directoryName, storeName], 'readonly', (transaction, result) => {
    const snapshot: BoardContent[] = [];
    result(snapshot);
    const directory = transaction.objectStore(directoryName).getAll();
    const store = transaction.objectStore(storeName);
    directory.onsuccess = () => {
      for (const entry of directory.result as DirectoryEntry[]) {
        if (!accessible(entry, owner)) continue;
        const request = store.get(entry.id);
        request.onsuccess = () => {
          const board = request.result as Whiteboard | undefined;
          if (board && accessible(board, owner)) snapshot.push(toBoardContent(board));
        };
      }
    };
  });
  return boards.length ? { version: 1, boards } : undefined;
}

export async function restoreWhiteboardBackup(backup: WhiteboardBackup, owner = account): Promise<void> {
  await write(async () => {
    const staged: Whiteboard[] = [];
    for (const content of backup.boards) {
      const current = await readBoard(content.id);
      const board = { ...fromBoardContent(content), ownerId: owner, revision: crypto.randomUUID() };
      if (!current) staged.push(board);
      else if (!accessible(current, owner) || !boardContentIsEqual(toBoardContent(current), content)) {
        const data = new TextEncoder().encode(JSON.stringify({ owner, content }));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        const copyId = `restore-${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        if (!await readBoard(copyId)) staged.push(makeCopy(board, copyId));
      }
    }
    if (staged.length) await writeBoards(staged, true);
  });
}

export function getRecentBoardId(): string | null {
  try {
    return localStorage.getItem(recentBoardKey);
  } catch {
    return null;
  }
}

export function rememberBoard(id: string): void {
  try {
    localStorage.setItem(recentBoardKey, id);
  } catch {
    // The board remains available in IndexedDB if navigation preferences are blocked.
  }
}
