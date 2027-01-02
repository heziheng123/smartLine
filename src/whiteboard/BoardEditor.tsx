import {
  CaptureUpdateAction, Excalidraw, MainMenu, convertToExcalidrawElements, exportToBlob, hashElementsVersion, serializeAsJSON,
} from '@excalidraw/excalidraw';
import type { BinaryFileData, DataURL, ExcalidrawImperativeAPI, ExcalidrawProps, ToolType, Zoom } from '@excalidraw/excalidraw/types';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BringToFront, Check, Circle, Copy, Diamond, Download, Eraser, Frame, Hand, History,
  Image as ImageIcon, Layers, LayoutTemplate, Link2, Lock, Maximize, Minus, MoreHorizontal, MousePointer2, Palette, PenLine,
  RectangleHorizontal, Redo2, Search, SendToBack, Shapes, Sparkles, Trash2, Type, Undo2, Unlock, X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Dialog } from '@/design/dialogs/Dialog';
import { boardContentIsEqual } from './model';
import { randomUUID } from './platform';
import { fromBoardContent, listBoardVersions, saveBoard, saveBoardVersion, toBoardContent, type BoardVersion, type Whiteboard } from './repository';
import { MobileRow, MobileSheet, VersionThumb } from './WhiteboardMobile';
import styles from './WhiteboardWorkspace.module.css';

type SceneChange = Parameters<NonNullable<ExcalidrawProps['onChange']>>;
export type Flush = () => Promise<void>;
export const untitledBoard = '未命名白板';
type Position = { scrollX: number; scrollY: number; zoom: Zoom };
type MobileSheetName = null | 'shapes' | 'layers' | 'more' | 'history' | 'template' | 'rename' | 'background';
type ArrangeMode = 'front' | 'back' | 'forward' | 'backward';

const shapeTiles: { type: ToolType; label: string; icon: typeof Circle }[] = [
  { type: 'rectangle', label: '矩形', icon: RectangleHorizontal },
  { type: 'diamond', label: '菱形', icon: Diamond },
  { type: 'ellipse', label: '椭圆', icon: Circle },
  { type: 'arrow', label: '箭头', icon: ArrowRight },
  { type: 'line', label: '线条', icon: Minus },
  { type: 'frame', label: '画框', icon: Frame },
  { type: 'image', label: '图片', icon: ImageIcon },
  { type: 'embeddable', label: '嵌入网页', icon: Link2 },
];
const shapeToolTypes: ToolType[] = ['rectangle', 'diamond', 'ellipse', 'arrow', 'line', 'frame', 'embeddable', 'magicframe', 'image'];
const backgrounds = [
  { color: '#ffffff', label: '白色' }, { color: '#fbf7ec', label: '暖白' }, { color: '#f3f4f6', label: '浅灰' },
  { color: '#f5f3ff', label: '浅紫' }, { color: '#121212', label: '墨黑' },
];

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
  phone?: boolean;
  error?: string;
  boardCount?: number;
  cloudLabel?: string;
  onBack?: () => void;
}

export function BoardEditor({ board, owner, onSaved, onInteraction, onRestoreVersion, onSaveTemplate, flushRef,
  phone = false, error: canvasError = '', boardCount = 0, cloudLabel, onBack }: BoardEditorProps) {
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
  const [mobileSheet, setMobileSheet] = useState<MobileSheetName>(null);
  const [selectedCount, setSelectedCount] = useState(0);
  const [lockedCount, setLockedCount] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [styleOpen, setStyleOpen] = useState(false);
  const [elementCount, setElementCount] = useState(() => board.scene.elements?.filter((element) => !element.isDeleted).length ?? 0);
  const [renameValue, setRenameValue] = useState(board.title);
  const [bgColor, setBgColor] = useState(board.scene.appState?.viewBackgroundColor ?? '#ffffff');
  const [toast, setToast] = useState('');
  const selectedRef = useRef(0);
  const lockedRef = useRef(0);
  const styleRef = useRef(false);
  const popupRef = useRef(false);
  const historyPending = useRef<{ kind: 'undo' | 'redo'; timer: number } | null>(null);
  const elementCountRef = useRef(elementCount);
  const canvas = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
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
    if (!phone || !api || initialPosition || !initialData.elements?.length) return;
    let fitted = false;
    const fitOnOpen = () => {
      if (fitted || api.getAppState().isLoading || !api.getAppState().width) return;
      fitted = true;
      api.scrollToContent(undefined, { fitToViewport: true, viewportZoomFactor: 0.86 });
    };
    const timers = [window.setTimeout(fitOnOpen, 60), window.setTimeout(fitOnOpen, 360)];
    const unsubscribe = api.onChange(fitOnOpen);
    fitOnOpen();
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      unsubscribe();
    };
  }, [api, initialData, initialPosition, phone]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const handleChange = (...change: SceneChange) => {
    const [elements, appState, files] = change;
    if (appState.isLoading) return;
    if (appState.activeTool.type !== 'custom') setActiveTool(appState.activeTool.type);
    const selected = elements.reduce((count, element) => (
      !element.isDeleted && appState.selectedElementIds[element.id] ? count + 1 : count
    ), 0);
    if (selected !== selectedRef.current) {
      selectedRef.current = selected;
      setSelectedCount(selected);
    }
    const menuOpen = appState.openMenu === 'shape';
    if (menuOpen !== styleRef.current) {
      styleRef.current = menuOpen;
      setStyleOpen(menuOpen);
    }
    // 手机端颜色/字体等 popup 会盖住底部样式面板，打开时自动收起面板，避免互相遮挡
    const popupOpen = Boolean((appState as { openPopup?: unknown }).openPopup);
    if (phone && popupOpen !== popupRef.current) {
      popupRef.current = popupOpen;
      if (popupOpen) {
        window.setTimeout(() => {
          try {
            if (api?.getAppState().openMenu === 'shape') api.updateScene({ appState: { openMenu: null } });
          } catch { /* 忽略已卸载的 API */ }
        }, 120);
      }
    }
    const liveCount = elements.reduce((count, element) => element.isDeleted ? count : count + 1, 0);
    if (liveCount !== elementCountRef.current) {
      elementCountRef.current = liveCount;
      setElementCount(liveCount);
    }
    const locked = elements.reduce((count, element) => (!element.isDeleted && element.locked ? count + 1 : count), 0);
    if (locked !== lockedRef.current) {
      lockedRef.current = locked;
      setLockedCount(locked);
    }
    const isEditingText = Boolean(appState.editingTextElement);
    if (isEditingText !== textEditing.current) {
      textEditing.current = isEditingText;
      onInteraction(pointerDown.current || isEditingText);
    }
    const signature = JSON.stringify([
      hashElementsVersion(elements), elements.map((element) => element.id).join(','),
      appState.viewBackgroundColor, appState.gridSize,
      appState.gridModeEnabled, Object.keys(files),
    ]);
    if (lastSignature.current === signature) return;
    const readyBefore = Boolean(lastSignature.current);
    lastSignature.current = signature;
    if (!readyBefore && hashElementsVersion(initialData.elements ?? []) === hashElementsVersion(elements)
      && Object.keys(initialData.files ?? {}).join() === Object.keys(files).join()
      && (initialData.appState?.viewBackgroundColor ?? '#ffffff') === appState.viewBackgroundColor
      && Boolean(initialData.appState?.gridModeEnabled) === appState.gridModeEnabled) return;
    const pendingHistory = historyPending.current;
    if (pendingHistory) {
      window.clearTimeout(pendingHistory.timer);
      historyPending.current = null;
      if (pendingHistory.kind === 'undo') setCanRedo(true);
      else setCanUndo(true);
    } else if (readyBefore) {
      setCanUndo(true);
      setCanRedo(false);
    }
    pending.current = change;
    scheduleSave();
  };

  const changePointer = (down: boolean) => {
    pointerDown.current = down;
    onInteraction(down || textEditing.current);
  };
  const fit = () => api?.scrollToContent(undefined, { fitToViewport: true, viewportZoomFactor: 0.86, animate: true });
  const pressKey = (key: string, code: string, options: { shift?: boolean; mod?: boolean } = {}) => {
    const target = canvas.current?.querySelector<HTMLElement>('.excalidraw');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const mod = options.mod ?? true;
    target?.focus({ preventScroll: true });
    target?.dispatchEvent(new KeyboardEvent('keydown', {
      key, code, ctrlKey: mod && !mac, metaKey: mod && mac, shiftKey: Boolean(options.shift), bubbles: true, cancelable: true,
    }));
  };
  const runHistory = (kind: 'undo' | 'redo') => {
    if (historyPending.current) window.clearTimeout(historyPending.current.timer);
    const timer = window.setTimeout(() => {
      if (historyPending.current?.timer !== timer) return;
      historyPending.current = null;
      if (kind === 'undo') setCanUndo(false); else setCanRedo(false);
    }, 360);
    historyPending.current = { kind, timer };
    if (kind === 'undo') pressKey('z', 'KeyZ'); else pressKey('z', 'KeyZ', { shift: true });
  };
  const undo = () => runHistory('undo');
  const redo = () => runHistory('redo');
  const duplicateSelection = () => pressKey('d', 'KeyD');
  const deleteSelection = () => pressKey('Delete', 'Delete', { mod: false });
  const chosenIds = () => new Set(Object.entries(api?.getAppState().selectedElementIds ?? {})
    .filter(([, on]) => on).map(([id]) => id));
  const arrangeSelection = (mode: ArrangeMode) => {
    if (!api) return;
    const chosen = chosenIds();
    if (!chosen.size) return;
    const all = api.getSceneElementsIncludingDeleted();
    const live = all.filter((element) => !element.isDeleted);
    const before = [...live];
    if (mode === 'front' || mode === 'back') {
      const picked = live.filter((element) => chosen.has(element.id));
      if (!picked.length) return;
      const rest = live.filter((element) => !chosen.has(element.id));
      live.length = 0;
      live.push(...(mode === 'front' ? [...rest, ...picked] : [...picked, ...rest]));
    } else if (mode === 'forward') {
      for (let index = live.length - 2; index >= 0; index -= 1) {
        if (chosen.has(live[index].id) && !chosen.has(live[index + 1].id)) {
          [live[index], live[index + 1]] = [live[index + 1], live[index]];
        }
      }
    } else {
      for (let index = 1; index < live.length; index += 1) {
        if (chosen.has(live[index].id) && !chosen.has(live[index - 1].id)) {
          [live[index], live[index - 1]] = [live[index - 1], live[index]];
        }
      }
    }
    if (live.every((element, index) => element === before[index])) return;
    let cursor = 0;
    const next = all.map((element) => (element.isDeleted ? element : live[cursor++]));
    api.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
  };
  const touchLock = (chosen: Set<string>, locked: boolean) => {
    if (!api) return false;
    let touched = false;
    const next = api.getSceneElementsIncludingDeleted().map((element) => {
      if (element.isDeleted || !chosen.has(element.id) || element.locked === locked) return element;
      touched = true;
      return { ...element, locked, version: element.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) };
    });
    if (!touched) return false;
    api.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    return true;
  };
  const lockSelection = () => {
    const chosen = chosenIds();
    if (chosen.size && touchLock(chosen, true)) {
      api?.updateScene({ appState: { selectedElementIds: {} } });
      setMobileSheet(null);
      setToast('已锁定，可在「白板操作」里解锁');
    }
  };
  const unlockAll = () => {
    const locked = new Set((api?.getSceneElementsIncludingDeleted() ?? [])
      .filter((element) => !element.isDeleted && element.locked).map((element) => element.id));
    if (locked.size) touchLock(locked, false);
    setMobileSheet(null);
    setToast('已解锁全部对象');
  };
  const pickTool = (type: ToolType) => {
    api?.setActiveTool({ type });
    setMobileSheet(null);
  };
  const insertImage = () => {
    setMobileSheet(null);
    fileInput.current?.click();
  };
  const MAX_IMAGE_SIDE = 1600;
  const readImageFile = (file: File) => {
    if (!file.type.startsWith('image/')) { setToast('请选择图片文件。'); return; }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const natural = { width: image.naturalWidth || image.width, height: image.naturalHeight || image.height };
        if (!natural.width || !natural.height) { setToast('无法读取这张图片。'); return; }
        const ratio = Math.min(1, MAX_IMAGE_SIDE / Math.max(natural.width, natural.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(natural.width * ratio));
        canvas.height = Math.max(1, Math.round(natural.height * ratio));
        const context = canvas.getContext('2d');
        if (!context) { setToast('无法处理这张图片。'); return; }
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const dataURL = canvas.toDataURL('image/png');
        const state = api?.getAppState();
        if (!api || !state) return;
        const zoom = state.zoom.value;
        const centerX = (state.width / 2 - state.offsetLeft) / zoom - state.scrollX;
        const centerY = (state.height / 2 - state.offsetTop) / zoom - state.scrollY;
        const fit = Math.min(1, (state.width * 0.72) / zoom / canvas.width, (state.height * 0.58) / zoom / canvas.height);
        const width = canvas.width * fit;
        const height = canvas.height * fit;
        const fileId = randomUUID() as BinaryFileData['id'];
        api.addFiles([{ id: fileId, mimeType: 'image/png', dataURL: dataURL as DataURL, created: Date.now() }]);
        const [element] = convertToExcalidrawElements([{
          type: 'image', x: centerX - width / 2, y: centerY - height / 2, width, height, fileId,
        }]);
        api.updateScene({
          elements: [...api.getSceneElements(), element],
          appState: { selectedElementIds: { [element.id]: true } },
        });
        api.setActiveTool({ type: 'selection' });
        setActiveTool('selection');
        setMobileSheet(null);
      } catch {
        setToast('插入图片失败，请重试。');
      }
    };
    image.onerror = () => { URL.revokeObjectURL(url); setToast('无法读取这张图片。'); };
    image.src = url;
  };
  const toggleStyle = () => {
    if (!api) return;
    const next = !styleRef.current;
    api.updateScene({ appState: { openMenu: next ? 'shape' : null } });
    styleRef.current = next;
    setStyleOpen(next);
  };
  const clearCanvas = () => {
    if (!api) return;
    api.updateScene({ elements: [], appState: { selectedElementIds: {} }, captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    setMobileSheet(null);
  };
  const chooseBackground = (color: string) => {
    api?.updateScene({ appState: { viewBackgroundColor: color } });
    setBgColor(color);
    setMobileSheet(null);
  };
  const exportImage = async () => {
    if (!api) return;
    setMobileSheet(null);
    try {
      const blob = await exportToBlob({
        elements: api.getSceneElements(), files: api.getFiles(), appState: api.getAppState(),
        exportPadding: 16, maxWidthOrHeight: 2048,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${(title.trim() || untitledBoard).slice(0, 80)}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch { setToast('导出图片失败，请重试。'); }
  };
  const applyRename = () => {
    const next = renameValue.trim();
    if (!next) return;
    setTitle(next);
    draft.current = { ...draft.current, title: next };
    scheduleSave();
    setMobileSheet(null);
  };
  const term = query.trim().toLocaleLowerCase();
  const results = term ? (api?.getSceneElements() ?? []).flatMap((element) => (
    element.type === 'text' && element.text.toLocaleLowerCase().includes(term) ? [{ element, text: element.text }] : []
  )) : [];

  const loadVersions = async (autoSelect: boolean) => {
    setLabel('');
    setDialogError('');
    setPreview(null);
    setVersions([]);
    try {
      await flush();
      const list = await listBoardVersions(board.id, owner);
      setVersions(list);
      if (autoSelect) setPreview(list[0] ?? null);
    } catch { setDialogError('无法读取版本，请先重试保存。'); }
  };
  const showHistory = async () => {
    setOpenDialog('history');
    await loadVersions(false);
  };
  const showMobileHistory = async () => {
    setMobileSheet('history');
    await loadVersions(true);
  };

  const saveSnapshot = async () => {
    setWorking(true);
    setDialogError('');
    try {
      await flush();
      await saveBoardVersion(board.id, label, owner);
      setLabel('');
      const latest = await listBoardVersions(board.id, owner);
      setVersions(latest);
      if (phone) setPreview(latest[0] ?? null);
    } catch { setDialogError('版本保存失败，请重试。'); } finally { setWorking(false); }
  };

  const tone = status === 'saving' ? 'saving' : status === 'error' ? 'error'
    : cloudLabel && /失败|等待|正在/.test(cloudLabel) ? 'pending' : 'synced';
  const toneClass = tone === 'saving' ? styles.mToneSaving : tone === 'error' ? styles.mToneError
    : tone === 'pending' ? styles.mTonePending : styles.mToneSynced;
  const remoteStatus = status === 'saving' ? '保存中…' : status === 'error' ? '保存失败' : cloudLabel ?? '已保存到此设备';

  const renderExcalidraw = (withMenu: boolean) => (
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
      {withMenu && <MainMenu>
        <MainMenu.DefaultItems.LoadScene />
        <MainMenu.DefaultItems.SaveAsImage />
        <MainMenu.DefaultItems.Export />
        <MainMenu.DefaultItems.ClearCanvas />
        <MainMenu.DefaultItems.ChangeCanvasBackground />
      </MainMenu>}
    </Excalidraw>
  );

  const searchPanel = (resultClass: string, fieldClass: string, inputSize: number) => (
    <section aria-label="搜索画布" className={resultClass === styles.mSearchResult ? styles.mSearchPanel : styles.canvasSearch}>
      <div className={fieldClass}>
        <Search size={inputSize} aria-hidden="true" />
        <input autoFocus aria-label="输入画布关键词" value={query} placeholder="搜索白板上的文字"
          onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setSearchOpen(false); }} />
        <button type="button" aria-label="关闭画布搜索" onClick={() => setSearchOpen(false)}><X size={inputSize + 1} /></button>
      </div>
      {!!term && <p role="status">{results.length ? `找到 ${results.length} 处文字` : '没有找到匹配文字'}</p>}
      {results.map(({ element, text }) => <button type="button" key={element.id} className={resultClass} onClick={() => {
        api?.updateScene({ appState: { selectedElementIds: { [element.containerId ?? element.id]: true } },
          captureUpdate: CaptureUpdateAction.NEVER });
        api?.scrollToContent(element, { animate: true });
      }}>{text}</button>)}
    </section>
  );

  if (phone) {
    return <>
      <div className={`${styles.phoneCanvas} ${styles.phoneCanvasRoot}`} data-testid="whiteboard-mobile-canvas">
        <header className={styles.mTop}>
          <button type="button" className={styles.mNavBtn} aria-label="返回白板库" onClick={() => onBack?.()}><ArrowLeft size={22} /></button>
          <button type="button" className={styles.mTitleBtn} aria-label="重命名白板"
            onClick={() => { setRenameValue(title); setMobileSheet('rename'); }}>
            <strong>{title}</strong>
            <small className={toneClass}><i aria-hidden="true" />{remoteStatus}</small>
          </button>
          <button type="button" className={styles.mNavBtn} aria-label="白板操作" onClick={() => setMobileSheet('more')}><MoreHorizontal size={21} /></button>
        </header>
        {canvasError && <div className={styles.mCanvasAlert} role="alert">{canvasError}</div>}
        {toast && <div className={styles.mToast} role="alert">{toast}</div>}
        <div className={styles.mCanvasWrap} data-testid="whiteboard-canvas" ref={canvas} onPointerCancel={() => changePointer(false)}>
          <input ref={fileInput} type="file" accept="image/*" hidden aria-hidden="true" tabIndex={-1}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) readImageFile(file);
            }} />
          {renderExcalidraw(false)}
          {searchOpen && searchPanel(styles.mSearchResult, styles.mSearchField, 17)}
          {elementCount === 0 && <p className={styles.mCanvasHint}><Sparkles size={14} aria-hidden="true" />双击写字 · 底部选工具开始画</p>}
          {selectedCount > 0 && <div className={styles.mContext} role="toolbar" aria-label="选中对象操作">
            <button type="button" aria-label="样式" aria-pressed={styleOpen} onClick={toggleStyle}
              className={`${styles.mCtxBtn}${styleOpen ? ` ${styles.mCtxBtnOn}` : ''}`}><Palette size={18} /><span>样式</span></button>
            <button type="button" aria-label="复制" className={styles.mCtxBtn} onClick={duplicateSelection}><Copy size={18} /><span>复制</span></button>
            <button type="button" aria-label="图层" aria-haspopup="dialog" className={styles.mCtxBtn}
              onClick={() => { if (styleRef.current) toggleStyle(); setMobileSheet('layers'); }}><Layers size={18} /><span>图层</span></button>
            <span className={styles.mCtxSep} aria-hidden="true" />
            <button type="button" aria-label="删除" className={`${styles.mCtxBtn} ${styles.mCtxBtnDanger}`} onClick={deleteSelection}><Trash2 size={18} /><span>删除</span></button>
          </div>}
          {selectedCount === 0 && <button type="button" className={styles.mFit} aria-label="全图" onClick={fit}>
            <Maximize size={15} /><span>全图</span>
          </button>}
          <div className={styles.mDock} role="toolbar" aria-label="画布工具">
            <button type="button" aria-label="选择" aria-pressed={activeTool === 'selection'} onClick={() => pickTool('selection')}
              className={`${styles.mDockBtn}${activeTool === 'selection' ? ` ${styles.mDockBtnOn}` : ''}`}><MousePointer2 size={20} /><span>选择</span></button>
            <button type="button" aria-label="画笔" aria-pressed={activeTool === 'freedraw'} onClick={() => pickTool('freedraw')}
              className={`${styles.mDockBtn}${activeTool === 'freedraw' ? ` ${styles.mDockBtnOn}` : ''}`}><PenLine size={20} /><span>画笔</span></button>
            <button type="button" aria-label="文字" aria-pressed={activeTool === 'text'} onClick={() => pickTool('text')}
              className={`${styles.mDockBtn}${activeTool === 'text' ? ` ${styles.mDockBtnOn}` : ''}`}><Type size={20} /><span>文字</span></button>
            <button type="button" aria-label="形状" aria-pressed={shapeToolTypes.includes(activeTool)} aria-haspopup="dialog"
              onClick={() => setMobileSheet('shapes')}
              className={`${styles.mDockBtn}${shapeToolTypes.includes(activeTool) ? ` ${styles.mDockBtnOn}` : ''}`}><Shapes size={20} /><span>形状</span></button>
            <button type="button" aria-label="橡皮" aria-pressed={activeTool === 'eraser'} onClick={() => pickTool('eraser')}
              className={`${styles.mDockBtn}${activeTool === 'eraser' ? ` ${styles.mDockBtnOn}` : ''}`}><Eraser size={20} /><span>橡皮</span></button>
            <span className={styles.mDockSep} aria-hidden="true" />
            <button type="button" aria-label="撤销" className={styles.mDockBtn} disabled={!canUndo} onClick={undo}><Undo2 size={20} /><span>撤销</span></button>
            <button type="button" aria-label="重做" className={styles.mDockBtn} disabled={!canRedo} onClick={redo}><Redo2 size={20} /><span>重做</span></button>
          </div>
        </div>
      </div>

      {mobileSheet === 'shapes' && <MobileSheet title="形状与更多" subtitle="点一个工具，立刻回到画布开始画" onClose={() => setMobileSheet(null)}>
        <div className={styles.mTiles}>
          {shapeTiles.map(({ type, label: tileLabel, icon: Icon }) => {
            const on = type !== 'image' && activeTool === type;
            return <button type="button" key={type} className={`${styles.mTile}${on ? ` ${styles.mTileOn}` : ''}`} aria-pressed={on}
              onClick={() => { if (type === 'image') insertImage(); else pickTool(type); }}><Icon size={23} /><span>{tileLabel}</span></button>;
          })}
        </div>
        <div className={styles.mSheetCard}>
          <MobileRow icon={<Sparkles size={19} />} label="激光笔" hint="只在讲解时显示轨迹" pressed={activeTool === 'laser'} onClick={() => pickTool('laser')} />
          <MobileRow icon={<Hand size={19} />} label="抓手" hint="单指拖动画布" pressed={activeTool === 'hand'} onClick={() => pickTool('hand')} />
        </div>
      </MobileSheet>}

      {mobileSheet === 'layers' && <MobileSheet title="图层与排列" subtitle={`${selectedCount} 个选中对象`} onClose={() => setMobileSheet(null)}>
        <div className={styles.mSheetCard}>
          <MobileRow icon={<BringToFront size={19} />} label="置于顶层" hint="盖住其他对象"
            onClick={() => { arrangeSelection('front'); setMobileSheet(null); }} />
          <MobileRow icon={<ArrowUp size={19} />} label="上移一层" onClick={() => arrangeSelection('forward')} />
          <MobileRow icon={<ArrowDown size={19} />} label="下移一层" onClick={() => arrangeSelection('backward')} />
          <MobileRow icon={<SendToBack size={19} />} label="置于底层" hint="垫在其他对象下"
            onClick={() => { arrangeSelection('back'); setMobileSheet(null); }} />
        </div>
        <div className={styles.mSheetCard}>
          <MobileRow icon={<Lock size={19} />} label="锁定对象" hint="固定位置，避免误触" onClick={lockSelection} />
        </div>
        <p className={styles.mSheetHint}>锁定后可随时在「白板操作」里一键解锁全部对象。</p>
      </MobileSheet>}

      {mobileSheet === 'more' && <MobileSheet title="白板操作" subtitle={`${title} · ${elementCount} 个元素`} onClose={() => setMobileSheet(null)}>
        <div className={styles.mSheetLabel}>白板</div>
        <div className={styles.mSheetCard}>
          <MobileRow icon={<Shapes size={19} />} label="切换白板" hint={`${boardCount} 张`} onClick={() => { setMobileSheet(null); onBack?.(); }} />
          <MobileRow icon={<Search size={19} />} label="搜索画布文字" onClick={() => { setMobileSheet(null); setSearchOpen(true); setQuery(''); }} />
          <MobileRow icon={<History size={19} />} label="版本历史" onClick={() => void showMobileHistory()} />
        </div>
        <div className={styles.mSheetLabel}>画布</div>
        <div className={styles.mSheetCard}>
          <MobileRow icon={<LayoutTemplate size={19} />} label="保存为模板" onClick={() => {
            setLabel(`${title.slice(0, 105)}模板`); setDialogError(''); setMobileSheet('template');
          }} />
          <MobileRow icon={<Download size={19} />} label="导出为图片" onClick={() => void exportImage()} />
          <MobileRow icon={<Palette size={19} />} label="画布背景颜色" onClick={() => setMobileSheet('background')} />
          {lockedCount > 0 && <MobileRow icon={<Unlock size={19} />} label="解锁全部对象" hint={`${lockedCount} 个已锁定`} onClick={unlockAll} />}
          <MobileRow icon={<Trash2 size={19} />} label="清空画布" danger hint="可撤销" onClick={clearCanvas} />
        </div>
        <div className={styles.mSheetCard}>
          <div className={styles.mSyncNote}><i className={tone === 'error' ? styles.mDotError : tone === 'synced' ? '' : styles.mDotPending} />
            <span>{remoteStatus}{tone === 'error' && <button type="button" className={styles.mSyncRetry} onClick={flushInBackground}>重试保存</button>}</span>
          </div>
        </div>
      </MobileSheet>}

      {mobileSheet === 'history' && <MobileSheet title="版本历史" subtitle="版本保存在此设备；恢复时会新建白板副本" onClose={() => setMobileSheet(null)}>
        {dialogError && <p className={styles.mSheetError} role="alert">{dialogError}</p>}
        <button type="button" className={`${styles.mPrimary} ${styles.mPrimarySoft}`} disabled={working} onClick={() => void saveSnapshot()}>保存当前版本</button>
        {versions.length ? <div className={styles.mSheetCard}>
          {versions.map((version) => <button type="button" key={version.id} aria-pressed={preview?.id === version.id}
            className={`${styles.mVer}${preview?.id === version.id ? ` ${styles.mVerCur}` : ''}`} onClick={() => setPreview(version)}>
            <VersionThumb version={version} />
            <span className={styles.mVerText}>
              <strong>{version.label}</strong>
              <small>{new Date(version.createdAt).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · {version.board.elements.filter((element) => !element.isDeleted).length} 个元素</small>
            </span>
            {preview?.id === version.id && <span className={styles.mVerNow}>预览中</span>}
          </button>)}
        </div> : <p className={styles.mSheetHint}>{working ? '正在读取版本…' : '暂无版本'}</p>}
        <button type="button" className={styles.mPrimary} disabled={!preview || working}
          onClick={() => { if (!preview) return; setMobileSheet(null); onRestoreVersion(preview); }}>恢复为白板副本</button>
      </MobileSheet>}

      {mobileSheet === 'template' && <MobileSheet title="保存为模板" onClose={() => setMobileSheet(null)}>
        {dialogError && <p className={styles.mSheetError} role="alert">{dialogError}</p>}
        <label className={styles.mField}>
          <input autoFocus aria-label="模板名称" maxLength={120} value={label} onChange={(event) => setLabel(event.target.value)} />
        </label>
        <button type="button" className={styles.mPrimary} disabled={!label.trim() || working} onClick={() => {
          setWorking(true);
          setDialogError('');
          void onSaveTemplate(label).then(() => setMobileSheet(null), () => setDialogError('模板保存失败，请重试。'))
            .finally(() => setWorking(false));
        }}>保存</button>
      </MobileSheet>}

      {mobileSheet === 'rename' && <MobileSheet title="重命名" subtitle={title} onClose={() => setMobileSheet(null)}>
        <label className={styles.mField}>
          <input autoFocus aria-label="白板名称" maxLength={120} value={renameValue} onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') applyRename(); }} />
        </label>
        <button type="button" className={styles.mPrimary} disabled={!renameValue.trim()} onClick={applyRename}>保存</button>
      </MobileSheet>}

      {mobileSheet === 'background' && <MobileSheet title="画布背景颜色" onClose={() => setMobileSheet(null)}>
        <div className={styles.mSwatches}>
          {backgrounds.map(({ color, label: colorLabel }) => <button type="button" key={color} className={styles.mSwatchBtn}
            aria-label={colorLabel} aria-pressed={bgColor === color} onClick={() => chooseBackground(color)}>
            <span className={styles.mSwatch} style={{ background: color }}>{bgColor === color && <Check size={16} />}</span>
            <span>{colorLabel}</span>
          </button>)}
        </div>
      </MobileSheet>}
    </>;
  }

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
        {renderExcalidraw(true)}
        {searchOpen && searchPanel(styles.searchResult, styles.searchField, 15)}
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
