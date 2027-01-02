import { exportToBlob } from '@excalidraw/excalidraw';
import { Archive, Copy, FilePlus2, Image, LayoutTemplate, Pin, RotateCcw, Search, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import localforage from 'localforage';
import { Dialog } from '@/design/dialogs/Dialog';
import { getBoard, type BoardSummary } from './repository';
import type { BoardManagement } from './model';
import { whiteboardTemplates } from './templates';
import styles from './WhiteboardWorkspace.module.css';

export type LibraryTab = 'recent' | 'archive' | 'trash' | 'templates';

const tabs: { id: LibraryTab; title: string }[] = [
  { id: 'recent', title: '最近使用' }, { id: 'archive', title: '归档' },
  { id: 'trash', title: '回收站' }, { id: 'templates', title: '模板' },
];
const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const thumbnails = localforage.createInstance({
  name: 'smart-line-whiteboard-thumbnails', storeName: 'previews', driver: localforage.INDEXEDDB,
});

export function Thumbnail({ id, updatedAt, revision, owner, className }: Pick<BoardSummary, 'id' | 'updatedAt' | 'revision'> & { owner?: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [preview, setPreview] = useState('');
  useEffect(() => {
    let cancelled = false;
    const key = JSON.stringify([owner ?? null, id]);
    const version = revision ?? updatedAt;
    setPreview('');
    const renderPreview = async () => {
      const cached = await thumbnails.getItem<{ version: string | number; url: string }>(key).catch(() => null);
      if (cancelled) return;
      if (cached?.version === version) {
        setPreview(cached.url);
        return;
      }
      const board = await getBoard(id, owner);
      if (cancelled || !board || (board.revision ?? board.updatedAt) !== version) return;
      if (!board.scene.elements?.some((element) => !element.isDeleted)) {
        await thumbnails.setItem(key, { version, url: '' }).catch(() => undefined);
        return;
      }
      const blob = await exportToBlob({ elements: board.scene.elements, files: board.scene.files ?? {},
        appState: { viewBackgroundColor: '#fff', exportBackground: true }, maxWidthOrHeight: 384 });
      if (cancelled) return;
      const reader = new FileReader();
      reader.onload = () => {
        if (cancelled || typeof reader.result !== 'string') return;
        setPreview(reader.result);
        if (reader.result.length <= 320_000) {
          void thumbnails.setItem(key, { version, url: reader.result }).catch(() => undefined);
        }
      };
      reader.readAsDataURL(blob);
    };
    const schedule = () => { void renderPreview().catch(() => undefined); };
    const element = ref.current;
    const observer = element && typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer?.disconnect();
        schedule();
      }
    }) : null;
    if (observer && element) observer.observe(element);
    else schedule();
    return () => { cancelled = true; observer?.disconnect(); };
  }, [id, owner, revision, updatedAt]);
  return <span ref={ref} className={`${styles.thumbnail}${className ? ` ${className}` : ''}`}>
    {preview ? <img alt="" src={preview} /> : <Image aria-hidden="true" size={23} />}
  </span>;
}

interface LibraryProps {
  boards: BoardSummary[];
  owner?: string;
  activeId?: string;
  initialTab: LibraryTab;
  openedAt: Record<string, number>;
  busy: boolean;
  error: string;
  onClose: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
  onBuiltIn: (index: number) => void;
  onDuplicate: (board: BoardSummary) => void;
  onChange: (board: BoardSummary, patch: Partial<BoardManagement>) => void;
}

export function WhiteboardLibrary(props: LibraryProps) {
  const { boards, owner, activeId, openedAt, busy, error, onClose, onOpen, onNew, onBuiltIn, onDuplicate, onChange } = props;
  const [tab, setTab] = useState(props.initialTab);
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase();
  const matches = (title: string) => title.toLocaleLowerCase().includes(term);
  const filtered = boards.filter(({ title, management }) => matches(title) && (
    management?.trashedAt ? tab === 'trash' : management?.archived ? tab === 'archive'
      : management?.template ? tab === 'templates' : tab === 'recent'
  )).sort((left, right) => Number(Boolean(right.management?.pinned)) - Number(Boolean(left.management?.pinned))
    || (openedAt[right.id] ?? right.updatedAt) - (openedAt[left.id] ?? left.updatedAt));
  const builtIns = tab === 'templates' ? whiteboardTemplates.filter(({ title }) => matches(title)) : [];

  return (
    <Dialog title="白板列表" onCancel={onClose} cancelLabel="关闭" overlayClassName={styles.libraryOverlay} errors={error ? [error] : []}>
      <div className={styles.libraryBar}>
        <label className={styles.searchField}><Search size={15} aria-hidden="true" />
          <input aria-label="按名称搜索白板" placeholder="搜索白板名称" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <button className={styles.primaryButton} type="button" disabled={busy} onClick={onNew}><FilePlus2 size={16} />新建白板</button>
      </div>
      <nav className={styles.libraryTabs} aria-label="白板分类">
        {tabs.map(({ id, title }) => <button type="button" key={id} aria-pressed={id === tab} onClick={() => setTab(id)}>{title}</button>)}
      </nav>
      <div className={styles.boardGrid}>
        {builtIns.map(({ index, title, description }) => <article className={styles.boardCard} key={index}>
          <button type="button" className={styles.boardOpen} onClick={() => onBuiltIn(index)} disabled={busy}>
            <span className={styles.thumbnail}><LayoutTemplate aria-hidden="true" size={26} /></span>
            <strong>{title}</strong><small>{description}</small>
          </button>
        </article>)}
        {filtered.map((board) => {
          const { id, title, updatedAt, management } = board;
          return <article className={styles.boardCard} data-current={id === activeId || undefined} key={id} aria-label={title}>
            <button type="button" className={styles.boardOpen} onClick={() => management?.template ? onDuplicate(board) : onOpen(id)}
              disabled={busy || tab === 'trash' || tab === 'archive'}>
              <Thumbnail id={id} updatedAt={updatedAt} revision={board.revision} owner={owner} />
              <strong>{title}</strong>
              <small>{management?.conflictAt ? `冲突副本 · ${dateFormat.format(management.conflictAt)}`
                : dateFormat.format(management?.trashedAt ?? openedAt[id] ?? updatedAt)}</small>
            </button>
            <div className={styles.cardActions}>
              {tab === 'recent' && <>
                <button type="button" aria-label={management?.pinned ? '取消置顶' : '置顶'} title={management?.pinned ? '取消置顶' : '置顶'} disabled={busy}
                  onClick={() => onChange(board, { pinned: management?.pinned ? undefined : true })}><Pin size={16} fill={management?.pinned ? 'currentColor' : 'none'} /></button>
                <button type="button" aria-label="复制白板" title="复制白板" disabled={busy} onClick={() => onDuplicate(board)}><Copy size={16} /></button>
                <button type="button" aria-label="归档白板" title="归档白板" disabled={busy} onClick={() => onChange(board, { archived: true })}><Archive size={16} /></button>
              </>}
              {tab === 'archive' && <button type="button" disabled={busy} onClick={() => onChange(board, { archived: undefined })}><RotateCcw size={15} />取消归档</button>}
              {tab === 'trash'
                ? <button type="button" disabled={busy} onClick={() => onChange(board, { trashedAt: undefined })}><RotateCcw size={15} />恢复白板</button>
                : <button type="button" aria-label="移到回收站" title="移到回收站" disabled={busy}
                  onClick={() => onChange(board, { trashedAt: Date.now() })}><Trash2 size={16} /></button>}
            </div>
          </article>;
        })}
        {!filtered.length && !builtIns.length && <p className={styles.empty}>{term ? '没有匹配的白板' : tab === 'trash' ? '回收站是空的' : '这里还没有白板'}</p>}
      </div>
    </Dialog>
  );
}
