import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import '@excalidraw/excalidraw/index.css';
import { useAuth } from '@/auth/AuthContext';
import { BoardEditor, untitledBoard, type Flush } from './BoardEditor';
import { WhiteboardLibrary, type LibraryTab } from './WhiteboardLibrary';
import type { BoardManagement } from './model';
import {
  boardIsOpenable, changeBoardManagement, duplicateBoard, fromBoardContent, getBoard, getRecentBoardId,
  listBoards, rememberBoard, saveBoard, subscribeToBoards, type BoardSummary, type BoardVersion, type Whiteboard,
} from './repository';
import { subscribeToWhiteboardSync, syncWhiteboards, whiteboardSyncState } from './sync';
import { templateScene, whiteboardTemplates } from './templates';
import styles from './WhiteboardWorkspace.module.css';

function readOpened(key: string): Record<string, number> {
  try {
    return Object.fromEntries(Object.entries(JSON.parse(localStorage.getItem(key) ?? '{}'))
      .filter(([, value]) => typeof value === 'number' && Number.isFinite(value))) as Record<string, number>;
  } catch { return {}; }
}

export default function WhiteboardWorkspace({ onOpenLegacy }: { onOpenLegacy: () => void }) {
  const auth = useAuth();
  const owner = auth.enabled ? auth.userId : undefined;
  return <Workspace key={owner ?? 'local'} owner={owner} onOpenLegacy={onOpenLegacy} />;
}

function Workspace({ owner, onOpenLegacy }: { owner?: string; onOpenLegacy: () => void }) {
  const syncStatus = useSyncExternalStore(subscribeToWhiteboardSync, () => owner ? whiteboardSyncState(owner) : null);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [board, setBoard] = useState<Whiteboard | null>(null);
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
    if (selected) recordOpen(selected.id);
  }, [recordOpen]);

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
    id: crypto.randomUUID(), title, updatedAt: Date.now(), scene,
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
        }
        if (cancelled) return;
        const openable = summaries.filter(boardIsOpenable);
        const recent = readOpened(usageKey);
        const id = [...openable].sort((a, b) => (recent[b.id] ?? 0) - (recent[a.id] ?? 0))[0]?.id;
        const legacyId = openable.find((item) => item.id === getRecentBoardId())?.id;
        const selectedId = id && recent[id] ? id : legacyId ?? id;
        const selected = selectedId ? await getBoard(selectedId, owner) : summaries.length ? null : await createBoard();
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
  }, [createBoard, loadAttempt, owner, showBoard, usageKey]);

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
      const selected = id ? await getBoard(id, owner) : await createBoard();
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
    setLibrary('templates');
  }

  const showIncoming = incoming && !interacting;
  const cloudLabel = syncStatus === 'offline' ? '白板等待联网' : confirmed ? '白板已同步'
    : syncStatus === 'syncing' ? '正在同步白板…' : syncStatus === 'error' ? '白板同步失败，将自动重试' : '等待同步到云端';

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
        <button type="button" disabled={busy} onClick={() => void run(async () => onOpenLegacy(), '请先重试保存当前白板。')}>旧地图</button>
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
