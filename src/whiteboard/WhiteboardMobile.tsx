import { exportToBlob } from '@excalidraw/excalidraw';
import {
  Archive, Copy, FilePlus2, MoreHorizontal, Pencil, Pin, Plus, RotateCcw, Search, Trash2, X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { boardIsOpenable, fromBoardContent, getBoard, type BoardSummary, type BoardVersion } from './repository';
import type { BoardManagement } from './model';
import { Thumbnail } from './WhiteboardLibrary';
import { whiteboardTemplates } from './templates';
import styles from './WhiteboardWorkspace.module.css';

export type MobileLibraryTab = 'recent' | 'archive' | 'trash' | 'templates';

const tabs: { id: MobileLibraryTab; title: string }[] = [
  { id: 'recent', title: '最近使用' }, { id: 'archive', title: '归档' },
  { id: 'trash', title: '回收站' }, { id: 'templates', title: '模板' },
];

const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });

export function relativeTime(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 172_800_000) return '昨天';
  const date = new Date(timestamp);
  return date.getFullYear() === new Date(now).getFullYear()
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

export function MobileSheet({ title, subtitle, onClose, children }: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const sheetRef = useRef<HTMLElement>(null);
  const gesture = useRef<{ id: number; startY: number; lastY: number; lastTime: number; velocity: number; live: boolean } | null>(null);
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const startDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest('button, input, textarea, select, a')) return;
    if (!target.closest('[data-sheet-drag]')) return;
    const live = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    gesture.current = { id: event.pointerId, startY: event.clientY, lastY: event.clientY, lastTime: performance.now(), velocity: 0, live };
    if (!live) return;
    try { sheetRef.current?.setPointerCapture(event.pointerId); } catch { /* Pointer capture is optional. */ }
    setDragging(true);
  };

  const moveDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const state = gesture.current;
    if (!state || event.pointerId !== state.id) return;
    const now = performance.now();
    state.velocity = (event.clientY - state.lastY) / Math.max(1, now - state.lastTime);
    state.lastY = event.clientY;
    state.lastTime = now;
    if (state.live) setOffset(Math.max(0, event.clientY - state.startY));
  };

  const endDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const state = gesture.current;
    if (!state || event.pointerId !== state.id) return;
    gesture.current = null;
    const distance = Math.max(0, event.clientY - state.startY);
    setDragging(false);
    if (distance > 84 || (distance > 26 && state.velocity > 0.55)) { onClose(); return; }
    setOffset(0);
  };

  return createPortal(<div className={styles.mSheetRoot}>
    <div className={styles.mSheetDim} role="presentation" aria-hidden="true" onClick={onClose} />
    <section ref={sheetRef} className={styles.mSheet} role="dialog" aria-modal="true" aria-label={title}
      onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}
      style={offset || dragging ? { transform: `translateY(${offset}px)`, transition: dragging ? 'none' : undefined } : undefined}>
      <div className={styles.mSheetHandle} data-sheet-drag aria-hidden="true" />
      <header className={styles.mSheetHead} data-sheet-drag>
        <h2>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
        <button type="button" className={styles.mSheetClose} aria-label="关闭面板" onClick={onClose}><X size={18} /></button>
      </header>
      <div className={styles.mSheetBody}>{children}</div>
    </section>
  </div>, document.body);
}

export function MobileRow({ icon, label, hint, danger, disabled, pressed, onClick }: {
  icon: ReactNode;
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  onClick: () => void;
}) {
  return <button type="button" className={`${styles.mRow}${danger ? ` ${styles.mRowDanger}` : ''}`}
    disabled={disabled} aria-pressed={pressed} onClick={onClick}>
    <span className={styles.mRowIcon} aria-hidden="true">{icon}</span>
    <span className={styles.mRowLabel}>{label}</span>
    {hint && <small>{hint}</small>}
  </button>;
}

export function VersionThumb({ version }: { version: BoardVersion }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let cancelled = false;
    const scene = fromBoardContent(version.board).scene;
    if (!scene.elements?.some((element) => !element.isDeleted)) return;
    void exportToBlob({
      elements: scene.elements,
      files: scene.files ?? {},
      appState: { viewBackgroundColor: '#ffffff', exportBackground: true },
      maxWidthOrHeight: 120,
    }).then((blob: Blob) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (!cancelled && typeof reader.result === 'string') setUrl(reader.result);
      };
      reader.readAsDataURL(blob);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [version]);
  return <span className={styles.mVerThumb} aria-hidden="true">{url ? <img alt="" src={url} /> : <span />}</span>;
}

export function TemplateThumb({ index }: { index: number }) {
  if (index === 0) return <svg viewBox="0 0 68 50" aria-hidden="true">
    <rect width="68" height="50" fill="#f6f5fb" />
    <rect x="6" y="18" width="15" height="11" rx="3" fill="#e7e1fa" stroke="#53478f" strokeWidth="1.2" />
    <rect x="27" y="18" width="15" height="11" rx="3" fill="#fdf0c9" stroke="#b7923d" strokeWidth="1.2" />
    <rect x="48" y="18" width="15" height="11" rx="3" fill="#d8efe3" stroke="#4a8a6c" strokeWidth="1.2" />
    <path d="M21 23.5h6m0 0-2-2m2 2-2 2M42 23.5h6m0 0-2-2m2 2-2 2" stroke="#53478f" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" fill="none" />
  </svg>;
  if (index === 1) return <svg viewBox="0 0 68 50" aria-hidden="true">
    <rect width="68" height="50" fill="#f6f5fb" />
    <rect x="7" y="12" width="24" height="24" rx="4" fill="#fff3bf" stroke="#e0c24f" strokeWidth="1.2" />
    <rect x="36" y="16" width="24" height="24" rx="4" fill="#ede4fa" stroke="#8b73c4" strokeWidth="1.2" />
  </svg>;
  if (index === 2) return <svg viewBox="0 0 68 50" aria-hidden="true">
    <rect width="68" height="50" fill="#f6f5fb" />
    <rect x="7" y="8" width="54" height="10" rx="3" fill="#e7e1fa" stroke="#53478f" strokeWidth="1.2" />
    <rect x="7" y="22" width="16" height="20" rx="3" fill="#fdf0c9" stroke="#b7923d" strokeWidth="1.2" />
    <rect x="27" y="22" width="34" height="20" rx="3" fill="#f1f0f6" stroke="#b7b1cd" strokeWidth="1.2" />
  </svg>;
  return <svg viewBox="0 0 68 50" aria-hidden="true">
    <rect x="1" y="1" width="66" height="48" rx="11" fill="#ffffff" stroke="#dcdce6" strokeWidth="1.3" />
    <path d="M34 16v18M25 25h18" stroke="#514bc2" strokeWidth="2" strokeLinecap="round" />
  </svg>;
}

interface MobileLibraryProps {
  boards: BoardSummary[];
  owner?: string;
  activeId?: string;
  openedAt: Record<string, number>;
  busy: boolean;
  loading: boolean;
  error: string;
  syncLabel: string;
  onOpen: (id: string) => void;
  onNew: () => void;
  onBuiltIn: (index: number) => void;
  onDuplicate: (board: BoardSummary) => void;
  onChange: (board: BoardSummary, patch: Partial<BoardManagement>) => void;
  onRename: (board: BoardSummary, title: string) => void;
  onSync: () => void;
  onRetry: () => void;
}

type LibrarySheet = null | { type: 'card'; board: BoardSummary } | { type: 'rename'; board: BoardSummary } | { type: 'more' };

export function WhiteboardMobileLibrary(props: MobileLibraryProps) {
  const { boards, owner, activeId, openedAt, busy, loading, error, syncLabel, onOpen, onNew, onBuiltIn,
    onDuplicate, onChange, onRename, onSync, onRetry } = props;
  const [tab, setTab] = useState<MobileLibraryTab>('recent');
  const [query, setQuery] = useState('');
  const [sheet, setSheet] = useState<LibrarySheet>(null);
  const [detail, setDetail] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const textsRef = useRef<Record<string, string[]>>({});
  const [textReady, setTextReady] = useState(0);
  const term = query.trim().toLocaleLowerCase();
  const matches = (title: string) => title.toLocaleLowerCase().includes(term);
  const textHit = (id: string) => Boolean(term) && (textsRef.current[id] ?? []).some((text) => text.toLocaleLowerCase().includes(term));

  useEffect(() => {
    if (!term) return;
    const missing = boards.filter((board) => textsRef.current[board.id] === undefined);
    if (!missing.length) return;
    let cancelled = false;
    void Promise.all(missing.map(async (board) => {
      const full = await getBoard(board.id, owner).catch(() => null);
      textsRef.current[board.id] = (full?.scene.elements ?? []).flatMap((element) => (
        !element.isDeleted && element.type === 'text' && typeof element.text === 'string' && element.text.trim() ? [element.text] : []
      ));
    })).then(() => { if (!cancelled) setTextReady((count) => count + 1); });
    return () => { cancelled = true; };
  }, [boards, owner, term]);

  const snippetFor = (id: string): string => {
    if (!term) return '';
    const hit = (textsRef.current[id] ?? []).find((text) => text.toLocaleLowerCase().includes(term));
    if (!hit) return '';
    const compact = hit.replace(/\s+/g, ' ').trim();
    const at = compact.toLocaleLowerCase().indexOf(term);
    const from = Math.max(0, at - 10);
    const to = Math.min(compact.length, at + term.length + 20);
    return `${from > 0 ? '…' : ''}${compact.slice(from, to)}${to < compact.length ? '…' : ''}`;
  };

  const filtered = useMemo(() => boards.filter(({ id, title, management }) => (matches(title) || textHit(id)) && (
    management?.trashedAt ? tab === 'trash' : management?.archived ? tab === 'archive'
      : management?.template ? tab === 'templates' : tab === 'recent'
  )).sort((left, right) => Number(Boolean(right.management?.pinned)) - Number(Boolean(left.management?.pinned))
    || (openedAt[right.id] ?? right.updatedAt) - (openedAt[left.id] ?? left.updatedAt)), [boards, openedAt, tab, term, textReady]);
  const builtIns = tab === 'templates' ? whiteboardTemplates.filter(({ title }) => matches(title)) : [];
  const openable = boards.filter(boardIsOpenable).length;
  const trashed = boards.filter(({ management }) => management?.trashedAt).length;
  const emptyLibrary = !loading && boards.length === 0;
  const showEmptyHero = emptyLibrary && tab === 'recent' && !term;
  const synced = syncLabel === '已同步到云端';
  const headerSubtitle = loading ? '正在读取…' : emptyLibrary ? '还没有白板' : `${openable} 张 · ${syncLabel}`;

  const cardSheet = sheet?.type === 'card' ? sheet.board : null;
  useEffect(() => {
    if (!cardSheet) { setDetail(''); return; }
    let cancelled = false;
    setDetail('');
    void getBoard(cardSheet.id, owner).then((board) => {
      if (cancelled || !board) return;
      const count = board.scene.elements?.filter((element) => !element.isDeleted).length ?? 0;
      setDetail(`${count} 个元素 · ${relativeTime(board.updatedAt)}`);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [cardSheet, owner]);

  const openCard = (board: BoardSummary) => {
    if (busy) return;
    if (tab === 'trash' || tab === 'archive') { setSheet({ type: 'card', board }); return; }
    if (board.management?.template) onDuplicate(board);
    else onOpen(board.id);
  };

  const statusText = (board: BoardSummary) => {
    if (board.management?.conflictAt) return `冲突副本 · ${shortDate.format(board.management.conflictAt)}`;
    if (board.management?.trashedAt) return shortDate.format(board.management.trashedAt);
    const time = relativeTime(board.updatedAt);
    return tab === 'recent' && synced && !board.management?.template ? `${time} · 已同步` : time;
  };

  const changeTab = (next: MobileLibraryTab) => { setTab(next); setQuery(''); };

  return <div className={styles.mLibrary} data-testid="whiteboard-mobile-library">
    <div className={styles.mLibraryScroll}>
      <header className={styles.mTitleRow}>
        <div className={styles.mBigTitle}>
          <h1>白板</h1>
          <p>{headerSubtitle}</p>
        </div>
        <button type="button" className={styles.mIconBtn} aria-label="白板库更多" onClick={() => setSheet({ type: 'more' })}>
          <MoreHorizontal size={20} />
        </button>
      </header>

      {error && <div className={styles.mErrorAlert} role="alert">
        <span>{error}</span>
        <button type="button" onClick={onRetry}>重试</button>
      </div>}

      <label className={styles.mSearch}>
        <Search size={17} aria-hidden="true" />
        <input aria-label="按名称搜索白板" placeholder="搜索白板名称或画布文字" value={query}
          onChange={(event) => setQuery(event.target.value)} />
        {query && <button type="button" className={styles.mSearchClear} aria-label="清除搜索" onClick={() => setQuery('')}><X size={16} /></button>}
      </label>
      <nav className={styles.mChips} aria-label="白板分类">
        {tabs.map(({ id, title }) => <button type="button" key={id} aria-pressed={id === tab} onClick={() => changeTab(id)}>{title}</button>)}
      </nav>

      {loading ? <p className={styles.mStateText} role="status">正在读取白板…</p> : showEmptyHero ? (
        <div className={styles.mEmpty}>
          <div className={styles.mEmptyHero}>
            <EmptyArt />
            <strong>把想法摊开画</strong>
            <p>手绘、便签、流程图都在一块无限画布上。从空白开始，或者挑一个模板。</p>
          </div>
          <button type="button" className={styles.mEmptyStart} onClick={onNew} disabled={busy}>
            <Plus size={19} strokeWidth={2.4} aria-hidden="true" />从空白画布开始
          </button>
          <p className={styles.mEmptyLabel}>或者从模板开始</p>
          <div className={styles.mGrid}>
            {whiteboardTemplates.map(({ index, title, description }) => <article className={styles.mCard} key={`empty-tpl-${index}`} aria-label={title}>
              <button type="button" className={styles.mCardOpen} onClick={() => onBuiltIn(index)} disabled={busy}>
                <span className={`${styles.mThumb} ${styles.mThumbTpl}`}><TemplateThumb index={index} /></span>
                <span className={styles.mCardInfo}><strong>{title}</strong><span>{description}</span></span>
              </button>
            </article>)}
          </div>
          <p className={styles.mTipStrip}><span aria-hidden="true">✦</span>双指缩放画布 · 单指拖动平移 · 选中后底部出现样式条</p>
        </div>
      ) : (
        <div className={styles.mGrid}>
          {builtIns.map(({ index, title, description }) => <article className={styles.mCard} key={`builtin-${index}`} aria-label={title}>
            <button type="button" className={styles.mCardOpen} onClick={() => onBuiltIn(index)} disabled={busy}>
              <span className={`${styles.mThumb} ${styles.mThumbTpl}`}><TemplateThumb index={index} /></span>
              <span className={styles.mCardInfo}><strong>{title}</strong><span>{description}</span></span>
            </button>
          </article>)}
          {filtered.map((board) => {
            const { id, title, management } = board;
            const snippet = snippetFor(id);
            return <article className={styles.mCard} data-current={id === activeId || undefined} key={id} aria-label={title}>
              <button type="button" className={styles.mCardOpen} onClick={() => openCard(board)}
                disabled={busy} aria-label={title}>
                <span className={styles.mThumb}>
                  <Thumbnail id={id} updatedAt={board.updatedAt} revision={board.revision} owner={owner} className={styles.mThumbInner} />
                  {!term && (management?.pinned || id === activeId) && <span className={styles.mBadges}>
                    {management?.pinned && <span className={`${styles.mBadge} ${styles.mBadgePin}`}><Pin size={10} aria-hidden="true" />置顶</span>}
                    {id === activeId && <span className={styles.mBadge}>当前</span>}
                  </span>}
                </span>
                <span className={styles.mCardInfo}>
                  <strong>{title}</strong>
                  <span>{statusText(board)}</span>
                  {snippet && <span className={styles.mCardSnippet}>
                    <Search size={11} aria-hidden="true" />{snippet}
                  </span>}
                </span>
              </button>
              <button type="button" className={styles.mCardMore} aria-label={`${title} 更多操作`}
                onClick={() => setSheet({ type: 'card', board })}><MoreHorizontal size={18} /></button>
            </article>;
          })}
          {tab === 'recent' && !term && !emptyLibrary && <button type="button" className={`${styles.mCard} ${styles.mNewCard}`}
            aria-label="新建空白白板" onClick={onNew} disabled={busy}>
            <span className={styles.mThumb}><Plus size={30} aria-hidden="true" /></span>
            <span className={styles.mCardInfo}><strong>新建空白白板</strong><span>从一张白纸开始</span></span>
          </button>}
          {!filtered.length && !builtIns.length && !(tab === 'recent' && !term && !emptyLibrary) && <p className={styles.mStateText}>
            {term ? '没有匹配的白板' : tab === 'trash' ? '回收站是空的' : tab === 'archive' ? '没有归档的白板' : '这里还没有白板'}
          </p>}
        </div>
      )}
    </div>

    {!loading && !showEmptyHero && <button type="button" className={styles.mFab} aria-label="新建白板" disabled={busy} onClick={onNew}>
      <Plus size={26} strokeWidth={2.6} />
    </button>}

    {sheet?.type === 'card' && <MobileSheet title={sheet.board.title}
      subtitle={detail || relativeTime(sheet.board.updatedAt)} onClose={() => setSheet(null)}>
      <div className={styles.mSheetCard}>
        {tab === 'recent' && <MobileRow icon={<Pin size={19} />} label={sheet.board.management?.pinned ? '取消置顶' : '置顶'}
          hint="固定在列表最前" disabled={busy}
          onClick={() => { onChange(sheet.board, { pinned: sheet.board.management?.pinned ? undefined : true }); setSheet(null); }} />}
        {(tab === 'recent' || tab === 'archive' || tab === 'templates') && <MobileRow icon={<Pencil size={19} />} label="重命名"
          onClick={() => { setRenameValue(sheet.board.title); setSheet({ type: 'rename', board: sheet.board }); }} />}
        {(tab === 'recent' || tab === 'archive' || tab === 'templates') && <MobileRow icon={<Copy size={19} />} label="复制一份" disabled={busy}
          onClick={() => { setSheet(null); onDuplicate(sheet.board); }} />}
        {tab === 'recent' && <MobileRow icon={<Archive size={19} />} label="归档" disabled={busy}
          onClick={() => { onChange(sheet.board, { archived: true }); setSheet(null); }} />}
        {tab === 'archive' && <MobileRow icon={<RotateCcw size={19} />} label="取消归档" disabled={busy}
          onClick={() => { onChange(sheet.board, { archived: undefined }); setSheet(null); }} />}
        {tab === 'trash' && <MobileRow icon={<RotateCcw size={19} />} label="恢复白板" disabled={busy}
          onClick={() => { onChange(sheet.board, { trashedAt: undefined }); setSheet(null); }} />}
        {tab !== 'trash' && <MobileRow icon={<Trash2 size={19} />} label="移到回收站" danger hint="可在回收站恢复" disabled={busy}
          onClick={() => { onChange(sheet.board, { trashedAt: Date.now() }); setSheet(null); }} />}
      </div>
      {tab === 'trash' && <p className={styles.mSheetHint}>回收站中的白板不会同步到其他设备，恢复后会重新出现在「最近使用」。</p>}
    </MobileSheet>}

    {sheet?.type === 'rename' && <MobileSheet title="重命名" subtitle={sheet.board.title} onClose={() => setSheet(null)}>
      <label className={styles.mField}>
        <input autoFocus aria-label="白板名称" maxLength={120} value={renameValue} placeholder="白板名称"
          onChange={(event) => setRenameValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && renameValue.trim() && !busy) {
              onRename(sheet.board, renameValue.trim());
              setSheet(null);
            }
          }} />
      </label>
      <button type="button" className={styles.mPrimary} disabled={!renameValue.trim() || busy}
        onClick={() => { onRename(sheet.board, renameValue.trim()); setSheet(null); }}>保存</button>
    </MobileSheet>}

    {sheet?.type === 'more' && <MobileSheet title="白板库" subtitle={`${boards.length} 张白板 · ${syncLabel}`} onClose={() => setSheet(null)}>
      <div className={styles.mSheetCard}>
        <MobileRow icon={<FilePlus2 size={19} />} label="新建白板" disabled={busy} onClick={() => { setSheet(null); onNew(); }} />
        {owner && <MobileRow icon={<RotateCcw size={19} />} label="同步白板" hint={syncLabel} disabled={busy}
          onClick={() => { setSheet(null); onSync(); }} />}
        <MobileRow icon={<Trash2 size={19} />} label="回收站" hint={`${trashed} 张`} onClick={() => { setSheet(null); changeTab('trash'); }} />
      </div>
      <div className={styles.mSheetCard}>
        <div className={styles.mSyncNote}><i />{syncLabel} · {owner ? '更改会自动保存到云端' : '登录后可在设备间同步'}</div>
      </div>
    </MobileSheet>}
  </div>;
}

function EmptyArt() {
  return <svg className={styles.mEmptyArt} viewBox="0 0 184 118" aria-hidden="true">
    <rect x="16" y="14" width="152" height="90" rx="22" className={styles.mArtBoard} />
    <g transform="rotate(-5 62 50)">
      <rect x="34" y="30" width="56" height="40" rx="10" className={styles.mArtNoteA} />
      <path d="M45 43h30M45 51h20" className={styles.mArtInk} />
    </g>
    <g transform="rotate(6 118 66)">
      <rect x="88" y="44" width="52" height="38" rx="10" className={styles.mArtNoteB} />
      <path d="M99 58h28M99 66h18" className={styles.mArtInk} />
    </g>
    <path d="M56 92c12-8 26-8 38-1" className={styles.mArtScribble} />
    <circle cx="158" cy="26" r="3" className={styles.mArtDot} />
  </svg>;
}
