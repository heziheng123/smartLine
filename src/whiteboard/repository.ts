import localforage from 'localforage';
import type { ExcalidrawInitialDataState } from '@excalidraw/excalidraw/types';
import { boardContentIsEqual, imageIsValid, mergeBoardContent, parseBoard, type BoardContent, type CloudBoard } from './model';

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface Whiteboard extends BoardSummary {
  scene: ExcalidrawInitialDataState;
  ownerId?: string;
  revision?: string;
  cloud?: { etag: string; base: CloudBoard; confirmedRevision?: string };
}

const databaseName = 'smart-line-whiteboards';
const storeName = 'boards';
const storage = localforage.createInstance({
  name: databaseName,
  storeName,
  driver: localforage.INDEXEDDB,
});
const recentBoardKey = 'smart-line-recent-whiteboard';
let writes: Promise<unknown> = Promise.resolve();
let account: string | undefined;
const listeners = new Set<(source: 'local' | 'cloud') => void>();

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

export function toBoardContent(board: Whiteboard): BoardContent {
  const { id, title, updatedAt, scene } = board;
  const { viewBackgroundColor, gridSize, gridStep, gridModeEnabled } = scene.appState ?? {};
  const settings = Object.fromEntries(Object.entries({ viewBackgroundColor, gridSize, gridStep, gridModeEnabled })
    .filter(([, value]) => value !== undefined));
  return {
    id, title, updatedAt, settings,
    elements: (scene.elements ?? []).filter((element) => !element.isDeleted) as BoardContent['elements'],
    files: Object.fromEntries(Object.entries(scene.files ?? {}).map(([key, { id: fileId, mimeType, created, dataURL }]) =>
      [key, { id: fileId, mimeType, created, dataURL }])),
  };
}

export function fromBoardContent(content: BoardContent): Whiteboard {
  const { id, title, updatedAt, elements, settings, files } = content;
  return { id, title, updatedAt, scene: {
    elements: elements as unknown as ExcalidrawInitialDataState['elements'],
    appState: settings,
    files: files as ExcalidrawInitialDataState['files'],
  } };
}

const accessible = (board: Whiteboard, owner: string | undefined) => !board.ownerId || board.ownerId === owner;

function makeCopy(board: Whiteboard, id = crypto.randomUUID() as string): Whiteboard {
  return { ...board, id, title: `${board.title.slice(0, 105)}（冲突副本）`, cloud: undefined,
    updatedAt: Date.now(), revision: crypto.randomUUID() };
}

export function saveBoard(board: Whiteboard, base?: Whiteboard, owner = account): Promise<Whiteboard> {
  return write(async () => {
    const current = await storage.getItem<Whiteboard>(board.id);
    if (current && !accessible(current, owner)) throw new Error('白板属于另一个账号。');
    let next: Whiteboard = { ...board, ownerId: owner ?? current?.ownerId, cloud: current?.cloud, revision: crypto.randomUUID() };
    if (base && current && base.revision !== current.revision) {
      const merged = mergeBoardContent(toBoardContent(base), toBoardContent(board), toBoardContent(current));
      if (merged.conflict) {
        const copy = makeCopy(next);
        await storage.setItem(copy.id, copy);
      }
      next = { ...next, ...fromBoardContent(merged.board) };
    }
    return storage.setItem(board.id, next);
  });
}

export function applyCloudBoard(owner: string, observed: Whiteboard | null, board: Whiteboard,
  cloud: NonNullable<Whiteboard['cloud']>, preserveLocal: boolean, confirmed: boolean): Promise<boolean> {
  return write(async () => {
    const current = await storage.getItem<Whiteboard>(board.id);
    if (Boolean(current) !== Boolean(observed) || current?.revision !== observed?.revision
      || current?.cloud?.etag !== observed?.cloud?.etag || (current && !accessible(current, owner))) return false;
    if (preserveLocal && current) {
      const copy = makeCopy({ ...current, ownerId: owner }, `conflict-${current.revision ?? current.id}`);
      if (!(await storage.getItem(copy.id))) await storage.setItem(copy.id, copy);
    }
    const revision = crypto.randomUUID();
    await storage.setItem(board.id, { ...board, ownerId: owner, revision,
      cloud: { ...cloud, confirmedRevision: confirmed ? revision : undefined } });
    return true;
  }, 'cloud');
}

export function confirmCloudBoard(owner: string, id: string, previousEtag: string | undefined,
  cloud: NonNullable<Whiteboard['cloud']>): Promise<void> {
  return write(async () => {
    const current = await storage.getItem<Whiteboard>(id);
    if (current && accessible(current, owner) && current.cloud?.etag === previousEtag) {
      await storage.setItem(id, { ...current, ownerId: owner, cloud });
    }
  }, 'cloud');
}

export async function getBoard(id: string, owner = account): Promise<Whiteboard | null> {
  await writes;
  const board = await storage.getItem<Whiteboard>(id);
  return board && accessible(board, owner) ? board : null;
}

export async function listBoards(owner = account): Promise<BoardSummary[]> {
  await writes;
  const boards: BoardSummary[] = [];
  await storage.iterate<Whiteboard, void>((board) => {
    if (accessible(board, owner)) boards.push({ id: board.id, title: board.title, updatedAt: board.updatedAt });
  });
  return boards.sort((a, b) => b.updatedAt - a.updatedAt);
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
  const boards: BoardContent[] = [];
  await storage.iterate<Whiteboard, void>((board) => {
    if (accessible(board, owner)) boards.push(toBoardContent(board));
  });
  return boards.length ? { version: 1, boards } : undefined;
}

export async function restoreWhiteboardBackup(backup: WhiteboardBackup, owner = account): Promise<void> {
  await write(async () => {
    const staged: Whiteboard[] = [];
    for (const content of backup.boards) {
      const current = await storage.getItem<Whiteboard>(content.id);
      const board = { ...fromBoardContent(content), ownerId: owner, revision: crypto.randomUUID() };
      if (!current) staged.push(board);
      else if (!accessible(current, owner) || !boardContentIsEqual(toBoardContent(current), content)) {
        const data = new TextEncoder().encode(JSON.stringify({ owner, content }));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        const copyId = `restore-${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        if (!await storage.getItem(copyId)) staged.push(makeCopy(board, copyId));
      }
    }
    if (!staged.length) return;
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(databaseName);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction(storeName, 'readwrite');
        const finish = () => db.close();
        transaction.oncomplete = () => { finish(); resolve(); };
        transaction.onabort = () => { finish(); reject(transaction.error); };
        const store = transaction.objectStore(storeName);
        for (const board of staged) store.add(board, board.id);
      };
    });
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
