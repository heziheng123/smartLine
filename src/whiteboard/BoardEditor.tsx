import { CaptureUpdateAction, Excalidraw, MainMenu, hashElementsVersion, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, ExcalidrawProps, ToolType, Zoom } from '@excalidraw/excalidraw/types';
import { Hand, History, LayoutTemplate, Maximize, MousePointer2, PenLine, RotateCcw, Search, Undo2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Dialog } from '@/design/dialogs/Dialog';
import { boardContentIsEqual } from './model';
import { fromBoardContent, listBoardVersions, saveBoard, saveBoardVersion, toBoardContent, type BoardVersion, type Whiteboard } from './repository';
import styles from './WhiteboardWorkspace.module.css';

type SceneChange = Parameters<NonNullable<ExcalidrawProps['onChange']>>;
export type Flush = () => Promise<void>;
export const untitledBoard = '未命名白板';
type Position = { scrollX: number; scrollY: number; zoom: Zoom };

const tools = [
  { type: 'selection', title: '选择', icon: MousePointer2 },
  { type: 'freedraw', title: '画笔', icon: PenLine },
  { type: 'hand', title: '抓手', icon: Hand },
] as const;

function readPosition(key: string): Position | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as Position | null;
    return value && Number.isFinite(value.scrollX) && Number.isFinite(value.scrollY)
      && value.zoom?.value >= 0.1 && value.zoom.value <= 30 ? value : null;
  } catch {
    return null;
  }
}

function savePosition(key: string, value: Position | null) {
  if (!value) return;
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Position is optional. */ }
}

interface BoardEditorProps {
  board: Whiteboard;
  owner?: string;
  flushRef: MutableRefObject<Flush | null>;
  onSaved: (board: Whiteboard, apply: boolean, merged: boolean) => void;
  onInteraction: (busy: boolean) => void;
  onRestoreVersion: (version: BoardVersion) => void;
  onSaveTemplate: (name: string) => Promise<void>;
}

export function BoardEditor({ board, owner, onSaved, onInteraction, onRestoreVersion, onSaveTemplate, flushRef }: BoardEditorProps) {
  const [title, setTitle] = useState(board.title);
  const [status, setStatus] = useState<'saved' | 'saving' | 'error'>('saved');
  const positionKey = `smartline-whiteboard-position:${owner ?? 'local'}:${board.id}`;
  const [initialPosition] = useState(() => readPosition(positionKey));
  const [initialData] = useState(() => ({
    ...board.scene, appState: { ...board.scene.appState, ...initialPosition }, scrollToContent: !initialPosition,
  }));
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [activeTool, setActiveTool] = useState<ToolType>('selection');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [openDialog, setOpenDialog] = useState<'history' | 'template' | null>(null);
  const [versions, setVersions] = useState<BoardVersion[]>([]);
  const [preview, setPreview] = useState<BoardVersion | null>(null);
  const [label, setLabel] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [working, setWorking] = useState(false);
  const canvas = useRef<HTMLDivElement>(null);
  const draft = useRef(board);
  const baseline = useRef(board);
  const pending = useRef<SceneChange | null>(null);
  const lastSignature = useRef('');
  const timer = useRef<number>();
  const positionTimer = useRef<number>();
  const nextPosition = useRef<Position | null>(null);
  const revision = useRef(0);
  const unsaved = useRef(false);
  const pointerDown = useRef(false);
  const textEditing = useRef(false);
  const inFlight = useRef<Promise<void> | null>(null);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    while (inFlight.current) await inFlight.current;
    if (!unsaved.current) return;
    const currentRevision = revision.current;
    const work = (async () => {
      try {
        const scene = pending.current
          ? JSON.parse(serializeAsJSON(...pending.current, 'local')) as Whiteboard['scene']
          : draft.current.scene;
        const edited = { ...draft.current, title: draft.current.title.trim() || untitledBoard, scene, updatedAt: Date.now() };
        const saved = await saveBoard(edited, baseline.current, owner);
        const merged = !boardContentIsEqual(toBoardContent(edited), toBoardContent(saved));
        if (!merged) baseline.current = saved;
        if (currentRevision === revision.current) {
          pending.current = null;
          unsaved.current = false;
          draft.current = saved;
          setStatus('saved');
        }
        onSaved(saved, merged && currentRevision === revision.current, merged);
      } catch (error) {
        if (currentRevision === revision.current) setStatus('error');
        throw error;
      }
    })();
    inFlight.current = work;
    try { await work; } finally { inFlight.current = null; }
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
      if (document.visibilityState === 'hidden') {
        savePosition(positionKey, nextPosition.current);
        flushInBackground();
      }
    };
    const saveOnExit = () => {
      savePosition(positionKey, nextPosition.current);
      flushInBackground();
    };
    document.addEventListener('visibilitychange', saveOnHide);
    window.addEventListener('pagehide', saveOnExit);
    return () => {
      document.removeEventListener('visibilitychange', saveOnHide);
      window.removeEventListener('pagehide', saveOnExit);
      window.clearTimeout(positionTimer.current);
      flushRef.current = null;
      onInteraction(false);
      saveOnExit();
    };
  }, [flush, flushInBackground, flushRef, onInteraction, positionKey]);

  useEffect(() => {
    if (!api || initialPosition || !initialData.elements?.length || !matchMedia('(max-width: 600px)').matches) return;
    let fitted = false;
    const fitOnOpen = () => {
      if (fitted || api.getAppState().isLoading) return;
      fitted = true;
      api.scrollToContent(undefined, { fitToViewport: true, viewportZoomFactor: 0.86 });
    };
    const unsubscribe = api.onChange(fitOnOpen);
    fitOnOpen();
    return unsubscribe;
  }, [api, initialData, initialPosition]);

  const handleChange = (...change: SceneChange) => {
    const [elements, appState, files] = change;
    if (appState.isLoading) return;
    if (appState.activeTool.type !== 'custom') setActiveTool(appState.activeTool.type);
    const isEditingText = Boolean(appState.editingTextElement);
    if (isEditingText !== textEditing.current) {
      textEditing.current = isEditingText;
      onInteraction(pointerDown.current || isEditingText);
    }
    const signature = JSON.stringify([
      hashElementsVersion(elements), appState.viewBackgroundColor, appState.gridSize,
      appState.gridModeEnabled, Object.keys(files),
    ]);
    if (lastSignature.current === signature) return;
    const readyBefore = Boolean(lastSignature.current);
    lastSignature.current = signature;
    if (!readyBefore && hashElementsVersion(initialData.elements ?? []) === hashElementsVersion(elements)
      && Object.keys(initialData.files ?? {}).join() === Object.keys(files).join()
      && (initialData.appState?.viewBackgroundColor ?? '#ffffff') === appState.viewBackgroundColor
      && Boolean(initialData.appState?.gridModeEnabled) === appState.gridModeEnabled) return;
    pending.current = change;
    scheduleSave();
  };

  const changePointer = (down: boolean) => {
    pointerDown.current = down;
    onInteraction(down || textEditing.current);
  };
  const fit = () => api?.scrollToContent(undefined, { fitToViewport: true, viewportZoomFactor: 0.86, animate: true });
  const undo = () => {
    const target = canvas.current?.querySelector<HTMLElement>('.excalidraw');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    target?.focus();
    target?.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'z', code: 'KeyZ', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true,
    }));
  };
  const term = query.trim().toLocaleLowerCase();
  const results = term ? (api?.getSceneElements() ?? []).flatMap((element) => (
    element.type === 'text' && element.text.toLocaleLowerCase().includes(term) ? [{ element, text: element.text }] : []
  )) : [];

  const showHistory = async () => {
    setLabel('');
    setDialogError('');
    setPreview(null);
    setVersions([]);
    setOpenDialog('history');
    try {
      await flush();
      setVersions(await listBoardVersions(board.id, owner));
    } catch { setDialogError('无法读取版本，请先重试保存。'); }
  };

  const saveSnapshot = async () => {
    setWorking(true);
    setDialogError('');
    try {
      await flush();
      await saveBoardVersion(board.id, label, owner);
      setLabel('');
      setVersions(await listBoardVersions(board.id, owner));
    } catch { setDialogError('版本保存失败，请重试。'); } finally { setWorking(false); }
  };

  return (
    <>
      <div className={styles.document}>
        <input
          aria-label="白板名称"
          maxLength={120}
          value={title}
          onFocus={() => onInteraction(true)}
          onChange={(event) => {
            setTitle(event.target.value);
            draft.current = { ...draft.current, title: event.target.value };
            scheduleSave();
          }}
          onBlur={() => { setTitle(title.trim() || untitledBoard); onInteraction(pointerDown.current || textEditing.current); }}
        />
        <span role="status">{status === 'error' ? '保存失败' : status === 'saving' ? '保存中…' : '已保存到此设备'}</span>
        {status === 'error' && <button type="button" onClick={flushInBackground}>重试保存</button>}
        <div className={styles.editorActions}>
          <button type="button" aria-label="搜索画布文字" title="搜索画布文字" aria-expanded={searchOpen}
            onClick={() => { setSearchOpen((value) => !value); setQuery(''); }}><Search size={16} /></button>
          <button type="button" aria-label="版本历史" title="版本历史" onClick={() => void showHistory()}><History size={16} /><span>版本历史</span></button>
          <button type="button" aria-label="保存为模板" title="保存为模板" onClick={() => { setLabel(`${title.slice(0, 105)}模板`); setDialogError(''); setOpenDialog('template'); }}>
            <LayoutTemplate size={16} /><span>保存为模板</span>
          </button>
        </div>
      </div>
      <div className={styles.canvas} data-testid="whiteboard-canvas" ref={canvas} onPointerCancel={() => changePointer(false)}>
        <Excalidraw
          initialData={initialData}
          name={title.trim() || untitledBoard}
          langCode="zh-CN"
          handleKeyboardGlobally={false}
          validateEmbeddable={false}
          excalidrawAPI={setApi}
          onChange={handleChange}
          onPointerDown={() => changePointer(true)}
          onPointerUp={() => changePointer(false)}
          onScrollChange={(scrollX, scrollY, zoom) => {
            nextPosition.current = { scrollX, scrollY, zoom };
            window.clearTimeout(positionTimer.current);
            positionTimer.current = window.setTimeout(() => savePosition(positionKey, nextPosition.current), 200);
          }}
        >
          <MainMenu>
            <MainMenu.DefaultItems.LoadScene />
            <MainMenu.DefaultItems.SaveAsImage />
            <MainMenu.DefaultItems.Export />
            <MainMenu.DefaultItems.ClearCanvas />
            <MainMenu.DefaultItems.ChangeCanvasBackground />
          </MainMenu>
        </Excalidraw>
        {searchOpen && <section aria-label="搜索画布" className={styles.canvasSearch}>
          <div className={styles.searchField}>
            <Search size={15} aria-hidden="true" />
            <input autoFocus aria-label="输入画布关键词" value={query} placeholder="搜索白板上的文字"
              onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setSearchOpen(false); }} />
            <button type="button" aria-label="关闭画布搜索" onClick={() => setSearchOpen(false)}><X size={16} /></button>
          </div>
          {!!term && <p role="status">{results.length ? `找到 ${results.length} 处文字` : '没有找到匹配文字'}</p>}
          {results.map(({ element, text }) => <button type="button" key={element.id} className={styles.searchResult} onClick={() => {
            api?.updateScene({ appState: { selectedElementIds: { [element.containerId ?? element.id]: true } },
              captureUpdate: CaptureUpdateAction.NEVER });
            api?.scrollToContent(element, { animate: true });
          }}>{text}</button>)}
        </section>}
      </div>
      <div className={styles.quickTools} role="toolbar" aria-label="手机画布工具">
        {tools.map(({ type, title: toolTitle, icon: Icon }) => <button type="button" key={type} aria-pressed={activeTool === type}
          onClick={() => api?.setActiveTool({ type })}><Icon size={19} />{toolTitle}</button>)}
        <button type="button" onClick={undo}><Undo2 size={19} />撤销</button>
        <button type="button" onClick={fit}><Maximize size={19} />全图</button>
        <button type="button" disabled={!initialPosition} onClick={() => {
          if (initialPosition) api?.updateScene({ appState: initialPosition, captureUpdate: CaptureUpdateAction.NEVER });
        }}><RotateCcw size={19} />上次位置</button>
      </div>
      {openDialog === 'history' && <Dialog title="版本历史" onCancel={() => setOpenDialog(null)} cancelLabel="关闭"
        errors={dialogError ? [dialogError] : []} overlayClassName={styles.libraryOverlay}>
        <p className={styles.historyCaption}>版本保存在此设备。恢复时会新建白板副本。</p>
        <div className={styles.libraryBar}>
          <label className={styles.searchField}>
            <input aria-label="版本名称" value={label} maxLength={80} placeholder="版本名称（可选）" onChange={(event) => setLabel(event.target.value)} />
          </label>
          <button className={styles.primaryButton} type="button" disabled={working} onClick={() => void saveSnapshot()}>保存当前版本</button>
        </div>
        <div className={styles.versions}>
          <ul>
            {versions.map((version) => <li key={version.id}>
              <button type="button" onClick={() => setPreview(version)} aria-pressed={preview?.id === version.id}>
                <strong>{version.label}</strong><small>{new Date(version.createdAt).toLocaleString('zh-CN')}</small>
              </button>
            </li>)}
          </ul>
          {preview && <div className={styles.versionPreview}>
            <div className={styles.versionCanvas}>
              <Excalidraw key={preview.id} initialData={{ ...fromBoardContent(preview.board).scene, scrollToContent: true }}
                viewModeEnabled zenModeEnabled langCode="zh-CN" validateEmbeddable={false} />
            </div>
            <button type="button" className={styles.primaryButton} onClick={() => onRestoreVersion(preview)}>恢复为白板副本</button>
          </div>}
        </div>
        {!versions.length && <p className={styles.empty}>暂无版本</p>}
      </Dialog>}
      {openDialog === 'template' && <Dialog title="保存为模板" onCancel={() => setOpenDialog(null)} canSubmit={Boolean(label.trim()) && !working}
        errors={dialogError ? [dialogError] : []} onSubmit={() => {
          setWorking(true);
          setDialogError('');
          void onSaveTemplate(label).then(() => setOpenDialog(null), () => setDialogError('模板保存失败，请重试。'))
            .finally(() => setWorking(false));
        }}>
        <label className={styles.searchField}>
          <input aria-label="模板名称" maxLength={120} value={label} onChange={(event) => setLabel(event.target.value)} />
        </label>
      </Dialog>}
    </>
  );
}
