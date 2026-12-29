import { Excalidraw, MainMenu, hashElementsVersion, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawProps } from '@excalidraw/excalidraw/types';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import '@excalidraw/excalidraw/index.css';
import { useAuth } from '@/auth/AuthContext';
import { boardContentIsEqual } from './model';
import { getBoard, getRecentBoardId, listBoards, rememberBoard, saveBoard, subscribeToBoards, toBoardContent, type BoardSummary, type Whiteboard } from './repository';
import { subscribeToWhiteboardSync, syncWhiteboards, whiteboardSyncState } from './sync';
import styles from './WhiteboardWorkspace.module.css';

type SceneChange = Parameters<NonNullable<ExcalidrawProps['onChange']>>;
type Flush = () => Promise<void>;
const untitledBoard = '未命名白板';

function BoardEditor({ board, owner, onSaved, flushRef }: {
  board: Whiteboard;
  owner?: string;
  onSaved: (board: Whiteboard, apply: boolean, merged: boolean) => void;
  flushRef: MutableRefObject<Flush | null>;
}) {
  const [title, setTitle] = useState(board.title);
  const [status, setStatus] = useState<'saved' | 'saving' | 'error'>('saved');
  const draft = useRef(board);
  const baseline = useRef(board);
  const pending = useRef<SceneChange | null>(null);
  const lastSignature = useRef('');
  const timer = useRef<number>();
  const revision = useRef(0);
  const unsaved = useRef(false);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (!unsaved.current) return;
    const currentRevision = revision.current;
    try {
      const scene = pending.current
        ? JSON.parse(serializeAsJSON(...pending.current, 'local')) as Whiteboard['scene']
        : draft.current.scene;
      const edited = { ...draft.current, title: draft.current.title.trim() || untitledBoard, scene, updatedAt: Date.now() };
      const saved = await saveBoard(edited, baseline.current, owner);
      const merged = !boardContentIsEqual(toBoardContent(edited), toBoardContent(saved));
      if (!merged) baseline.current = saved;
      onSaved(saved, merged && currentRevision === revision.current, merged);
      if (currentRevision === revision.current) {
        pending.current = null;
        unsaved.current = false;
        draft.current = saved;
        setStatus('saved');
      }
    } catch (error) {
      if (currentRevision === revision.current) setStatus('error');
      throw error;
    }
  }, [onSaved, owner]);

  const flushInBackground = useCallback(() => {
    void flush().catch(() => undefined);
  }, [flush]);

  const scheduleSave = () => {
    revision.current += 1;
    unsaved.current = true;
    setStatus('saving');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flushInBackground, 250);
  };

  useEffect(() => {
    flushRef.current = flush;
    const saveOnHide = () => {
      if (document.visibilityState === 'hidden') flushInBackground();
    };
    document.addEventListener('visibilitychange', saveOnHide);
    window.addEventListener('pagehide', flushInBackground);
    return () => {
      document.removeEventListener('visibilitychange', saveOnHide);
      window.removeEventListener('pagehide', flushInBackground);
      flushRef.current = null;
      flushInBackground();
    };
  }, [flush, flushInBackground, flushRef]);

  const handleChange = (...change: SceneChange) => {
    const [elements, appState, files] = change;
    if (appState.isLoading) return;
    const signature = JSON.stringify([
      hashElementsVersion(elements),
      appState.viewBackgroundColor,
      appState.gridSize,
      appState.gridModeEnabled,
      Object.keys(files),
    ]);
    if (lastSignature.current === signature) return;
    lastSignature.current = signature;
    pending.current = change;
    scheduleSave();
  };

  return (
    <>
      <div className={styles.document}>
        <input
          aria-label="白板名称"
          maxLength={120}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
            draft.current = { ...draft.current, title: event.target.value };
            scheduleSave();
          }}
          onBlur={() => setTitle(title.trim() || untitledBoard)}
        />
        <span role="status">{status === 'error' ? '保存失败' : status === 'saving' ? '保存中…' : '已保存到此设备'}</span>
        {status === 'error' && <button type="button" onClick={flushInBackground}>重试保存</button>}
      </div>
      <div className={styles.canvas} data-testid="whiteboard-canvas">
        <Excalidraw
          initialData={{ ...board.scene, scrollToContent: true }}
          name={title.trim() || untitledBoard}
          langCode="zh-CN"
          handleKeyboardGlobally={false}
          validateEmbeddable={false}
          onChange={handleChange}
        >
          <MainMenu>
            <MainMenu.DefaultItems.LoadScene />
            <MainMenu.DefaultItems.SaveAsImage />
            <MainMenu.DefaultItems.Export />
            <MainMenu.DefaultItems.ClearCanvas />
            <MainMenu.DefaultItems.ChangeCanvasBackground />
          </MainMenu>
        </Excalidraw>
      </div>
    </>
  );
}

export default function WhiteboardWorkspace({ onOpenLegacy }: { onOpenLegacy: () => void }) {
  const auth = useAuth();
  const owner = auth.enabled ? auth.userId : undefined;
  const syncStatus = useSyncExternalStore(subscribeToWhiteboardSync, () => owner ? whiteboardSyncState(owner) : null);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [board, setBoard] = useState<Whiteboard | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const [incoming, setIncoming] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const flushRef = useRef<Flush | null>(null);
  const observed = useRef<{ id: string; revision?: string } | null>(null);

  const updateSummary = useCallback(({ id, title, updatedAt }: BoardSummary) => {
    setBoards((current) => {
      const exists = current.some((item) => item.id === id);
      const summary = { id, title, updatedAt };
      return exists ? current.map((item) => item.id === id ? summary : item) : [summary, ...current];
    });
  }, []);

  const showBoard = useCallback((selected: Whiteboard) => {
    observed.current = selected;
    setIncoming(false);
    setBoard(selected);
    setEditorVersion((version) => version + 1);
  }, []);

  const onSaved = useCallback((saved: Whiteboard, apply: boolean, merged: boolean) => {
    updateSummary(saved);
    if (observed.current?.id !== saved.id) return;
    if (apply) showBoard(saved);
    else if (merged) setIncoming(true);
    else observed.current = saved;
  }, [showBoard, updateSummary]);

  const createBoard = useCallback(async () => saveBoard({
    id: crypto.randomUUID(),
    title: untitledBoard,
    updatedAt: Date.now(),
    scene: { elements: [], appState: {}, files: {} },
  }, undefined, owner), [owner]);

  useEffect(() => subscribeToBoards(() => {
    void (async () => {
      const active = observed.current;
      const [summaries, current] = await Promise.all([listBoards(owner), active ? getBoard(active.id, owner) : null]);
      setBoards(summaries);
      if (active && observed.current === active && current && current.revision !== active.revision) setIncoming(true);
    })().catch(() => undefined);
  }), [owner]);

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
        const recent = getRecentBoardId();
        const id = summaries.find((item) => item.id === recent)?.id ?? summaries[0]?.id;
        const selected = id ? await getBoard(id, owner) : await createBoard();
        if (cancelled) return;
        if (!selected) throw new Error('白板不存在');
        setBoards(summaries);
        updateSummary(selected);
        rememberBoard(selected.id);
        showBoard(selected);
      } catch {
        if (!cancelled) setError('无法读取本机白板。');
      } finally {
        if (!cancelled) setBusy(false);
      }
    };
    void initialize();
    return () => { cancelled = true; };
  }, [createBoard, loadAttempt, owner, showBoard, updateSummary]);

  const open = async (id?: string, sync = false) => {
    setBusy(true);
    setError('');
    try {
      await flushRef.current?.();
      if (owner && sync) await syncWhiteboards(owner);
      const selected = id ? await getBoard(id, owner) : await createBoard();
      if (!selected) throw new Error('白板不存在');
      updateSummary(selected);
      rememberBoard(selected.id);
      showBoard(selected);
    } catch {
      setError('无法切换白板，请检查当前白板的保存状态后重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.workspace} aria-label="白板工作区" data-testid="whiteboard-workspace">
      <header className={styles.toolbar}>
        <select aria-label="打开白板" value={board?.id ?? ''} disabled={busy || !board} onChange={(event) => void open(event.target.value)}>
          {!board && <option value="">选择白板</option>}
          {boards.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <button type="button" disabled={busy || !board} onClick={() => void open()}>新建白板</button>
        {owner && <button type="button" disabled={busy || !board} onClick={() => void open(board?.id, true)}>
          {incoming ? '查看同步更新' : '同步白板'}
        </button>}
        <button type="button" onClick={() => {
          void (async () => {
            try {
              await flushRef.current?.();
              onOpenLegacy();
            } catch {
              setError('请先重试保存当前白板。');
            }
          })();
        }}>旧地图</button>
        {syncStatus && <span role="status">
          {syncStatus === 'synced' ? '白板已同步' : syncStatus === 'syncing' ? '正在同步白板…'
            : syncStatus === 'offline' ? '白板等待联网' : '部分白板同步失败，将自动重试'}
        </span>}
      </header>
      {error && <div className={styles.notice} role="alert">
        {error}
        {!board && <button type="button" onClick={() => {
          setError('');
          setBusy(true);
          setLoadAttempt((attempt) => attempt + 1);
        }}>重新加载</button>}
      </div>}
      {board
        ? <BoardEditor key={`${board.id}:${editorVersion}`} board={board} owner={owner} onSaved={onSaved} flushRef={flushRef} />
        : busy && <div className={styles.notice} role="status">正在打开白板…</div>}
    </section>
  );
}
