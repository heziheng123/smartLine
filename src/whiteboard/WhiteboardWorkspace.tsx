import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import '@excalidraw/excalidraw/index.css';
import { useAuth } from '@/auth/AuthContext';
import { usePhoneLayout } from '@/hooks/usePhoneLayout';
import { BoardEditor, untitledBoard, type Flush } from './BoardEditor';
import { WhiteboardLibrary, type LibraryTab } from './WhiteboardLibrary';
import { WhiteboardMobileLibrary } from './WhiteboardMobile';
import type { BoardManagement } from './model';
import {
  boardIsOpenable, changeBoardManagement, duplicateBoard, fromBoardContent, getBoard, getRecentBoardId,
  listBoards, rememberBoard, renameBoard, saveBoard, subscribeToBoards, type BoardSummary, type BoardVersion, type Whiteboard,
} from './repository';
import { subscribeToWhiteboardSync, syncWhiteboards, whiteboardSyncDiagnostic, whiteboardSyncState } from './sync';
import { randomUUID } from './platform';
import { templateScene, whiteboardTemplates } from './templates';
import styles from './WhiteboardWorkspace.module.css';

function readOpened(key: string): Record<string, number> {
  try {
    return Object.fromEntries(Object.entries(JSON.parse(localStorage.getItem(key) ?? '{}'))
      .filter(([, value]) => typeof value === 'number' && Number.isFinite(value))) as Record<string, number>;
  } catch { return {}; }
}

function nextBoardTitle(boards: BoardSummary[]): string {
  const used = new Set(boards.map((board) => board.title.trim()));
  for (let index = 1; index < 1000; index += 1) {
    const title = `白板 ${index}`;
    if (!used.has(title)) return title;
  }
  return `白板 ${new Date().toLocaleDateString('zh-CN')}`;
}

export default function WhiteboardWorkspace({ onCanvasChange }: { onCanvasChange?: (open: boolean) => void } = {}) {
  const auth = useAuth();
  const owner = auth.enabled ? auth.userId : undefined;
  return <Workspace key={owner ?? 'local'} owner={owner} onCanvasChange={onCanvasChange} />;
}

function Workspace({ owner, onCanvasChange }: { owner?: string; onCanvasChange?: (open: boolean) => void }) {
  const syncStatus = useSyncExternalStore(subscribeToWhiteboardSync, () => owner ? whiteboardSyncState(owner) : null);
  const syncDiagnostic = useSyncExternalStore(subscribeToWhiteboardSync, () => owner ? whiteboardSyncDiagnostic(owner) : null);
  const phone = usePhoneLayout();
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [board, setBoard] = useState<Whiteboard | null>(null);
  const [canvasOpen, setCanvasOpen] = useState(false);
  const [lastBoardId, setLastBoardId] = useState<string | undefined>();
  const [editorVersion, setEditorVersion] = useState(0);
  const [incoming, setIncoming] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [library, setLibrary] = useState<LibraryTab | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const usageKey = `smartline-whiteboards-opened:${owner ?? 'local'}`;
  const [openedAt, setOpenedAt] = useState(() => readOpened(usageKey));
  const flushRef = useRef<Flush | null>(null);
  const observed = useRef<{ id: string; revision?: string } | null>(null);
  const activeBoards = boards.filter(boardIsOpenable);

  const recordOpen = useCallback((id: string) => {
    const recent = { ...readOpened(usageKey), [id]: Date.now() };
    const next = Object.fromEntries(Object.entries(recent).sort((a, b) => b[1] - a[1]).slice(0, 150));
    try { localStorage.setItem(usageKey, JSON.stringify(next)); } catch { /* Navigation preferences are optional. */ }
    setOpenedAt(next);
    rememberBoard(id);
  }, [usageKey]);

  const showBoard = useCallback((selected: Whiteboard | null) => {
    observed.current = selected;
    setIncoming(false);
    setConfirmed(Boolean(selected?.revision && selected.cloud?.confirmedRevision === selected.revision));
    setBoard(selected);
    setEditorVersion((version) => version + 1);
    if (selected) {
      recordOpen(selected.id);
      setLastBoardId(selected.id);
      setCanvasOpen(true);
    }
  }, [recordOpen]);

  const closeCanvas = useCallback(() => {
    // Stop late save callbacks from reopening the board after we return to the library.
    observed.current = null;
    setBoard(null);
    setCanvasOpen(false);
  }, []);

  useEffect(() => {
    onCanvasChange?.(phone && canvasOpen);
  }, [canvasOpen, onCanvasChange, phone]);

  useEffect(() => () => onCanvasChange?.(false), [onCanvasChange]);

  const onSaved = useCallback((saved: Whiteboard, apply: boolean, merged: boolean) => {
    if (observed.current?.id !== saved.id) return;
    if (apply && boardIsOpenable(saved)) showBoard(saved);
    else if (merged) setIncoming(true);
    else {
      observed.current = saved;
      setConfirmed(Boolean(saved.revision && saved.cloud?.confirmedRevision === saved.revision));
    }
  }, [showBoard]);

  const createBoard = useCallback(async (title = untitledBoard, scene: Whiteboard['scene'] = { elements: [], appState: {}, files: {} }) => saveBoard({
    id: randomUUID(), title, updatedAt: Date.now(), scene,
  }, undefined, owner), [owner]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribeToBoards(() => {
      void (async () => {
        const active = observed.current;
        const [summaries, current] = await Promise.all([listBoards(owner), active ? getBoard(active.id, owner) : null]);
        if (cancelled) return;
        setBoards(summaries);
        if (!active || observed.current !== active || !current) return;
        setConfirmed(Boolean(current.revision && current.cloud?.confirmedRevision === current.revision));
        if (current.revision !== active.revision) setIncoming(true);
      })().catch(() => undefined);
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [owner]);

  useEffect(() => {
    let cancelled = false;
    const initialize = async () => {
      try {
        let summaries = await listBoards(owner);
        if (!summaries.length && owner) {
          await syncWhiteboards(owner);
          summaries = await listBoards(owner);
        } else if (owner) {
          // Devices that already hold older boards (a tablet opened long ago) used to
          // wait for the 15s heartbeat before pulling changes. Pull once now, but do
          // not block the library forever if the network or a large image is slow.
          await Promise.race([syncWhiteboards(owner), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
          summaries = await listBoards(owner);
        }
        if (cancelled) return;
        if (phone) {
          // Phone opens on the library: pick a board explicitly from its card instead of creating an empty one.
          setBoards(summaries);
          return;
        }
        const openable = summaries.filter(boardIsOpenable);
        const recent = readOpened(usageKey);
        const id = [...openable].sort((a, b) => (recent[b.id] ?? 0) - (recent[a.id] ?? 0))[0]?.id;
        const legacyId = openable.find((item) => item.id === getRecentBoardId())?.id;
        const selectedId = id && recent[id] ? id : legacyId ?? id;
        const selected = selectedId ? await getBoard(selectedId, owner) : summaries.length ? null : await createBoard(nextBoardTitle(summaries));
        if (cancelled) return;
        setBoards(await listBoards(owner));
        showBoard(selected);
      } catch {
        if (!cancelled) setError('无法读取本机白板。');
      } finally {
        if (!cancelled) setBusy(false);
      }
    };
    void initialize();
    return () => { cancelled = true; };
  }, [createBoard, loadAttempt, owner, phone, showBoard, usageKey]);

  async function run(action: () => Promise<void>, message: string) {
    setBusy(true);
    setError('');
    try {
      await flushRef.current?.();
      await action();
    } catch { setError(message); } finally { setBusy(false); }
  }

  async function open(id?: string, sync = false) {
    await run(async () => {
      if (owner && sync) await syncWhiteboards(owner);
      const selected = id ? await getBoard(id, owner) : await createBoard(nextBoardTitle(await listBoards(owner)));
      if (!selected) throw new Error('白板不存在');
      const summaries = await listBoards(owner);
      setBoards(summaries);
      const fallback = summaries.find(boardIsOpenable);
      showBoard(boardIsOpenable(selected) ? selected : fallback ? await getBoard(fallback.id, owner) : null);
      setLibrary(null);
    }, '无法打开白板，请检查保存状态后重试。');
  }

  async function manage(item: BoardSummary, patch: Partial<BoardManagement>) {
    await run(async () => {
      const changed = await changeBoardManagement(item.id, patch, owner);
      const summaries = await listBoards(owner);
      setBoards(summaries);
      if (board?.id === changed.id && !boardIsOpenable(changed)) {
        const fallback = summaries.find(boardIsOpenable);
        showBoard(fallback ? await getBoard(fallback.id, owner) : null);
      } else if (observed.current?.id === changed.id) {
        observed.current = changed;
        setIncoming(false);
      }
    }, '无法更新白板列表，请重试。');
  }

  async function copy(item: BoardSummary) {
    await run(async () => {
      const source = await getBoard(item.id, owner);
      if (!source) throw new Error('白板不存在');
      const name = source.management?.template ? source.title : `${source.title.slice(0, 108)}（副本）`;
      const selected = await duplicateBoard(source, name, false, owner);
      setBoards(await listBoards(owner));
      showBoard(selected);
      setLibrary(null);
    }, '无法复制白板，请重试。');
  }

  async function rename(item: BoardSummary, title: string) {
    await run(async () => {
      const changed = await renameBoard(item.id, title, owner);
      setBoards(await listBoards(owner));
      if (observed.current?.id === changed.id) {
        observed.current = changed;
        setBoard((current) => current?.id === changed.id ? { ...current, title: changed.title } : current);
      }
    }, '无法重命名白板，请重试。');
  }

  async function syncNow() {
    await run(async () => {
      if (owner) await syncWhiteboards(owner);
      setBoards(await listBoards(owner));
    }, '同步白板失败，请稍后重试。');
  }

  async function openTemplate(index: number) {
    await run(async () => {
      const selected = await createBoard(whiteboardTemplates[index].title, templateScene(index));
      setBoards(await listBoards(owner));
      showBoard(selected);
      setLibrary(null);
    }, '无法从模板创建白板，请重试。');
  }

  async function restore(version: BoardVersion) {
    await run(async () => {
      const source = fromBoardContent(version.board);
      const selected = await duplicateBoard(source, `${source.title.slice(0, 105)}（恢复副本）`, false, owner);
      setBoards(await listBoards(owner));
      showBoard(selected);
    }, '无法恢复版本，请重试。');
  }

  async function saveTemplate(name: string) {
    await flushRef.current?.();
    const source = board && await getBoard(board.id, owner);
    if (!source) throw new Error('白板不存在');
    await duplicateBoard(source, name, true, owner);
    setBoards(await listBoards(owner));
    if (!phone) setLibrary('templates');
  }

  const showIncoming = incoming && !interacting;
  const failureLabel = syncDiagnostic ? `白板同步失败：${syncDiagnostic.message}` : '白板同步失败，将自动重试';
  const cloudLabel = !owner ? '仅保存在本机' : syncStatus === 'offline' ? '白板等待联网' : confirmed ? '白板已同步'
    : syncStatus === 'syncing' ? '正在同步白板…' : syncStatus === 'error' ? failureLabel : '等待同步到云端';

  if (phone) {
    if (canvasOpen && board) {
      return <section className={`${styles.workspace} ${styles.phoneRoot}`} aria-label="白板工作区" data-testid="whiteboard-workspace">
        <BoardEditor key={`${board.id}:${editorVersion}`} board={board} owner={owner} phone error={error} boardCount={activeBoards.length}
          cloudLabel={cloudLabel} onBack={closeCanvas} onSaved={onSaved} flushRef={flushRef}
          onInteraction={setInteracting} onRestoreVersion={(version) => void restore(version)} onSaveTemplate={saveTemplate} />
      </section>;
    }
    return <section className={`${styles.workspace} ${styles.phoneRoot}`} aria-label="白板工作区" data-testid="whiteboard-workspace">
      <WhiteboardMobileLibrary boards={boards} owner={owner} openedAt={openedAt} activeId={lastBoardId}
        busy={busy} loading={busy && !boards.length} error={error}
        syncLabel={syncStatus === 'offline' ? '离线，仅保存在本机' : syncStatus === 'syncing' ? '正在同步…'
          : syncStatus === 'error' ? (syncDiagnostic ? `同步失败：${syncDiagnostic.message}` : '同步失败，将自动重试')
            : syncStatus === 'synced' ? '已同步到云端' : '仅保存在本机'}
        onOpen={(id) => void open(id)} onNew={() => void open()} onBuiltIn={(index) => void openTemplate(index)}
        onDuplicate={(item) => void copy(item)} onChange={(item, patch) => void manage(item, patch)}
        onRename={(item, title) => void rename(item, title)} onSync={() => void syncNow()}
        onRetry={() => { setError(''); setBusy(true); setLoadAttempt((attempt) => attempt + 1); }} />
    </section>;
  }

  return (
    <section className={styles.workspace} aria-label="白板工作区" data-testid="whiteboard-workspace">
      <header className={styles.toolbar}>
        <button className={styles.libraryButton} type="button" onClick={() => { setError(''); setLibrary('recent'); }}>白板列表</button>
        <select aria-label="打开白板" value={board?.id ?? ''} disabled={busy || !board} onChange={(event) => void open(event.target.value)}>
          {!board && <option value="">选择白板</option>}
          {activeBoards.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={() => void open()}>新建白板</button>
        {owner && <button type="button" disabled={busy || !board} onClick={() => void open(board?.id, true)}>
          {showIncoming ? '查看同步更新' : '同步白板'}
        </button>}
        {syncStatus && board && <span role="status" className={styles.syncStatus}>{cloudLabel}</span>}
      </header>
      {error && !library && <div className={styles.notice} role="alert">
        {error}
        {!board && <button type="button" onClick={() => {
          setError('');
          setBusy(true);
          setLoadAttempt((attempt) => attempt + 1);
        }}>重新加载</button>}
      </div>}
      {board ? <BoardEditor key={`${board.id}:${editorVersion}`} board={board} owner={owner} onSaved={onSaved} flushRef={flushRef}
        onInteraction={setInteracting} onRestoreVersion={(version) => void restore(version)} onSaveTemplate={saveTemplate} />
        : busy ? <div className={styles.notice} role="status">正在打开白板…</div>
          : <div className={styles.emptyWorkspace}><p>打开一张白板开始绘制</p>
            <button className={styles.primaryButton} type="button" onClick={() => { setError(''); setLibrary('templates'); }}>从模板创建</button>
          </div>}
      {library && <WhiteboardLibrary initialTab={library} activeId={board?.id} openedAt={openedAt} owner={owner} boards={boards}
        busy={busy} error={error} onClose={() => setLibrary(null)} onOpen={(id) => void open(id)} onNew={() => void open()}
        onBuiltIn={(index) => void openTemplate(index)} onDuplicate={(item) => void copy(item)}
        onChange={(item, patch) => void manage(item, patch)} />}
    </section>
  );
}
