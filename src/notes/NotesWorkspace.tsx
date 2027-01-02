import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type ReactNode } from 'react';
import dayjs from 'dayjs';
import { parser } from '@lezer/markdown';
import { ArrowLeft, Bold, ChevronRight, Code2, Download, Eye, FilePlus2, FileText, Folder, FolderInput, History, Import, Italic, Link2, ListChecks, ListTree, MoreHorizontal, NotebookPen, PanelLeft, Paperclip, Plus, RotateCcw, Search, SquareSplitHorizontal, Table2, Trash2, X } from 'lucide-react';
import { useAuth } from '@/auth/AuthContext';
import { liveblocksAuthMode } from '@/auth/config';
import type { MarkdownEditorHandle } from './MarkdownEditor';
import { acquireNotebook, noteFolder, noteSyncFailure, noteTitle, type NoteDocument, type NoteInfo, type Notebook } from './noteStore';
import { headingOffset, linkChanges, notePath, wikiMatches } from './wikiLinks';
import { attachmentPaths, readAttachment, saveAttachments, syncAttachments } from './attachments';
import { saveVersion } from './noteVersions';
import { useNoteSearch } from './useNoteSearch';
import { NotesSheet, SheetRow, useNarrowNotes } from './NotesMobile';
import './notes.css';
import './notes-mobile.css';

const MarkdownEditor = lazy(() => import('./MarkdownEditor'));
const NoteReadingView = lazy(() => import('./NoteReadingView'));
const NoteVersionsPanel = lazy(() => import('./NoteVersionsPanel'));

type Mode = 'live' | 'source' | 'read' | 'split';
type ViewPlacement = { anchor: number; scroll: number };
const UNGROUPED_FOLDER = '\u0000ungrouped';

function storedNoteView<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback; } catch { return fallback; }
}
const modeOptions = [
  { id: 'live', label: '实时预览', icon: NotebookPen },
  { id: 'source', label: '源码', icon: Code2 },
  { id: 'read', label: '阅读', icon: Eye },
  { id: 'split', label: '双栏', icon: SquareSplitHorizontal },
] as const;
const syncLabels = {
  loading: '正在加载', error: '本地存储不可用', local: '保存在此设备', connecting: '正在连接',
  offline: '离线 · 待同步', syncing: '正在同步', synced: '已同步', 'sync-error': '同步失败',
};

function safeFilename(text: string) {
  const name = text.split('').map(character => character.charCodeAt(0) < 32 ? '_' : character)
    .join('').replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '') || '笔记';
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name;
}

function downloadFile(filename: string, data: Blob) {
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function noteDateLabel(timestamp: number) {
  const date = dayjs(timestamp);
  return date.year() === dayjs().year() ? date.format('M月D日') : date.format('YYYY年M月D日');
}

function cleanSnippet(snippet: string) {
  return snippet
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|\n]*)\|([^\]\n]*)\]\]/g, '$2')
    .replace(/\[\[([^\]\n]*)\]\]/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s{0,3}>\s?/, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function Highlighted({ text, query }: { text: string; query: string }) {
  const needle = query.trim();
  if (!needle) return <>{text}</>;
  const lower = text.toLocaleLowerCase();
  const lowerNeedle = needle.toLocaleLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (;;) {
    const at = lower.indexOf(lowerNeedle, from);
    if (at < 0) break;
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  if (!parts.length) return <>{text}</>;
  if (from < text.length) parts.push(text.slice(from));
  return <>{parts}</>;
}

function NoteDocumentView({ info, session, notes, backlinks, openNote, archived, rename, move, toggleTrash, back, followLink,
  owner, attachFiles, placement, savePlacement, target, navBack, navForward, mobile }: {
  info: NoteInfo;
  session: NoteDocument;
  notes: NoteInfo[];
  backlinks: NoteInfo[];
  openNote: (id: string) => void;
  archived: boolean;
  rename: (title: string) => void;
  move: (path: string) => void;
  toggleTrash: () => void;
  back: () => void;
  followLink: (title: string) => void;
  owner?: string;
  attachFiles: (files: File[]) => Promise<string[]>;
  placement?: ViewPlacement;
  savePlacement: (next: ViewPlacement) => void;
  target?: { offset: number };
  navBack?: () => void;
  navForward?: () => void;
  mobile?: boolean;
}) {
  const status = useSyncExternalStore(session.subscribe, session.getState, session.getState);
  const canOpen = useSyncExternalStore(session.subscribe, session.isAvailable, session.isAvailable);
  const markdown = session.doc.getText('markdown');
  const [mode, setMode] = useState<Mode>(() => (mobile && markdown.length > 0 && !archived ? 'read' : 'live'));
  const [outline, setOutline] = useState(false);
  const [folder, setFolder] = useState<string | null>(null);
  const [headings, setHeadings] = useState<{ title: string; position: number; level: number }[]>([]);
  const [title, setTitle] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const [tools, setTools] = useState(false);
  const [toolFeedback, setToolFeedback] = useState('');
  const [sheet, setSheet] = useState<null | 'doc' | 'outline' | 'tools'>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const editor = useRef<MarkdownEditorHandle | null>(null);
  const modeChosen = useRef(!mobile || markdown.length > 0 || archived);
  const reading = archived || mode === 'read';

  // Reading is the default on phones. A brand-new empty note (or one that hydrates without content)
  // switches to live editing as soon as its content state is known.
  useEffect(() => {
    if (!mobile || modeChosen.current) return;
    if (status === 'loading' || !canOpen) return;
    modeChosen.current = true;
    if (!archived && markdown.length > 0) setMode('read');
  }, [mobile, status, canOpen, archived, markdown]);

  const chooseMode = (next: Mode) => {
    modeChosen.current = true;
    setMode(next);
  };

  useEffect(() => {
    if (!mobile && !outline) return;
    let timer = 0;
    const rebuild = () => {
      const source = markdown.toString();
      const next: typeof headings = [];
      parser.parse(source).iterate({
        enter(node) {
          const level = /^ATXHeading([1-6])$/.exec(node.name)?.[1];
          if (level) next.push({ title: source.slice(node.from, node.to).replace(/^#+\s*/, '').replace(/\s+#+$/, ''),
            position: node.from, level: Number(level) });
        },
      });
      setHeadings(next);
    };
    const refresh = () => { clearTimeout(timer); timer = window.setTimeout(rebuild, 250); };
    rebuild();
    markdown.observe(refresh);
    return () => { clearTimeout(timer); markdown.unobserve(refresh); };
  }, [markdown, outline, mobile]);

  const finishTitle = () => {
    if (title !== null && noteTitle(title) !== info.title) rename(title);
    setTitle(null);
  };

  const exportMarkdown = () => downloadFile(safeFilename(info.title) + '.md', new Blob([markdown.toString()], { type: 'text/markdown;charset=utf-8' }));

  if (mobile) {
    const editing = !reading;
    return <>
      <div className={`notes-document notes-document--mobile${editing ? ' is-editing' : ''}`}>
        <header className="notes-m-doc-top">
          <button type="button" className="notes-m-iconbtn notes-mobile-back" aria-label="返回笔记列表" title="返回笔记列表" onClick={back}><ArrowLeft size={22} /></button>
          <div className="notes-m-doc-name">
            <strong>{info.title}</strong>
            <span className="notes-m-sync" data-state={status} role="status"><i aria-hidden="true" />{syncLabels[status]}</span>
          </div>
          {!archived && (reading
            ? <button type="button" className="notes-m-pill notes-m-pill--primary" onClick={() => chooseMode('live')}>编辑</button>
            : <button type="button" className="notes-m-pill" onClick={() => chooseMode('read')}>完成</button>)}
          <button type="button" className="notes-m-iconbtn" aria-label="笔记操作" title="笔记操作" aria-expanded={sheet === 'doc'}
            onClick={() => setSheet(sheet === 'doc' ? null : 'doc')}><MoreHorizontal size={22} /></button>
        </header>

        <div className="notes-m-title-area">
          {folder !== null ? <form className="notes-folder-form notes-m-folder-form" onSubmit={event => {
            event.preventDefault(); move(folder); setFolder(null);
          }}>
            <Folder size={15} /><input aria-label="文件夹路径" value={folder} placeholder="例如 项目/研究"
              onChange={event => setFolder(event.target.value)} />
            <button type="submit">移动</button>
            <button type="button" onClick={() => setFolder(null)}>取消</button>
          </form> : info.folder && <p className="notes-m-crumb"><Folder size={13} aria-hidden="true" />{info.folder}</p>}
          <input aria-label="笔记标题" className="notes-m-title" value={title ?? info.title} readOnly={archived || reading} maxLength={160}
            onChange={event => setTitle(event.target.value)} onBlur={finishTitle}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />
          {(backlinks.length > 0 || (!reading && !archived) || status === 'sync-error') && <div className="notes-m-chiprow">
            {backlinks.length > 0 && <details className="notes-backlinks notes-m-backlinks">
              <summary>反向链接（{backlinks.length}）</summary>
              <div>{backlinks.map(note => <button type="button" key={note.id} onClick={() => openNote(note.id)}>{note.title}</button>)}</div>
            </details>}
            {!reading && !archived && <button type="button" className="notes-m-chip" onClick={() => setSheet('outline')}><ListTree size={14} aria-hidden="true" />大纲</button>}
            {status === 'sync-error' && <button type="button" className="notes-m-chip" onClick={session.retry}>重新连接</button>}
          </div>}
        </div>

        {history && canOpen && <Suspense fallback={null}><NoteVersionsPanel value={markdown} close={() => setHistory(false)} /></Suspense>}
        {canOpen ? <div className="notes-content" data-split={false}>
          {!reading && <Suspense fallback={<p className="notes-message" role="status">正在加载编辑器…</p>}>
            <div className="notes-writing">
              <MarkdownEditor value={markdown} live={mode === 'live'} math minimal notes={notes} editor={editor} followLink={followLink}
                attachFiles={attachFiles} placement={placement} savePlacement={savePlacement} target={target} owner={owner} />
            </div>
          </Suspense>}
          {reading && <Suspense fallback={<p className="notes-message" role="status">正在排版…</p>}>
            <NoteReadingView value={markdown} followLink={followLink} owner={owner} target={target} />
          </Suspense>}
        </div> : <p className="notes-message" role="status">{status === 'offline' ? '此设备还没有这篇笔记的缓存，联网后可打开。'
          : status === 'error' ? '无法读取本地笔记。请确认浏览器允许此应用存储数据。' : '正在打开笔记…'}</p>}

        {!reading && canOpen && <div className="notes-m-fmtbar" role="toolbar" aria-label="编辑工具">
          <button type="button" className="notes-m-fmt" aria-label="加粗" title="加粗（Ctrl/⌘ B）"
            onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.format('**', '**', '加粗')}><Bold size={19} aria-hidden="true" /><span>加粗</span></button>
          <button type="button" className="notes-m-fmt" aria-label="斜体" title="斜体（Ctrl/⌘ I）"
            onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.format('*', '*', '斜体')}><Italic size={19} aria-hidden="true" /><span>斜体</span></button>
          <button type="button" className="notes-m-fmt" aria-label="插入待办事项" title="插入待办事项"
            onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.task()}><ListChecks size={19} aria-hidden="true" /><span>待办</span></button>
          <button type="button" className="notes-m-fmt" aria-label="插入链接" title="插入链接（Ctrl/⌘ K）"
            onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.format('[', '](https://)', '链接')}><Link2 size={19} aria-hidden="true" /><span>链接</span></button>
          <button type="button" className="notes-m-fmt" aria-label="添加附件" title="添加附件" onClick={() => fileInput.current?.click()}><Paperclip size={19} aria-hidden="true" /><span>附件</span></button>
          <span className="notes-m-fmt-sep" aria-hidden="true" />
          <button type="button" className="notes-m-fmt" aria-label="更多编辑工具" title="更多编辑工具" onClick={() => setSheet('tools')}><Table2 size={19} aria-hidden="true" /><span>更多</span></button>
          <input ref={fileInput} type="file" multiple hidden onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            if (files.length) editor.current?.attach(files);
          }} />
        </div>}
      </div>

      {sheet === 'doc' && <NotesSheet title="笔记操作" subtitle={info.title} onClose={() => setSheet(null)}>
        <div className="notes-m-sheet-card">
          {!archived && !reading && <SheetRow icon={<ListTree size={19} />} label="大纲" hint={headings.length ? `${headings.length} 个标题` : '暂无标题'} onClick={() => setSheet('outline')} />}
          {!archived && <SheetRow icon={<FolderInput size={19} />} label="移动到文件夹" hint={info.folder || '未分组'} onClick={() => { setFolder(info.folder ?? ''); setSheet(null); }} />}
          <SheetRow icon={<Download size={19} />} label="导出 Markdown" disabled={!canOpen} onClick={() => { exportMarkdown(); setSheet(null); }} />
          {canOpen && <SheetRow icon={<History size={19} />} label="版本历史" hint={history ? '已打开' : undefined} onClick={() => { setHistory(true); setSheet(null); }} />}
          {!archived && <SheetRow icon={<Code2 size={19} />} label={mode === 'source' ? '实时预览' : '源码模式'} hint={mode === 'source' ? '当前' : undefined}
            onClick={() => { chooseMode(mode === 'source' ? 'live' : 'source'); setSheet(null); }} />}
        </div>
        <div className="notes-m-sheet-card">
          <SheetRow danger icon={archived ? <RotateCcw size={19} /> : <Trash2 size={19} />} label={archived ? '恢复笔记' : '移到回收站'}
            onClick={() => { toggleTrash(); setSheet(null); }} />
        </div>
      </NotesSheet>}

      {sheet === 'outline' && <NotesSheet title="大纲" subtitle={headings.length ? '点击标题跳到那段正文' : undefined} onClose={() => setSheet(null)}>
        {headings.length ? <div className="notes-m-sheet-card">{headings.map((item, index) => <button key={`${item.position}-${index}`} type="button"
          className={`notes-m-outline-row lv${Math.min(item.level, 3)}`} onClick={() => { setSheet(null); editor.current?.goTo(item.position); }}>
          <i aria-hidden="true" /><span>{item.title}</span><small>标题 {item.level}</small></button>)}</div>
          : <p className="notes-m-sheet-empty">添加标题后显示大纲。</p>}
      </NotesSheet>}

      {sheet === 'tools' && <NotesSheet title="编辑工具" onClose={() => setSheet(null)}>
        <div className="notes-m-sheet-card">
          <SheetRow icon={<Search size={19} />} label="在笔记内查找" onClick={() => { setSheet(null); editor.current?.search(); }} />
          <SheetRow icon={<Table2 size={19} />} label="表格和代码" hint={tools ? '已展开' : undefined} pressed={tools}
            onClick={() => { setTools(!tools); setToolFeedback(''); }} />
        </div>
        {tools && <div className="notes-panel notes-editor-tools notes-m-tools" aria-label="表格和代码工具">
          {([{ id: 'insert', name: '插入表格' }, { id: 'row', name: '增加一行' }, { id: 'column', name: '增加一列' },
            { id: 'remove-row', name: '删除当前行' }, { id: 'remove-column', name: '删除当前列' }] as const).map(action =>
            <button type="button" key={action.id} onClick={() => setToolFeedback(editor.current?.table(action.id) ? '' : '先将光标放在表格中。')}>{action.name}</button>)}
          <select aria-label="代码块语言" defaultValue="" onChange={event => {
            if (event.target.value) editor.current?.code(event.target.value === 'plain' ? '' : event.target.value);
            event.target.value = '';
          }}><option value="">代码块语言</option>{['plain', 'javascript', 'typescript', 'python', 'json', 'css', 'mermaid'].map(item => <option key={item}>{item}</option>)}</select>
          {toolFeedback && <span role="status">{toolFeedback}</span>}
        </div>}
      </NotesSheet>}
    </>;
  }

  return <div className="notes-document">
    <header className="notes-document-top">
      <button type="button" className="notes-icon notes-mobile-back" aria-label="返回笔记列表" title="返回笔记列表" onClick={back}><ArrowLeft /></button>
      <nav className="notes-document-nav" aria-label="笔记浏览历史">
        <button type="button" aria-label="上一条浏览记录" disabled={!navBack} onClick={navBack}>‹</button>
        <button type="button" aria-label="下一条浏览记录" disabled={!navForward} onClick={navForward}>›</button>
      </nav>
      <span className="notes-sync" data-state={status} role="status"><span />{syncLabels[status]}</span>
      {status === 'sync-error' && <button type="button" className="notes-quiet-button" onClick={session.retry}>重新连接</button>}
      <div className="notes-document-actions">
        {!archived && <div className="notes-modes" aria-label="显示模式">
          {modeOptions.map(item => <button type="button" key={item.id} title={item.label} aria-label={item.label}
            aria-pressed={mode === item.id} onClick={() => chooseMode(item.id)}><item.icon /><span>{item.label}</span></button>)}
        </div>}
        {!archived && <button type="button" className="notes-icon" title="移动到文件夹" aria-label="移动到文件夹"
          onClick={() => setFolder(folder === null ? info.folder ?? '' : null)}><FolderInput /></button>}
        <button type="button" className="notes-icon" title="导出 Markdown" aria-label="导出 Markdown" disabled={!canOpen}
          onClick={exportMarkdown}><Download /></button>
        <button type="button" className="notes-icon" title={archived ? '恢复笔记' : '移到回收站'}
          aria-label={archived ? '恢复笔记' : '移到回收站'} onClick={toggleTrash}>{archived ? <RotateCcw /> : <Trash2 />}</button>
      </div>
    </header>

    <div className="notes-title-area">
      {folder !== null ? <form className="notes-folder-form" onSubmit={event => {
        event.preventDefault(); move(folder); setFolder(null);
      }}>
        <Folder size={15} /><input aria-label="文件夹路径" value={folder} placeholder="例如 项目/研究"
          onChange={event => setFolder(event.target.value)} />
        <button type="submit">移动</button>
        <button type="button" onClick={() => setFolder(null)}>取消</button>
      </form> : info.folder && <p className="notes-folder-path">{info.folder}</p>}
      <input aria-label="笔记标题" className="notes-title" value={title ?? info.title} readOnly={archived} maxLength={160}
        onChange={event => setTitle(event.target.value)} onBlur={finishTitle}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur(); }} />
      {backlinks.length > 0 && <details className="notes-backlinks">
        <summary>反向链接（{backlinks.length}）</summary>
        <div>{backlinks.map(note => <button type="button" key={note.id} onClick={() => openNote(note.id)}>{note.title}</button>)}</div>
      </details>}
      {!reading && canOpen && <div className="notes-format" aria-label="编辑工具">
        <button type="button" className="notes-icon" aria-label="加粗" title="加粗（Ctrl/⌘ B）"
          onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.format('**', '**', '加粗')}><Bold /></button>
        <button type="button" className="notes-icon" aria-label="斜体" title="斜体（Ctrl/⌘ I）"
          onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.format('*', '*', '斜体')}><Italic /></button>
        <button type="button" className="notes-icon" aria-label="插入链接" title="插入链接（Ctrl/⌘ K）"
          onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.format('[', '](https://)', '链接')}><Link2 /></button>
        <button type="button" className="notes-icon notes-task-button" aria-label="插入待办事项" title="插入待办事项"
          onMouseDown={event => event.preventDefault()} onClick={() => editor.current?.task()}><ListChecks /><span>待办</span></button>
        <button type="button" className="notes-icon" aria-label="在笔记内查找" title="在笔记内查找"
          onClick={() => editor.current?.search()}><Search /></button>
        <button type="button" className="notes-icon" aria-label="大纲" title="大纲" aria-pressed={outline}
          onClick={() => setOutline(!outline)}><ListTree /></button>
        <button type="button" className="notes-icon" aria-label="添加附件" title="添加附件" onClick={() => fileInput.current?.click()}><Paperclip /></button>
        <input ref={fileInput} type="file" multiple hidden onChange={event => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length) editor.current?.attach(files);
        }} />
        <button type="button" className="notes-icon" aria-label="表格和代码工具" title="表格和代码工具" aria-expanded={tools}
          onClick={() => { setTools(!tools); setToolFeedback(''); }}><Table2 /></button>
      </div>}
      {canOpen && <button type="button" className="notes-quiet-button" aria-expanded={history} onClick={() => setHistory(!history)}><History size={14} />版本历史</button>}
      {tools && !reading && <div className="notes-panel notes-editor-tools" aria-label="表格和代码工具">
        {([{ id: 'insert', name: '插入表格' }, { id: 'row', name: '增加一行' }, { id: 'column', name: '增加一列' },
          { id: 'remove-row', name: '删除当前行' }, { id: 'remove-column', name: '删除当前列' }] as const).map(action =>
          <button type="button" key={action.id} onClick={() => setToolFeedback(editor.current?.table(action.id) ? '' : '先将光标放在表格中。')}>{action.name}</button>)}
        <select aria-label="代码块语言" defaultValue="" onChange={event => {
          if (event.target.value) editor.current?.code(event.target.value === 'plain' ? '' : event.target.value);
          event.target.value = '';
        }}><option value="">代码块语言</option>{['plain', 'javascript', 'typescript', 'python', 'json', 'css', 'mermaid'].map(item => <option key={item}>{item}</option>)}</select>
        {toolFeedback && <span role="status">{toolFeedback}</span>}
      </div>}
    </div>

    {history && canOpen && <Suspense fallback={null}><NoteVersionsPanel value={markdown} close={() => setHistory(false)} /></Suspense>}
    {canOpen ? <div className="notes-content" data-split={mode === 'split'}>
      <Suspense fallback={<p className="notes-message" role="status">正在加载编辑器…</p>}>
        <div className="notes-writing" hidden={reading}>
          <MarkdownEditor value={markdown} live={mode === 'live'} notes={notes} editor={editor} followLink={followLink}
            attachFiles={attachFiles} placement={placement} savePlacement={savePlacement} target={target} owner={owner} />
        </div>
      </Suspense>
      {(reading || mode === 'split') && <Suspense fallback={<p className="notes-message" role="status">正在排版…</p>}>
        <NoteReadingView value={markdown} followLink={followLink} owner={owner} target={target} />
      </Suspense>}
      {outline && !reading && <aside className="notes-outline" aria-label="笔记大纲">
        <strong>大纲</strong>
        {headings.length ? headings.map(item => <button key={item.position} type="button"
          style={{ paddingInlineStart: 8 + (item.level - 1) * 8 }}
          onClick={() => editor.current?.goTo(item.position)}>{item.title}</button>) : <p className="notes-muted">添加标题后显示大纲。</p>}
      </aside>}
    </div> : <p className="notes-message" role="status">{status === 'offline' ? '此设备还没有这篇笔记的缓存，联网后可打开。'
      : status === 'error' ? '无法读取本地笔记。请确认浏览器允许此应用存储数据。' : '正在打开笔记…'}</p>}
  </div>;
}

function NotebookView({ notebook, mobile, onDocumentChange }: { notebook: Notebook; mobile: boolean; onDocumentChange?: (open: boolean) => void }) {
  const viewKey = `smartline.notes.view.${notebook.owner ?? 'local'}.`;
  const [notes, setNotes] = useState<NoteInfo[]>([]);
  const [archived, setArchived] = useState<Set<string>>(() => new Set());
  const [links, setLinks] = useState<Map<string, string[]>>(() => new Map());
  const [selection, setSelection] = useState<{ id: string; session: NoteDocument; target?: { offset: number } }>();
  const [query, setQuery] = useState('');
  const [showTrash, setShowTrash] = useState(false);
  const [mobileDocument, setMobileDocument] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [folderFilter, setFolderFilter] = useState('');
  const [quick, setQuick] = useState(false);
  const [librarySheet, setLibrarySheet] = useState(false);
  const [missingTitle, setMissingTitle] = useState('');
  const [repair, setRepair] = useState<{ source: NoteInfo; title: string }>();
  const [recent, setRecent] = useState<string[]>(() => {
    const stored = storedNoteView<unknown>(viewKey + 'recent', []);
    return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string').slice(0, 12) : [];
  });
  const [navigation, setNavigation] = useState<{ ids: string[]; cursor: number }>({ ids: [], cursor: -1 });
  const [pending, setPending] = useState<string[]>([]);
  const [assetStatus, setAssetStatus] = useState('');
  const placements = useRef(new Map<string, ViewPlacement>());
  const list = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  const workspace = useRef<HTMLElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const catalogState = useSyncExternalStore(notebook.catalog.subscribe, notebook.catalog.getState, notebook.catalog.getState);
  const [catalogReady, setCatalogReady] = useState(false);

  const savePlacement = (id: string, next: ViewPlacement) => {
    placements.current.set(id, next);
    try { localStorage.setItem(viewKey + id, JSON.stringify(next)); } catch { /* Position remains available in this session. */ }
  };
  const loadPlacement = (id: string) => {
    const saved = placements.current.get(id) ?? storedNoteView<Partial<ViewPlacement>>(viewKey + id, {});
    if (typeof saved.anchor === 'number' && typeof saved.scroll === 'number' && saved.anchor >= 0 && saved.scroll >= 0) {
      return { anchor: saved.anchor, scroll: saved.scroll };
    }
  };

  useEffect(() => {
    try { localStorage.setItem(viewKey + 'recent', JSON.stringify(recent)); } catch { /* Optional preference. */ }
  }, [recent, viewKey]);

  useLayoutEffect(() => {
    if (!mobileDocument && list.current) list.current.scrollTop = listScroll.current;
  }, [mobileDocument]);

  useEffect(() => {
    const viewport = window.visualViewport;
    const node = workspace.current;
    if (!viewport || !node) return;
    const refresh = () => {
      const shortened = window.innerHeight - viewport.height > 100;
      if (shortened) node.style.setProperty('--notes-available-height', `${Math.max(180, viewport.height - Math.max(0, node.getBoundingClientRect().top))}px`);
      else node.style.removeProperty('--notes-available-height');
    };
    viewport.addEventListener('resize', refresh);
    return () => viewport.removeEventListener('resize', refresh);
  }, []);

  const retryAssets = useCallback(async () => {
    try {
      const result = await syncAttachments(notebook.owner);
      if (mounted.current) setAssetStatus(result.failed ? `${result.failed} 个附件同步失败`
        : result.pending ? `${result.pending} 个附件等待联网` : '');
    } catch { if (mounted.current) setAssetStatus('无法读取附件队列'); }
  }, [notebook.owner]);

  useEffect(() => {
    mounted.current = true;
    const refresh = () => {
      setNotes(Array.from(notebook.notes.values()).sort((a, b) => b.createdAt - a.createdAt));
      setArchived(new Set(Array.from(notebook.trash.keys()).filter(id => notebook.trash.get(id))));
    };
    notebook.notes.observe(refresh);
    notebook.trash.observe(refresh);
    const refreshLinks = () => setLinks(new Map(notebook.links));
    notebook.links.observe(refreshLinks);
    refresh();
    refreshLinks();
    void notebook.catalog.ready.then(ready => { if (mounted.current) setCatalogReady(ready); });
    const updatePending = () => setPending(notebook.pending());
    const interval = window.setInterval(updatePending, 850);
    const retry = () => { void retryAssets(); updatePending(); };
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        setQuick(true);
      }
    };
    updatePending();
    retry();
    window.addEventListener('online', retry);
    window.addEventListener('keydown', shortcut);
    return () => {
      mounted.current = false;
      notebook.notes.unobserve(refresh);
      notebook.trash.unobserve(refresh);
      notebook.links.unobserve(refreshLinks);
      window.clearInterval(interval);
      window.removeEventListener('online', retry);
      window.removeEventListener('keydown', shortcut);
    };
  }, [notebook, retryAssets]);

  const allActive = useMemo(() => notes.filter(note => !archived.has(note.id)), [notes, archived]);
  const searchPool = useMemo(() => notes.filter(note => showTrash === archived.has(note.id)
    && (!folderFilter
      || (folderFilter === UNGROUPED_FOLDER ? !note.folder : note.folder === folderFilter || Boolean(note.folder?.startsWith(folderFilter + '/'))))),
  [notes, archived, showTrash, folderFilter]);
  const ids = useMemo(() => searchPool.map(note => note.id), [searchPool]);
  const { hits, indexing, missing, excerpts, excerptsPending } = useNoteSearch(notebook, ids, query, { excerpts: mobile });
  const byHit = useMemo(() => new Map(hits.map(hit => [hit.id, hit])), [hits]);
  const filtered = useMemo(() => searchPool.filter(note => note.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    || byHit.has(note.id)), [searchPool, query, byHit]);
  const folders = useMemo(() => {
    const groups = new Map<string, NoteInfo[]>();
    for (const note of filtered) {
      const path = note.folder ?? '';
      const group = groups.get(path);
      if (group) group.push(note);
      else groups.set(path, [note]);
    }
    return Array.from(groups).sort(([left], [right]) => left.localeCompare(right, 'zh-CN'));
  }, [filtered]);
  const folderChoices = useMemo(() => {
    const pool = notes.filter(note => showTrash === archived.has(note.id));
    return {
      folders: [...new Set(pool.flatMap(note => note.folder ? [note.folder] : []))].sort((a, b) => a.localeCompare(b, 'zh-CN')),
      ungrouped: pool.some(note => !note.folder),
    };
  }, [notes, archived, showTrash]);
  const selected = notes.find(note => note.id === selection?.id);
  const backlinks = useMemo(() => selected ? allActive.filter(note => note.id !== selected.id
    && links.get(note.id)?.some(target => {
      const matches = wikiMatches(target, allActive, note);
      return matches.length === 1 && matches[0].id === selected.id;
    })) : [], [allActive, links, selected]);

  const documentOpen = mobile && mobileDocument && !!selected;
  useEffect(() => { onDocumentChange?.(documentOpen); }, [documentOpen, onDocumentChange]);
  useEffect(() => () => onDocumentChange?.(false), [onDocumentChange]);

  const select = (id: string, position?: number, record = true) => {
    if (list.current && !mobileDocument) listScroll.current = list.current.scrollTop;
    setSelection({ id, session: notebook.select(id), target: position === undefined ? undefined : { offset: position } });
    setMobileDocument(true);
    setRecent(items => [id, ...items.filter(item => item !== id)].slice(0, 12));
    if (record) setNavigation(state => {
      if (state.ids[state.cursor] === id) return state;
      const ids = [...state.ids.slice(Math.max(0, state.cursor - 98), state.cursor + 1), id];
      return { ids, cursor: ids.length - 1 };
    });
  };

  const visit = (step: number) => {
    const cursor = navigation.cursor + step;
    const id = navigation.ids[cursor];
    if (!id) return;
    setNavigation({ ...navigation, cursor });
    select(id, undefined, false);
  };

  const attachFiles = async (files: File[]) => {
    try {
      const links = await saveAttachments(notebook.owner, files);
      void retryAssets();
      return links;
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '附件保存失败。');
      return [];
    }
  };

  const create = async (name = '未命名笔记', folder = '') => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const id = await notebook.create(name, '', folder);
      if (mounted.current) { setShowTrash(false); setQuery(''); select(id); }
    } catch {
      if (mounted.current) setMessage('新建失败，请检查此设备的存储空间。');
    } finally { if (mounted.current) setBusy(false); }
  };

  const importFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const entries = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (!entries.length || busy) return;
    setBusy(true);
    let last: string | undefined;
    let failures = 0;
    for (const file of entries) {
      try {
        if (!/\.(?:md|markdown)$/i.test(file.name)) { failures++; continue; }
        last = await notebook.create(file.name.replace(/\.(?:md|markdown)$/i, ''), await file.text(),
          file.webkitRelativePath.split('/').slice(0, -1).join('/'));
      } catch { failures++; }
      if (!mounted.current) return;
    }
    if (last) { setShowTrash(false); setQuery(''); select(last); }
    setMessage(failures ? `${failures} 个文件未能导入。` : '');
    setBusy(false);
  };

  const exportLibrary = async () => {
    setBusy(true);
    setMessage('');
    try {
      const { strToU8, zipSync } = await import('fflate');
      const files: Record<string, Uint8Array> = Object.create(null);
      const used = new Set<string>();
      for (const note of allActive) {
        const folder = note.folder ? note.folder.split('/').map(safeFilename).join('/') + '/' : '';
        const base = folder + safeFilename(note.title);
        let name = base + '.md';
        for (let suffix = 2; used.has(name.toLowerCase()); suffix++) name = `${base} (${suffix}).md`;
        used.add(name.toLowerCase());
        let markdown = await notebook.readForExport(note.id);
        const relative = '../'.repeat(folder.split('/').filter(Boolean).length);
        for (const path of attachmentPaths(markdown)) {
          if (!files[path]) files[path] = new Uint8Array(await (await readAttachment(notebook.owner, path)).arrayBuffer());
          if (relative) markdown = markdown.split(path).join(relative + path);
        }
        files[name] = strToU8(markdown);
      }
      if (!mounted.current) return;
      const archive = zipSync(files, { level: 0 });
      downloadFile('SmartLine 笔记.zip', new Blob([new Uint8Array(archive)], { type: 'application/zip' }));
    } catch (error) {
      if (mounted.current) setMessage(error instanceof Error ? error.message : '导出笔记失败。');
    } finally { if (mounted.current) setBusy(false); }
  };

  const followLink = async (title: string) => {
    const key = title.split('#', 1)[0].replace(/\.md$/i, '').trim().toLowerCase();
    const alias = allActive.find(note => note.id === notebook.aliases.get(key));
    const found = wikiMatches(title, allActive, selected);
    const matches = found.length ? found : alias ? [alias] : [];
    if (matches.length === 1) {
      setShowTrash(false);
      const fragment = title.split('#').slice(1).join('#');
      if (!fragment) { select(matches[0].id); return; }
      try {
        const offset = headingOffset(await notebook.readForExport(matches[0].id), fragment);
        select(matches[0].id, offset);
        if (offset === undefined) setMessage(`找不到标题「${fragment}」。`);
      } catch { setMessage('这篇笔记尚未缓存，联网后可以定位标题。'); }
    }
    else if (matches.length > 1) {
      setQuery(matches[0].title); setShowTrash(false); setMobileDocument(false);
      setMessage('有多篇同名笔记，请在列表中选择。');
    } else {
      setMissingTitle(title.split('#')[0]);
      setMessage(`找不到笔记「${title}」。`);
    }
  };

  const renameOrMove = async (note: NoteInfo, next: NoteInfo) => {
    if (notePath(note) === notePath(next) || busy) return;
    if (notes.some(item => item.id !== next.id && notePath(item).toLowerCase() === notePath(next).toLowerCase())) {
      setMessage('目标文件夹已有同名笔记。');
      return;
    }
    setBusy(true);
    try {
      const affected: NoteInfo[] = [];
      for (const source of notes) {
        const markdown = await notebook.readForExport(source.id);
        if (linkChanges(markdown, source, notes, next).length) affected.push(source);
      }
      notebook.catalog.doc.transact(() => {
        notebook.aliases.set(notePath(note).toLowerCase(), note.id);
        if (notes.filter(item => item.title.toLowerCase() === note.title.toLowerCase()).length === 1) notebook.aliases.set(note.title.toLowerCase(), note.id);
        notebook.notes.update(note, next);
      });
      for (const source of affected) {
        await notebook.withDocument(source.id, session => {
          const body = session.doc.getText('markdown');
          const changes = linkChanges(body.toString(), source, notes, next);
          if (!changes.length) return;
          saveVersion(body);
          session.doc.transact(() => {
            for (const change of changes) {
              body.delete(change.from, change.to - change.from);
              body.insert(change.from, change.insert);
            }
          });
        });
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '无法更新笔记引用。');
    } finally { if (mounted.current) setBusy(false); }
  };

  const chooseQuickNote = async (note: NoteInfo) => {
    if (!repair) {
      select(note.id, byHit.get(note.id)?.position);
      setQuick(false);
      return;
    }
    const parts = repair.title.replace(/\.md$/i, '').split('/');
    const title = parts.pop() ?? repair.title;
    const relative = parts[0] === '.' || parts[0] === '..';
    const path = (relative ? (repair.source.folder ?? '').split('/').filter(Boolean) : []);
    for (const part of parts) {
      if (part === '..') path.pop();
      else if (part && part !== '.') path.push(part);
    }
    const placeholder = { id: 'unresolved-reference', title, folder: path.join('/'), createdAt: 0 };
    let changed = false;
    try {
      await notebook.withDocument(repair.source.id, session => {
        const body = session.doc.getText('markdown');
        const changes = linkChanges(body.toString(), repair.source, [...allActive, placeholder], { ...note, id: placeholder.id });
        if (!changes.length) return;
        saveVersion(body);
        session.doc.transact(() => {
          for (const change of changes) {
            body.delete(change.from, change.to - change.from);
            body.insert(change.from, change.insert);
          }
        });
        changed = true;
      });
      setMessage(changed ? '已修复笔记链接。' : '原链接已改变，请重新打开需要修复的链接。');
    } catch { setMessage('链接修改失败，请确认原笔记已缓存。'); }
    setQuick(false);
    setRepair(undefined);
    setMissingTitle('');
  };

  const dismissQuick = () => { setQuick(false); setRepair(undefined); };

  const noteButton = (note: NoteInfo) => <button type="button" key={note.id} aria-current={note.id === selection?.id ? 'true' : undefined}
    onClick={() => { setMessage(''); select(note.id, byHit.get(note.id)?.position); }} title={notePath(note)}><FileText /><span>{note.title}</span>
    {query && byHit.has(note.id) && <small className="notes-search-snippet">{byHit.get(note.id)?.snippet}</small>}</button>;

  const renderUploadStatus = () => (pending.length > 0 || assetStatus) && <details className={`notes-upload-status${mobile ? ' notes-m-upload' : ''}`}>
    <summary>{assetStatus || `${pending.length} 篇笔记待同步`}</summary>
    {pending.map(id => {
      const note = notebook.notes.get(id);
      const failed = noteSyncFailure(notebook.owner, id);
      return note && <button type="button" key={id} onClick={() => select(id)}>{note.title}
        {failed ? ` · 同步失败 ${new Date(failed).toLocaleTimeString('zh-CN')}` : ''}
      </button>;
    })}
    {assetStatus && <button type="button" onClick={() => void retryAssets()}>重试附件同步</button>}
  </details>;

  const noteDocument = selected && selection && <NoteDocumentView key={`${selected.id}-${mobile ? 'm' : 'd'}`} info={selected} session={selection.session}
    notes={allActive} backlinks={backlinks} openNote={select} archived={archived.has(selected.id)}
    back={() => setMobileDocument(false)} followLink={title => { void followLink(title); }}
    owner={notebook.owner} attachFiles={attachFiles} target={selection.target}
    placement={loadPlacement(selected.id)} savePlacement={next => savePlacement(selected.id, next)}
    navBack={navigation.cursor > 0 ? () => visit(-1) : undefined}
    navForward={navigation.cursor < navigation.ids.length - 1 ? () => visit(1) : undefined}
    rename={title => { void renameOrMove(selected, { ...selected, title: noteTitle(title) }); }}
    move={path => { void renameOrMove(selected, { ...selected, folder: noteFolder(path) }); }}
    toggleTrash={() => { notebook.trash.set(selected.id, !archived.has(selected.id)); }}
    mobile={mobile} />;

  return <section ref={workspace} className="notes-workspace" aria-label="笔记工作区" data-document={mobileDocument && !!selected} data-mobile={mobile || undefined}>
    {mobile ? <>
      {!(mobileDocument && selected) && <div className="notes-m-library">
        <header className="notes-m-head">
          <div className="notes-m-heading">
            <h1>笔记</h1>
            <p>{allActive.length} 篇 · {new Set(allActive.flatMap(note => note.folder ? [note.folder] : [])).size} 个文件夹{showTrash ? ' · 回收站' : ''}</p>
          </div>
          <button type="button" className="notes-m-iconbtn" aria-label="更多操作" title="更多操作" onClick={() => setLibrarySheet(true)}><MoreHorizontal size={22} /></button>
        </header>
        <div className="notes-m-search">
          <Search size={17} aria-hidden="true" />
          <input placeholder="搜索标题和正文" aria-label="搜索笔记标题" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && filtered[0]) select(filtered[0].id, byHit.get(filtered[0].id)?.position);
          }} />
          {query && <button type="button" className="notes-m-clear" aria-label="清空搜索" onClick={() => setQuery('')}><X size={18} /></button>}
        </div>
        <div className="notes-m-chips" role="group" aria-label="按文件夹筛选">
          <button type="button" className={!folderFilter ? 'is-active' : ''} aria-pressed={!folderFilter} onClick={() => setFolderFilter('')}>全部</button>
          {folderChoices.folders.map(folder => <button type="button" key={folder} className={folderFilter === folder ? 'is-active' : ''}
            aria-pressed={folderFilter === folder} onClick={() => setFolderFilter(folder)}>{folder}</button>)}
          {folderChoices.ungrouped && <button type="button" className={folderFilter === UNGROUPED_FOLDER ? 'is-active' : ''}
            aria-pressed={folderFilter === UNGROUPED_FOLDER} onClick={() => setFolderFilter(UNGROUPED_FOLDER)}>未分组</button>}
        </div>
        {query && (indexing || missing > 0) && <p className="notes-m-status" role="status">{indexing ? '正在建立正文索引…' : `${missing} 篇笔记尚未缓存`}</p>}
        {renderUploadStatus()}
        <div className="notes-m-list" ref={list}>
          {filtered.length === 0 && <div className="notes-m-empty">
            <span className="notes-m-empty-icon" aria-hidden="true"><NotebookPen size={26} /></span>
            <strong>{catalogState === 'error' ? '无法读取本地存储。' : !catalogReady ? '正在打开笔记库…'
              : query ? '没有匹配的笔记。' : showTrash ? '回收站为空。' : '还没有笔记。'}</strong>
            {catalogReady && !query && !showTrash && catalogState !== 'error' && <div className="notes-m-empty-actions">
              <button type="button" className="notes-m-btn notes-m-btn--primary" disabled={busy} onClick={() => void create()}>新建笔记</button>
              <button type="button" className="notes-m-btn" disabled={!catalogReady || busy} onClick={() => files.current?.click()}>导入 Markdown</button>
            </div>}
          </div>}
          {folders.map(([path, group]) => <section key={path || UNGROUPED_FOLDER} className="notes-m-group">
            <div className="notes-m-group-head"><Folder size={14} aria-hidden="true" /><strong>{path || '未分组'}</strong><span>{group.length} 篇</span></div>
            <div className="notes-m-card">
              {group.map(note => {
                const excerpt = excerpts[note.id];
                const hit = byHit.get(note.id);
                const snippet = hit ? cleanSnippet(hit.snippet) : '';
                return <button type="button" key={note.id} className="notes-m-row" aria-label={note.title}
                  aria-current={note.id === selection?.id ? 'true' : undefined}
                  onClick={() => { setMessage(''); select(note.id, byHit.get(note.id)?.position); }}>
                  <span className="notes-m-row-main">
                    <strong>{note.title}</strong>
                    {query && snippet
                      ? <span className="notes-m-preview"><Highlighted text={snippet} query={query} /></span>
                      : <span className="notes-m-preview">{excerpt?.preview || (excerptsPending ? '正在读取摘要…' : query ? '' : '暂无正文')}</span>}
                    <span className="notes-m-meta">
                      <span>{noteDateLabel(note.createdAt)}</span>
                      {excerpt && excerpt.tasks > 0 && <><i aria-hidden="true" /><span>待办 {excerpt.done}/{excerpt.tasks}</span></>}
                      {excerpt?.hasMath && <><i aria-hidden="true" /><span>含公式</span></>}
                    </span>
                  </span>
                  <ChevronRight size={18} className="notes-m-chev" aria-hidden="true" />
                </button>;
              })}
            </div>
          </section>)}
        </div>
        <input type="file" ref={files} accept=".md,.markdown,text/markdown" multiple hidden onChange={event => void importFiles(event)} />
        <button type="button" className="notes-m-fab" aria-label="新建笔记" title="新建笔记" disabled={!catalogReady || busy}
          onClick={() => void create()}><Plus size={26} aria-hidden="true" /></button>
      </div>}
      {mobileDocument && selected && selection && <main className="notes-main notes-m-main">{noteDocument}</main>}
      {librarySheet && <NotesSheet title="笔记库" onClose={() => setLibrarySheet(false)}>
        <div className="notes-m-sheet-card">
          <SheetRow icon={<Search size={19} />} label="快速打开" hint="Ctrl P" onClick={() => { setLibrarySheet(false); setQuick(true); }} />
          <SheetRow icon={<Import size={19} />} label="导入 Markdown" disabled={!catalogReady || busy} onClick={() => { setLibrarySheet(false); files.current?.click(); }} />
          <SheetRow icon={<Download size={19} />} label="导出笔记库" disabled={busy || allActive.length === 0} onClick={() => { setLibrarySheet(false); void exportLibrary(); }} />
        </div>
        <div className="notes-m-sheet-card">
          <SheetRow icon={<Trash2 size={19} />} label={showTrash ? '返回全部笔记' : '回收站'} hint={showTrash ? undefined : `${archived.size} 篇`} pressed={showTrash}
            onClick={() => { setShowTrash(!showTrash); setQuery(''); setLibrarySheet(false); }} />
        </div>
      </NotesSheet>}
    </> : <>
      <aside className="notes-sidebar" aria-label="笔记列表">
        <header className="notes-library-header">
          <div><NotebookPen size={19} /><h1>笔记</h1></div>
          <button type="button" className="notes-icon" aria-label="导入 Markdown" title="导入 Markdown"
            disabled={!catalogReady || busy} onClick={() => files.current?.click()}><Import /></button>
          <button type="button" className="notes-icon notes-primary" aria-label="新建笔记" title="新建笔记"
            disabled={!catalogReady || busy} onClick={() => void create()}><FilePlus2 /></button>
          <input type="file" ref={files} accept=".md,.markdown,text/markdown" multiple hidden onChange={event => void importFiles(event)} />
        </header>
        <label className="notes-search"><Search /><input placeholder="搜索标题和正文" aria-label="搜索笔记标题"
          value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && filtered[0]) select(filtered[0].id, byHit.get(filtered[0].id)?.position);
          }} /></label>
        <div className="notes-library-tools">
          <button type="button" className="notes-quiet-button" onClick={() => setQuick(true)}>快速打开</button>
          <select aria-label="按文件夹筛选" value={folderFilter} onChange={event => setFolderFilter(event.target.value)}>
            <option value="">全部文件夹</option>
            {[...new Set(notes.flatMap(note => note.folder ? [note.folder] : []))].sort().map(folder => <option key={folder}>{folder}</option>)}
          </select>
        </div>
        {query && (indexing || missing > 0) && <p className="notes-list-empty" role="status">{indexing ? '正在建立正文索引…' : `${missing} 篇笔记尚未缓存`}</p>}
        <div className="notes-list-heading"><span>{showTrash ? '回收站' : '全部笔记'}</span><span>{filtered.length}</span></div>
        <div className="notes-list" ref={list}>
          {folders.map(([path, group]) => path ? <details key={path} className="notes-folder" open>
            <summary><Folder size={15} /><span>{path}</span></summary>{group.map(noteButton)}
          </details> : group.map(noteButton))}
          {filtered.length === 0 && <p className="notes-list-empty">
            {catalogState === 'error' ? '无法读取本地存储。' : !catalogReady ? '正在打开笔记库…'
              : query ? '没有匹配的笔记。' : showTrash ? '回收站为空。' : '还没有笔记。'}
          </p>}
        </div>
        <footer className="notes-library-footer">
          <button className="notes-trash-toggle" type="button" aria-pressed={showTrash}
            onClick={() => { setShowTrash(!showTrash); setQuery(''); }}><Trash2 size={16} />{showTrash ? '返回全部笔记' : '回收站'}</button>
          <button type="button" className="notes-icon" aria-label="导出笔记库" title="导出笔记库"
            disabled={busy || allActive.length === 0} onClick={() => void exportLibrary()}><Download /></button>
        </footer>
        {renderUploadStatus()}
      </aside>
      <main className="notes-main">
        {selected && selection ? <NoteDocumentView key={selected.id} info={selected} session={selection.session}
          notes={allActive} backlinks={backlinks} openNote={select} archived={archived.has(selected.id)}
          back={() => setMobileDocument(false)} followLink={title => { void followLink(title); }}
          owner={notebook.owner} attachFiles={attachFiles} target={selection.target}
          placement={loadPlacement(selected.id)} savePlacement={next => savePlacement(selected.id, next)}
          navBack={navigation.cursor > 0 ? () => visit(-1) : undefined}
          navForward={navigation.cursor < navigation.ids.length - 1 ? () => visit(1) : undefined}
          rename={title => { void renameOrMove(selected, { ...selected, title: noteTitle(title) }); }}
          move={path => { void renameOrMove(selected, { ...selected, folder: noteFolder(path) }); }}
          toggleTrash={() => { notebook.trash.set(selected.id, !archived.has(selected.id)); }} />
          : <div className="notes-empty-document">
            <PanelLeft size={32} strokeWidth={1.45} /><h2>{allActive.length ? '选择一篇笔记' : '写下第一篇笔记'}</h2>
            <button type="button" onClick={() => void create()} disabled={!catalogReady || busy}>新建笔记</button>
          </div>}
      </main>
    </>}
    {quick && <div className="notes-quick-overlay">
      <div className="notes-panel notes-quick" role="dialog" aria-modal="true" aria-label="快速打开笔记" onKeyDown={event => {
        if (event.key === 'Escape') dismissQuick();
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing && filtered[0]) {
          void chooseQuickNote(filtered[0]);
        }
      }}>
        <header><strong>{repair ? '选择新的链接目标' : '快速打开'}</strong><button type="button" onClick={dismissQuick}>关闭</button></header>
        <input autoFocus aria-label="快速搜索" placeholder="输入标题或正文" value={query} onChange={event => setQuery(event.target.value)} />
        <div className="notes-quick-results">
          {(query.trim() ? filtered : [...recent.map(id => allActive.find(note => note.id === id)).filter((note): note is NoteInfo => !!note),
            ...allActive.filter(note => !recent.includes(note.id))]).slice(0, 20).map(note =>
            <button key={note.id} type="button" onClick={() => void chooseQuickNote(note)}>
              <strong>{note.title}</strong>{note.folder && <small>{note.folder}</small>}{byHit.get(note.id) && <small>{byHit.get(note.id)?.snippet}</small>}
            </button>)}
          {query.trim() && !filtered.length && <p className="notes-muted">{indexing ? '正在搜索正文…' : '没有匹配的笔记。'}</p>}
        </div>
      </div>
    </div>}
    {message && <div className="notes-notice" role="status"><span>{message}</span>
      {missingTitle && <button type="button" onClick={() => {
        const parts = missingTitle.split('/');
        setMissingTitle('');
        void create(parts.pop() ?? missingTitle, parts.join('/'));
      }}>创建笔记</button>}
      {missingTitle && selected && <button type="button" onClick={() => {
        setRepair({ source: selected, title: missingTitle });
        setMissingTitle('');
        setMessage('');
        setQuery('');
        setShowTrash(false);
        setFolderFilter('');
        setQuick(true);
      }}>修复链接</button>}
      <button type="button" onClick={() => { setMessage(''); setMissingTitle(''); }} aria-label="关闭提示">×</button></div>}
  </section>;
}

export default function NotesWorkspace({ onDocumentChange }: { onDocumentChange?: (open: boolean) => void } = {}) {
  const auth = useAuth();
  const owner = liveblocksAuthMode === 'authenticated' && auth.status === 'authenticated'
    ? auth.userId?.toLowerCase().replace(/[^a-z0-9_-]/g, '-') : undefined;
  const mobile = useNarrowNotes();
  const [state, setState] = useState<{ owner?: string; notebook: Notebook }>();
  useEffect(() => {
    const { notebook, release } = acquireNotebook(owner);
    setState({ owner, notebook });
    return () => { notebook.clearSelection(); release(); };
  }, [owner]);
  if (!state || state.owner !== owner) return <p className="notes-message" role="status">正在打开笔记库…</p>;
  return <NotebookView key={owner ?? 'local'} notebook={state.notebook} mobile={mobile} onDocumentChange={onDocumentChange} />;
}
