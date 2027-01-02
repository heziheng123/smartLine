import { getYjsProviderForRoom } from '@liveblocks/yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';
import { liveblocksClient } from '@/store/client';
import { syncBackoffDelay } from '@/services/syncBackoff';
import { collectWikiTargets } from './wikiLinks';
import { saveVersion } from './noteVersions';

export interface NoteInfo {
  id: string;
  title: string;
  createdAt: number;
  folder?: string;
}

export function noteTitle(title: string): string {
  return title.trim().replace(/[\r\n]+/g, ' ').slice(0, 160) || '未命名笔记';
}

export function noteFolder(path: string): string {
  return path.split(/[\\/]/).map(part => part.trim())
    .filter(part => part !== '' && part !== '.' && part !== '..')
    .map(part => part.slice(0, 100)).slice(0, 12).join('/');
}

export function openNoteCatalog(doc: Y.Doc) {
  const records = doc.getMap<NoteInfo>('notes');
  const titles = doc.getMap<string>('note-titles');
  const folders = doc.getMap<string>('note-folders');
  const get = (id: string): NoteInfo | undefined => {
    const original = records.get(id);
    if (!original) return undefined;
    return {
      ...original,
      title: titles.get(id) ?? original.title,
      folder: (folders.get(id) ?? original.folder) || undefined,
    };
  };
  return {
    get,
    has: (id: string) => records.has(id),
    *values() {
      for (const id of records.keys()) {
        const record = get(id);
        if (record) yield record;
      }
    },
    create: (note: NoteInfo) => records.set(note.id, note),
    update(previous: NoteInfo, next: NoteInfo) {
      doc.transact(() => {
        const current = get(previous.id);
        if (!current) return;
        if (next.title !== previous.title) titles.set(previous.id, next.title);
        if ((next.folder ?? '') !== (previous.folder ?? '')) folders.set(previous.id, next.folder ?? '');
        // Keep the original catalog readable to installed clients during the upgrade.
        records.set(next.id, get(next.id) ?? current);
      });
    },
    observe(listener: () => void) {
      records.observe(listener);
      titles.observe(listener);
      folders.observe(listener);
    },
    unobserve(listener: () => void) {
      records.unobserve(listener);
      titles.unobserve(listener);
      folders.unobserve(listener);
    },
  };
}

type SessionState = 'loading' | 'local' | 'connecting' | 'offline' | 'syncing' | 'synced' | 'error' | 'sync-error';
const failureKey = (owner: string, id: string) => `smartline.notes.sync-failure.${owner}.${id}`;
/** Automatic room reconnects stop after this many consecutive failures; the manual retry button stays available. */
const NOTE_RECONNECT_MAX_ATTEMPTS = 5;

export function noteSyncFailure(owner: string | undefined, id: string) {
  if (!owner) return 0;
  try { return Number(localStorage.getItem(failureKey(owner, id))) || 0; } catch { return 0; }
}

export function openNoteDocument(owner: string | undefined, id: string) {
  const localKey = `smartline-notes:${owner ?? 'local'}:${id}`;
  const connection = owner
    ? liveblocksClient.enterRoom(`workspace-${owner}-notes-${id}`, { initialPresence: {}, autoConnect: false })
    : undefined;
  const provider = connection && getYjsProviderForRoom(connection.room);
  const doc = provider?.getYDoc() ?? new Y.Doc();
  const persistence = new IndexeddbPersistence(localKey, doc);
  const listeners = new Set<() => void>();
  let state: SessionState = 'loading';
  let hydrated = false;
  let failed = false;
  let disposed = false;
  let cached = false;
  let syncError = false;
  let markPromise: Promise<void> | undefined;
  let reconnectAttempt = 0;
  let reconnectTimer: number | undefined;

  const markCached = () => {
    if (cached) return Promise.resolve();
    markPromise ??= persistence.set('cached', 1).then(() => {
      cached = true;
      refresh();
    }).finally(() => { markPromise = undefined; });
    return markPromise;
  };

  function refresh() {
    if (disposed) return;
    const status = connection?.room.getStatus();
    const synchronized = status === 'connected' && provider?.getStatus() === 'synchronized';
    const next: SessionState = failed ? 'error'
      : !hydrated ? 'loading'
      : !provider ? 'local'
      : !navigator.onLine ? 'offline'
      : syncError && status !== 'connected' ? 'sync-error'
      : status === 'disconnected' ? 'offline'
      : status !== 'connected' ? 'connecting'
      : synchronized ? 'synced' : 'syncing';
    if (hydrated && synchronized && !cached && !markPromise) {
      void markCached().catch(handleStorageError);
    }
    if (next === 'synced' && state !== next && owner) {
      try { localStorage.removeItem(failureKey(owner, id)); } catch { /* Status is still available in this session. */ }
    }
    state = next;
    for (const listener of listeners) listener();
  }

  function handleStorageError() {
    failed = true;
    refresh();
  }

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) { window.clearTimeout(reconnectTimer); reconnectTimer = undefined; }
  };

  /** Reconnect with exponential backoff after the room reports an error. */
  const scheduleReconnect = () => {
    if (disposed || !connection || reconnectTimer !== undefined || reconnectAttempt >= NOTE_RECONNECT_MAX_ATTEMPTS) return;
    if (!navigator.onLine) return;
    const delay = syncBackoffDelay(reconnectAttempt, { baseMs: 1_500, maxMs: 60_000 });
    reconnectAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      if (disposed || !connection || !navigator.onLine) return;
      const status = connection.room.getStatus();
      if (status === 'connected') return;
      if (status === 'connecting' || status === 'reconnecting') { scheduleReconnect(); return; }
      connection.room.reconnect();
      refresh();
    }, delay);
  };

  const ready = (async () => {
    try {
      // get() also rejects if opening the IndexedDB failed.
      const [hasCache] = await Promise.all([persistence.get('cached'), persistence.whenSynced]);
      if (disposed) return false;
      cached ||= hasCache === 1;
      hydrated = true;
      persistence.db?.addEventListener('error', handleStorageError);
      // Include persisted offline edits in the room's first state-vector exchange.
      connection?.room.connect();
      refresh();
      return true;
    } catch {
      handleStorageError();
      return false;
    }
  })();
  const unsubscribe = connection?.room.subscribe('status', status => {
    if (status === 'connected') {
      syncError = false;
      reconnectAttempt = 0;
      clearReconnect();
    }
    refresh();
  });
  const unsubscribeError = connection?.room.subscribe('error', () => {
    syncError = true;
    if (owner) {
      try { localStorage.setItem(failureKey(owner, id), String(Date.now())); } catch { /* Status is still available in this session. */ }
    }
    refresh();
    scheduleReconnect();
  });
  provider?.on('status', refresh);
  const handleOnline = () => {
    if (syncError && connection && !disposed) {
      reconnectAttempt = 0;
      clearReconnect();
      connection.room.reconnect();
    }
    refresh();
  };
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', refresh);
  return {
    doc,
    ready,
    getState: () => state,
    isAvailable: () => hydrated && (cached || !provider || state === 'synced'),
    markCached,
    retry() {
      if (!connection) return;
      syncError = false;
      reconnectAttempt = 0;
      clearReconnect();
      connection.room.reconnect();
      refresh();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      disposed = true;
      clearReconnect();
      listeners.clear();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', refresh);
      provider?.off('status', refresh);
      unsubscribe?.();
      unsubscribeError?.();
      persistence.db?.removeEventListener('error', handleStorageError);
      void persistence.destroy().catch(() => undefined);
      if (connection) connection.leave();
      else doc.destroy();
    },
  };
}

export type NoteDocument = ReturnType<typeof openNoteDocument>;

const pendingKey = (owner: string) => `smartline.notes.pending.${owner}.`;

function pendingDocuments(owner: string) {
  const prefix = pendingKey(owner);
  try {
    return Object.keys(localStorage).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  } catch { return []; }
}

// An edited document remains queued when its tab closes before the server acknowledges it.
function openNotebook(owner?: string) {
  const documents = new Map<string, { session: NoteDocument; stop: () => void; reconsider: () => void }>();
  const operationHolds = new Map<string, number>();
  const contentListeners = new Set<(id: string, markdown: string) => void>();
  let current: string | undefined;
  let closed = false;

  function open(id: string) {
    const existing = documents.get(id);
    if (existing) return existing.session;
    const session = openNoteDocument(owner, id);
    const key = owner ? pendingKey(owner) + id : '';
    let dirty = owner ? pendingDocuments(owner).includes(id) : false;
    let timer: number | undefined;
    let indexTimer: number | undefined;
    let versionTimer: number | undefined;
    const content = id === 'catalog' ? undefined : session.doc.getText('markdown');
    const indexLinks = () => {
      if (!content || closed || !session.isAvailable() || !notes.has(id)) return;
      const markdown = content.toString();
      for (const listener of contentListeners) listener(id, markdown);
      const targets = collectWikiTargets(markdown);
      const previous = links.get(id);
      if (targets.length === 0) { if (previous) links.delete(id); }
      else if (!previous || previous.length !== targets.length || previous.some((link, index) => link !== targets[index])) {
        links.set(id, targets);
      }
    };
    const scheduleIndex = () => {
      if (!content) return;
      window.clearTimeout(indexTimer);
      indexTimer = window.setTimeout(indexLinks, 420);
    };
    const scheduleVersion = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (!content || !transaction.local) return;
      window.clearTimeout(versionTimer);
      versionTimer = window.setTimeout(() => { versionTimer = undefined; saveVersion(content); }, 1200);
    };
    const flushVersion = () => {
      if (!content || versionTimer === undefined) return false;
      window.clearTimeout(versionTimer);
      versionTimer = undefined;
      return saveVersion(content);
    };
    const markPending = (_update: Uint8Array, _origin: unknown, _doc: unknown, transaction: Y.Transaction) => {
      if (!owner || !transaction.local || dirty) return;
      dirty = true;
      try {
        localStorage.setItem(key, '1');
        window.dispatchEvent(new Event('smartline:notes-pending'));
      } catch { /* The note still persists in IndexedDB. */ }
    };
    const canRelease = () => id !== 'catalog' && current !== id && !operationHolds.has(id);
    const reconsider = () => {
      window.clearTimeout(timer);
      const synchronized = session.getState() === 'synced';
      if (dirty && synchronized) {
        timer = window.setTimeout(() => {
          if (session.getState() !== 'synced') return;
          if (canRelease() && flushVersion()) { reconsider(); return; }
          dirty = false;
          try { localStorage.removeItem(key); } catch { /* Retry on the next open. */ }
          if (canRelease()) release(id);
        }, 750);
      } else if (!dirty && canRelease()) {
        timer = window.setTimeout(() => { if (canRelease() && !dirty) release(id); }, 800);
      }
    };
    const unsubscribe = session.subscribe(reconsider);
    content?.observe(scheduleIndex);
    content?.observe(scheduleVersion);
    void session.ready.then(ready => { if (ready && documents.has(id)) scheduleIndex(); });
    session.doc.on('update', markPending);
    const stop = () => {
      window.clearTimeout(timer);
      window.clearTimeout(indexTimer);
      unsubscribe();
      content?.unobserve(scheduleIndex);
      content?.unobserve(scheduleVersion);
      flushVersion();
      session.doc.off('update', markPending);
    };
    documents.set(id, { session, stop, reconsider });
    return session;
  }

  function release(id: string) {
    const entry = documents.get(id);
    if (!entry) return;
    documents.delete(id);
    entry.stop();
    entry.session.close();
  }

  const catalog = open('catalog');
  const notes = openNoteCatalog(catalog.doc);
  const trash = catalog.doc.getMap<boolean>('trash');
  const links = catalog.doc.getMap<string[]>('wiki-links');
  const aliases = catalog.doc.getMap<string>('aliases');
  if (owner) {
    void catalog.ready.then(() => {
      if (closed) return;
      for (const id of pendingDocuments(owner)) {
        if (/^[0-9a-f-]{36}$/.test(id)) open(id);
      }
    });
  }

  async function withDocument<T>(id: string, action: (session: NoteDocument) => T | Promise<T>) {
    operationHolds.set(id, (operationHolds.get(id) ?? 0) + 1);
    const session = open(id);
    try {
      if (!await session.ready || closed) throw new Error('无法读取本地存储。');
      if (!session.isAvailable()) {
        if (!navigator.onLine) throw new Error('此设备没有这篇笔记的离线缓存。');
        await new Promise<void>((resolve, reject) => {
          const timeout = window.setTimeout(() => {
            stop();
            reject(new Error('此设备没有完整缓存。请联网后重试。'));
          }, 6000);
          const stop = session.subscribe(() => {
            if (!session.isAvailable()) return;
            clearTimeout(timeout);
            stop();
            resolve();
          });
        });
      }
      return await action(session);
    } finally {
      const holds = (operationHolds.get(id) ?? 1) - 1;
      if (holds) operationHolds.set(id, holds);
      else operationHolds.delete(id);
      documents.get(id)?.reconsider();
    }
  }

  return {
    catalog, notes, trash, links, aliases, owner, withDocument,
    pending: () => owner ? pendingDocuments(owner).filter(id => id !== 'catalog') : [],
    onContent(listener: (id: string, markdown: string) => void) {
      contentListeners.add(listener);
      return () => { contentListeners.delete(listener); };
    },
    select(id: string) {
      const previous = current;
      current = id;
      if (previous && previous !== id) documents.get(previous)?.reconsider();
      return open(id);
    },
    clearSelection() {
      const previous = current;
      current = undefined;
      if (previous) documents.get(previous)?.reconsider();
    },
    async create(title: string, markdown = '', folder = '') {
      const id = crypto.randomUUID();
      const document = open(id);
      if (!await document.ready || closed) throw new Error('无法打开笔记存储。');
      await document.markCached();
      if (closed) throw new Error('笔记工作区已关闭。');
      if (markdown) document.doc.getText('markdown').insert(0, markdown.replace(/\r\n?/g, '\n'));
      const path = noteFolder(folder);
      notes.create({ id, title: noteTitle(title), createdAt: Date.now(), ...(path ? { folder: path } : {}) });
      return id;
    },
    readForExport(id: string) {
      return withDocument(id, session => session.doc.getText('markdown').toString());
    },
    close() {
      closed = true;
      for (const id of documents.keys()) release(id);
    },
  };
}

export type Notebook = ReturnType<typeof openNotebook>;

const openNotebooks = new Map<string | undefined, { notebook: Notebook; references: number }>();

export function acquireNotebook(owner?: string) {
  const entry = openNotebooks.get(owner) ?? { notebook: openNotebook(owner), references: 0 };
  openNotebooks.set(owner, entry);
  entry.references++;
  return {
    notebook: entry.notebook,
    release() {
      if (--entry.references > 0) return;
      openNotebooks.delete(owner);
      entry.notebook.close();
    },
  };
}

export function resumePendingNotes(owner: string) {
  return pendingDocuments(owner).length ? acquireNotebook(owner) : undefined;
}
