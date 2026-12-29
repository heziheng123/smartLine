import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import DOMPurify from 'dompurify';
import { ArrowLeft, Bold, Eye, Heading1, Link2, List, Maximize2, Minimize2, MoreHorizontal } from 'lucide-react';
import { readJsonStorage, writeJsonStorage } from '@/utils/persistence';
import { MIND_MAP_NOTE_MAX_LENGTH, type MindMapNode, type MindMapSaveStatus } from '../model';
import { renderMindMapMarkdown } from '../richText';
import { canVisuallyEditMarkdown, markdownHeadings, visualDomToMarkdown } from './visualMarkdown';
import styles from './NodeDocumentEditor.module.css';

interface Props {
  documentId: string;
  node: MindMapNode;
  targets: MindMapNode[];
  saveStatus: MindMapSaveStatus;
  onSave: (id: string, markdown: string, expected: string) => boolean;
  onPersist: () => Promise<boolean>;
  onNavigate: (id: string) => void;
  onCreateChild: (text: string) => string | null;
  backlinks: MindMapNode[];
  targetPath: (id: string) => string;
  searchTarget?: { nodeId: string; offset: number; query: string } | null;
  onShowProperties: () => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
}

const safeFileName = (name: string) => name.trim().replace(/[<>:"/\\|?*]/g, '-').replace(/\p{Cc}/gu, '-').slice(0, 80) || '节点文档';
const canOpenVisual = (source: string, targets: MindMapNode[]) => source.length < 20_000 && canVisuallyEditMarkdown(source, targets);
const visualLimitMessage = '文档超过可视化编辑限制或包含无法完整保留的语法，请使用 Markdown 模式编辑。';
const conflictMessage = '文档在其他位置发生了更改，请选择要保留的版本。';
const draftStorageError = '冲突草稿未能写入本机存储，请导出草稿或先处理冲突。';
const conflictDraftsInMemory = new Map<string, string>();

export function NodeDocumentEditor({ documentId, node, targets, saveStatus, onSave, onPersist, onNavigate, onCreateChild, backlinks, targetPath, searchTarget, onShowProperties, expanded, onExpandedChange }: Props) {
  const draftKey = `smart-line-node-document-conflict-v1:${JSON.stringify([documentId, node.id])}`;
  const [recovered] = useState(() => {
    const value = conflictDraftsInMemory.get(draftKey) ?? readJsonStorage<unknown>(draftKey);
    return typeof value === 'string' && value.length <= MIND_MAP_NOTE_MAX_LENGTH && value !== node.note ? value : null;
  });
  const [draft, setDraft] = useState(recovered ?? node.note);
  const [previewDraft, setPreviewDraft] = useState(draft);
  const [mode, setMode] = useState<'write' | 'split' | 'read' | 'visual'>(() =>
    canOpenVisual(draft, targets) ? 'visual' : 'write');
  const [showNavigator, setShowNavigator] = useState(false);
  const [selectionBubble, setSelectionBubble] = useState<{ left: number; top: number } | null>(null);
  const [query, setQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [error, setError] = useState(recovered !== null ? conflictMessage : '');
  const [conflict, setConflict] = useState(recovered !== null);
  const [resolving, setResolving] = useState(false);
  const [linkQuery, setLinkQuery] = useState<string | null>(null);
  const [linkIndex, setLinkIndex] = useState(0);
  const [replaceValue, setReplaceValue] = useState('');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const draftUpdateTimer = useRef<number | null>(null);
  const visualEditor = useRef<HTMLDivElement>(null);
  const documentRoot = useRef<HTMLDivElement>(null);
  const moreMenu = useRef<HTMLDetailsElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const draftRef = useRef(draft);
  const lastSaved = useRef(node.note);
  const latestSave = useRef(onSave);
  const latestPersist = useRef(onPersist);
  const latestTargets = useRef(targets);
  const conflictRef = useRef(conflict);
  const linkSelection = useRef<{ start: number; end: number } | Range | null>(null);
  latestSave.current = onSave;
  latestPersist.current = onPersist;
  latestTargets.current = targets;

  const persistConflict = useMemo(() => (value: string) => {
    const saved = writeJsonStorage(draftKey, value, 'mind-map-document-conflict');
    if (!saved) conflictDraftsInMemory.set(draftKey, value);
    else conflictDraftsInMemory.delete(draftKey);
    return saved;
  }, [draftKey]);
  const saveDraft = useCallback((value: string, report = true) => {
    if (!conflictRef.current && value === lastSaved.current) return;
    if (!conflictRef.current && latestSave.current(node.id, value, lastSaved.current)) {
      lastSaved.current = value;
      return;
    }
    if (!conflictRef.current) void latestPersist.current();
    conflictRef.current = true;
    const saved = persistConflict(value);
    if (report) {
      setConflict(true);
      setError(saved ? conflictMessage : draftStorageError);
    }
  }, [node.id, persistConflict]);

  useEffect(() => {
    if (!conflict) return;
    const protectDraft = (event: BeforeUnloadEvent) => {
      if (persistConflict(draftRef.current)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', protectDraft);
    return () => window.removeEventListener('beforeunload', protectDraft);
  }, [conflict, persistConflict]);

  useEffect(() => () => {
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
  }, []);

  const commitBufferedDraft = () => {
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
    draftUpdateTimer.current = null;
    if (draftRef.current !== draft) setDraft(draftRef.current);
  };

  const onTextChange = (value: string) => {
    draftRef.current = value;
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
    if (value.length < 20_000) {
      draftUpdateTimer.current = null;
      setDraft(value);
      return;
    }
    draftUpdateTimer.current = window.setTimeout(() => {
      draftUpdateTimer.current = null;
      setDraft(draftRef.current);
    }, 120);
  };

  useEffect(() => {
    if (draft.length < 20_000) return;
    const timer = window.setTimeout(() => setPreviewDraft(draft), 500);
    return () => window.clearTimeout(timer);
  }, [draft]);

  useEffect(() => {
    if (conflictRef.current) return;
    if (draftRef.current === lastSaved.current) {
      if (node.note === draftRef.current) return;
      draftRef.current = node.note;
      lastSaved.current = node.note;
      setDraft(node.note);
      setPreviewDraft(node.note);
      if (textarea.current) textarea.current.value = node.note;
      if (visualEditor.current) {
        if (canOpenVisual(node.note, latestTargets.current)) visualEditor.current.innerHTML = renderMindMapMarkdown(node.note, latestTargets.current);
        else { setMode('write'); setError(visualLimitMessage); }
      }
    } else if (node.note !== lastSaved.current && node.note !== draftRef.current) {
      conflictRef.current = true;
      setConflict(true);
      setError(persistConflict(draftRef.current) ? conflictMessage : draftStorageError);
      void latestPersist.current();
    }
  }, [node.note, persistConflict]);

  useEffect(() => {
    if (!conflict) return;
    if (!persistConflict(draftRef.current)) setError(draftStorageError);
  }, [draft, conflict, persistConflict]);

  useEffect(() => {
    if (draft === lastSaved.current || conflict) return;
    const timer = window.setTimeout(() => saveDraft(draftRef.current), 900);
    return () => window.clearTimeout(timer);
  }, [draft, conflict, saveDraft]);

  useEffect(() => () => saveDraft(draftRef.current, false), [saveDraft]);

  useEffect(() => {
    const savePending = () => saveDraft(draftRef.current);
    const saveWhenHidden = () => { if (window.document.visibilityState === 'hidden') savePending(); };
    window.addEventListener('pagehide', savePending);
    window.document.addEventListener('visibilitychange', saveWhenHidden);
    return () => {
      window.removeEventListener('pagehide', savePending);
      window.document.removeEventListener('visibilitychange', saveWhenHidden);
    };
  }, [saveDraft]);

  const matches = useMemo(() => {
    if (!query) return [];
    const found: number[] = [];
    const source = (mode === 'visual' ? visualEditor.current?.textContent ?? draft : draft).toLocaleLowerCase();
    const needle = query.toLocaleLowerCase();
    for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + Math.max(1, needle.length))) found.push(at);
    return found;
  }, [draft, mode, query]);
  const parsedDraft = mode === 'read' || draft.length < 20_000 ? draft : previewDraft;
  const headings = useMemo(() => markdownHeadings(parsedDraft), [parsedDraft]);
  const rendered = useMemo(() => mode === 'split' || mode === 'read'
    ? renderMindMapMarkdown(parsedDraft, targets, { readOnly: true }) : '', [parsedDraft, mode, targets]);
  const dirty = draft !== lastSaved.current;

  useEffect(() => {
    if (!searchTarget || searchTarget.nodeId !== node.id) return;
    commitBufferedDraft();
    setMode('write');
    setShowNavigator(true);
    setQuery(searchTarget.query);
    window.requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(searchTarget.offset, searchTarget.offset + searchTarget.query.length);
    });
    // Each search result supplies a new target object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTarget]);

  useEffect(() => {
    if (mode === 'visual' && visualEditor.current) visualEditor.current.innerHTML = renderMindMapMarkdown(draftRef.current, targets);
    // Populate only when entering visual mode. Replacing HTML during typing moves the caret.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, node.id]);

  const syncVisual = () => {
    if (!visualEditor.current) return;
    const next = visualDomToMarkdown(visualEditor.current);
    if (next.length > MIND_MAP_NOTE_MAX_LENGTH) {
      window.document.execCommand('undo');
      setError(`文档最多 ${MIND_MAP_NOTE_MAX_LENGTH.toLocaleString()} 字符。`);
      return;
    }
    draftRef.current = next;
    setDraft(next);
  };

  const visualCommand = (command: string, value?: string) => {
    visualEditor.current?.focus();
    window.document.execCommand(command, false, value);
    syncVisual();
    setSelectionBubble(null);
  };

  const updateSelectionBubble = () => {
    const selection = window.getSelection();
    const root = visualEditor.current;
    const wrapper = documentRoot.current;
    if (mode !== 'visual' || !selection || selection.isCollapsed || !root || !wrapper || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) {
      setSelectionBubble(null);
      return;
    }
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const bounds = wrapper.getBoundingClientRect();
    setSelectionBubble({ left: Math.max(70, Math.min(bounds.width - 70, rect.left + rect.width / 2 - bounds.left)), top: Math.max(84, rect.top - bounds.top - 42) });
  };

  const openLinkPicker = () => {
    if (mode === 'visual') linkSelection.current = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0).cloneRange() : null;
    else linkSelection.current = textarea.current ? { start: textarea.current.selectionStart, end: textarea.current.selectionEnd } : null;
    setLinkIndex(0);
    setLinkQuery('');
  };

  const insertNodeLink = (target: Pick<MindMapNode, 'id' | 'text'>) => {
    const label = target.text || '未命名节点';
    if (mode === 'visual') {
      visualEditor.current?.focus();
      const selection = window.getSelection();
      if (linkSelection.current instanceof Range && selection) {
        selection.removeAllRanges();
        selection.addRange(linkSelection.current);
      }
      const selected = selection?.toString().trim();
      const href = `#mind-map-node:${encodeURIComponent(target.id)}`;
      if (selected) visualCommand('createLink', href);
      else visualCommand('insertHTML', `<a href="${href}">${label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</a>`);
    } else {
      const input = textarea.current;
      const saved = linkSelection.current;
      const start = saved && !(saved instanceof Range) ? saved.start : input?.selectionStart ?? 0;
      const end = saved && !(saved instanceof Range) ? saved.end : input?.selectionEnd ?? start;
      const source = draftRef.current;
      const labelText = source.slice(start, end) || label;
      if (labelText.includes('\n')) { setError('请只选择同一行的文字添加节点链接。'); return; }
      const link = `[${labelText.replace(/([\\[\]])/g, '\\$1')}](#mind-map-node:${encodeURIComponent(target.id)})`;
      const next = source.slice(0, start) + link + source.slice(end);
      if (next.length <= MIND_MAP_NOTE_MAX_LENGTH) {
        onTextChange(next);
        if (input) input.value = next;
        focusRange(start + link.length);
      }
    }
    linkSelection.current = null;
    setLinkQuery(null);
  };

  const createChildFromSelection = () => {
    const visualRange = mode === 'visual' && window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0).cloneRange() : null;
    const input = textarea.current;
    const start = input?.selectionStart ?? 0;
    const end = input?.selectionEnd ?? start;
    const selected = (visualRange ? visualRange.toString() : draftRef.current.slice(start, end)).trim();
    if (!selected) return;
    if (selected.includes('\n')) { setError('请选择同一段中的文字创建子节点。'); return; }
    if (visualRange && (visualRange.startContainer.parentElement?.closest('pre, code, a') || visualRange.endContainer.parentElement?.closest('pre, code, a'))) {
      setError('请在普通正文中选中文字创建子节点。'); return;
    }
    if (draftRef.current.length + 90 > MIND_MAP_NOTE_MAX_LENGTH) { setError('文档已接近字数上限，无法插入子节点链接。'); return; }
    const id = onCreateChild(selected);
    if (!id) { setError('无法在当前节点下创建子节点。'); return; }
    const target = { id, text: selected.slice(0, 80) };
    linkSelection.current = visualRange ?? { start, end };
    insertNodeLink(target);
  };

  const format = (kind: 'h1' | 'h2' | 'bold' | 'italic' | 'list' | 'task' | 'link' | 'wiki') => {
    if (kind === 'wiki') { openLinkPicker(); return; }
    if (mode !== 'visual') {
      if (kind === 'h1') insertLine('# ');
      else if (kind === 'h2') insertLine('## ');
      else if (kind === 'bold') insert('**', '**');
      else if (kind === 'italic') insert('*', '*');
      else if (kind === 'list') insertLine('- ');
      else if (kind === 'task') insertLine('- [ ] ');
      else if (kind === 'link') insert('[', '](https://)', '链接文字');
      return;
    }
    if (kind === 'h1' || kind === 'h2') visualCommand('formatBlock', kind.toUpperCase());
    else if (kind === 'bold' || kind === 'italic') visualCommand(kind);
    else if (kind === 'list') visualCommand('insertUnorderedList');
    else if (kind === 'task') visualCommand('insertHTML', '<ul><li><input type="checkbox">待办事项</li></ul>');
    else if (kind === 'link') {
      const href = window.prompt('链接地址（https://）');
      if (href && /^https:\/\//i.test(href)) visualCommand('createLink', href);
    }
  };

  const focusRange = (start: number, end = start) => {
    setMode((current) => current === 'read' || current === 'visual' ? 'split' : current);
    window.requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(start, end);
    });
  };

  const insert = (before: string, after = '', placeholder = '文本') => {
    const input = textarea.current;
    if (!input) return;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const source = draftRef.current;
    const selection = source.slice(start, end) || placeholder;
    const next = source.slice(0, start) + before + selection + after + source.slice(end);
    if (next.length > MIND_MAP_NOTE_MAX_LENGTH) return;
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
    draftUpdateTimer.current = null;
    input.value = next;
    draftRef.current = next;
    setDraft(next);
    focusRange(start + before.length, start + before.length + selection.length);
  };

  const insertLine = (prefix: string) => {
    const input = textarea.current;
    if (!input) return;
    const source = draftRef.current;
    const start = source.lastIndexOf('\n', input.selectionStart - 1) + 1;
    const next = source.slice(0, start) + prefix + source.slice(start);
    if (next.length > MIND_MAP_NOTE_MAX_LENGTH) return;
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
    draftUpdateTimer.current = null;
    input.value = next;
    draftRef.current = next;
    setDraft(next);
    focusRange(input.selectionStart + prefix.length);
  };

  const flush = () => {
    commitBufferedDraft();
    saveDraft(draftRef.current);
  };

  const resolveConflict = async (choice: 'mine' | 'latest') => {
    const next = choice === 'mine' ? draftRef.current : node.note;
    if (choice === 'mine') {
      setResolving(true);
      try {
        if (!latestSave.current(node.id, next, node.note) || !await onPersist()) {
          setError('草稿暂未保存，请重试或导出 Markdown。');
          return;
        }
      } finally {
        setResolving(false);
      }
      if (draftRef.current !== next) return;
    }
    try {
      localStorage.removeItem(draftKey);
    } catch {
      setError('本机暂时无法清除冲突记录，请重试。');
      return;
    }
    conflictDraftsInMemory.delete(draftKey);
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
    draftUpdateTimer.current = null;
    lastSaved.current = next;
    draftRef.current = next;
    setDraft(next);
    setPreviewDraft(next);
    if (textarea.current) textarea.current.value = next;
    if (visualEditor.current) {
      if (canOpenVisual(next, targets)) visualEditor.current.innerHTML = renderMindMapMarkdown(next, targets);
      else setMode('write');
    }
    setConflict(false);
    conflictRef.current = false;
    setError(mode === 'visual' && !canOpenVisual(next, targets) ? visualLimitMessage : '');
  };

  const replaceMatches = (all: boolean) => {
    if (!query) return;
    const source = draftRef.current;
    const needle = query.toLocaleLowerCase();
    const lower = source.toLocaleLowerCase();
    const start = all ? 0 : Math.max(0, textarea.current?.selectionStart ?? 0);
    let at = lower.indexOf(needle, start);
    if (at < 0 && !all) at = lower.indexOf(needle);
    if (at < 0) return;
    let next: string;
    if (all) {
      const positions: number[] = [];
      for (let pos = at; pos >= 0; pos = lower.indexOf(needle, pos + query.length)) positions.push(pos);
      next = source;
      for (const pos of positions.reverse()) next = next.slice(0, pos) + replaceValue + next.slice(pos + query.length);
    } else next = source.slice(0, at) + replaceValue + source.slice(at + query.length);
    if (next.length > MIND_MAP_NOTE_MAX_LENGTH) { setError(`文档最多 ${MIND_MAP_NOTE_MAX_LENGTH.toLocaleString()} 字符。`); return; }
    onTextChange(next);
    if (textarea.current) textarea.current.value = next;
    setMode('write');
    focusRange(at, at + replaceValue.length);
  };

  const importMarkdown = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!/\.(md|markdown|txt)$/i.test(file.name) || file.size > MIND_MAP_NOTE_MAX_LENGTH * 4) {
      setError('请选择不超过 800 KB 的 .md、.markdown 或 .txt 文件。');
      return;
    }
    let source: string;
    try { source = (await file.text()).replace(/^\uFEFF/, ''); }
    catch { setError('文件读取失败，请重试。'); return; }
    if (source.length > MIND_MAP_NOTE_MAX_LENGTH) {
      setError(`文档最多 ${MIND_MAP_NOTE_MAX_LENGTH.toLocaleString()} 字符。`);
      return;
    }
    if (draftRef.current.trim() && !window.confirm('导入会替换当前节点的文档正文，确定继续吗？')) return;
    setError('');
    if (draftUpdateTimer.current !== null) window.clearTimeout(draftUpdateTimer.current);
    draftUpdateTimer.current = null;
    if (textarea.current) textarea.current.value = source;
    draftRef.current = source;
    setDraft(source);
    setMode('split');
    focusRange(0);
  };

  const exportMarkdown = () => {
    flush();
    const url = URL.createObjectURL(new Blob([draftRef.current], { type: 'text/markdown;charset=utf-8' }));
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = `${safeFileName(node.text)}.md`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const jumpMatch = (offset: number) => {
    if (!matches.length) return;
    const next = (matchIndex + offset + matches.length) % matches.length;
    const start = matches[next];
    const end = start + query.length;
    setMatchIndex(next);
    if (mode === 'visual' && visualEditor.current) {
      const root = visualEditor.current;
      const walker = window.document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let current = walker.nextNode();
      let position = 0;
      let startNode: Node | null = null;
      let endNode: Node | null = null;
      let startOffset = 0;
      let endOffset = 0;
      while (current) {
        const size = current.textContent?.length ?? 0;
        if (!startNode && start < position + size) { startNode = current; startOffset = start - position; }
        if (end <= position + size) { endNode = current; endOffset = end - position; break; }
        position += size;
        current = walker.nextNode();
      }
      if (startNode && endNode) {
        const range = window.document.createRange();
        range.setStart(startNode, startOffset);
        range.setEnd(endNode, endOffset);
        root.focus();
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        (startNode.parentElement ?? root).scrollIntoView({ block: 'center' });
      }
    } else focusRange(start, end);
  };

  const focusHeading = (index: number, position: number) => {
    if (mode !== 'visual') { focusRange(position); return; }
    const heading = visualEditor.current?.querySelectorAll('h1, h2, h3, h4, h5, h6')[index];
    if (!heading) return;
    heading.scrollIntoView({ block: 'center' });
    visualEditor.current?.focus();
    const range = window.document.createRange();
    range.selectNodeContents(heading);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  };

  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      flush();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      insert('**', '**');
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'i') {
      event.preventDefault();
      insert('*', '*');
    } else if (event.key === 'Tab') {
      event.preventDefault();
      insert('  ', '', '');
    }
  };

  const onVisualKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      syncVisual();
      flush();
    }
  };

  const onVisualPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    const html = event.clipboardData.getData('text/html');
    let content = event.clipboardData.getData('text/plain');
    if (html) {
      content = DOMPurify.sanitize(html, {
        ALLOWED_TAGS: ['p', 'div', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'b', 'strong', 'i', 'em', 's', 'del', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr', 'img', 'span'],
        ALLOWED_ATTR: ['href', 'src', 'alt', 'start', 'title', 'align'],
      });
    }
    window.document.execCommand(html ? 'insertHTML' : 'insertText', false, content);
    syncVisual();
  };

  const togglePreview = () => {
    setSelectionBubble(null);
    if (mode === 'visual') { flush(); setMode('read'); }
    else if (mode === 'read') {
      if (!canOpenVisual(draftRef.current, targets)) { setError(visualLimitMessage); setMode('write'); }
      else setMode('visual');
    }
    else { commitBufferedDraft(); setMode(mode === 'split' ? 'write' : 'split'); }
  };

  const linkResults = linkQuery === null ? [] : targets.filter((target) => target.id !== node.id && `${target.text} ${targetPath(target.id)}`.toLocaleLowerCase().includes(linkQuery.trim().toLocaleLowerCase())).slice(0, 20);

  return <div ref={documentRoot} className={`${styles.document} ${expanded ? styles.expanded : ''}`} aria-label="节点文档">
    <header className={styles.header}>
      <button type="button" className={styles.backButton} onClick={onShowProperties} aria-label="返回节点属性"><ArrowLeft size={17} aria-hidden="true" />返回</button>
      <div className={styles.headerActions}><small className={styles.saveStatus}>{dirty ? '正在编辑' : saveStatus === 'error' ? '保存失败' : saveStatus === 'saving' ? '保存中' : '已保存'}</small><button type="button" className={styles.focusButton} onClick={() => onExpandedChange(!expanded)}>{expanded ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}{expanded ? '退出专注' : '专注写作'}</button></div>
    </header>
    <div className={styles.toolbar} role="toolbar" aria-label="文档格式" onMouseDown={(event) => { if (mode === 'visual') event.preventDefault(); }}>
      <div className={styles.modes} aria-label="文档显示模式">
        <button type="button" aria-pressed={mode === 'visual' || mode === 'read'} onClick={() => {
          if (!canOpenVisual(draftRef.current, targets)) { setError(visualLimitMessage); return; }
          flush(); setError(''); setMode('visual'); setSelectionBubble(null);
        }}>可视化</button>
        <button type="button" aria-pressed={mode === 'write' || mode === 'split'} onClick={() => { commitBufferedDraft(); setMode('write'); setSelectionBubble(null); }}>Markdown</button>
      </div>
      <span className={styles.toolbarDivider} aria-hidden="true" />
      <button type="button" disabled={mode === 'read'} aria-label="一级标题" title="一级标题" onClick={() => format('h1')}><Heading1 size={18} aria-hidden="true" /></button>
      <button type="button" disabled={mode === 'read'} aria-label="粗体" title="粗体 Ctrl+B" onClick={() => format('bold')}><Bold size={17} aria-hidden="true" /></button>
      <button type="button" disabled={mode === 'read'} aria-label="列表" title="列表" onClick={() => format('list')}><List size={18} aria-hidden="true" /></button>
      <button type="button" disabled={mode === 'read'} aria-label="链接" title="链接" onClick={() => format('link')}><Link2 size={17} aria-hidden="true" /></button>
      <span className={styles.toolbarSpacer} />
      <button type="button" aria-label="预览" title="预览" aria-pressed={mode === 'read' || mode === 'split'} onClick={togglePreview}><Eye size={18} aria-hidden="true" /></button>
      <details ref={moreMenu} className={styles.moreMenu}><summary aria-label="更多文档操作"><MoreHorizontal size={19} aria-hidden="true" /></summary><div>
        <button type="button" disabled={mode === 'read'} onClick={() => { format('h1'); moreMenu.current!.open = false; }}>一级标题</button>
        <button type="button" disabled={mode === 'read'} onClick={() => { format('h2'); moreMenu.current!.open = false; }}>二级标题</button>
        <button type="button" disabled={mode === 'read'} onClick={() => { format('italic'); moreMenu.current!.open = false; }}>斜体</button>
        <button type="button" disabled={mode === 'read'} onClick={() => { format('task'); moreMenu.current!.open = false; }}>待办</button>
        <button type="button" disabled={mode === 'read'} onClick={() => { format('link'); moreMenu.current!.open = false; }}>链接</button>
        <button type="button" disabled={mode === 'read'} onClick={() => { format('wiki'); moreMenu.current!.open = false; }}>节点链接</button>
        <button type="button" disabled={mode === 'read'} onClick={() => { createChildFromSelection(); moreMenu.current!.open = false; }}>选中文字创建子节点</button>
        <button type="button" onClick={() => { togglePreview(); moreMenu.current!.open = false; }}>{mode === 'read' || mode === 'split' ? '关闭预览' : '预览'}</button>
        <button type="button" onClick={() => { setShowNavigator((current) => !current); moreMenu.current!.open = false; }}>查找与大纲</button>
        <button type="button" onClick={() => { fileInput.current?.click(); moreMenu.current!.open = false; }}>导入 .md</button>
        <button type="button" onClick={() => { exportMarkdown(); moreMenu.current!.open = false; }}>导出 .md</button>
      </div></details>
    </div>
    <input ref={fileInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" hidden onChange={importMarkdown} aria-label="导入节点文档" />
    {error && <p className={styles.error} role="alert">{error}{!conflict && <button type="button" onClick={() => setError('')}>关闭</button>}</p>}
    {conflict && <section className={styles.conflict} aria-label="文档冲突恢复">
      <div className={styles.conflictVersions}><label>我的草稿<textarea readOnly value={draftRef.current} /></label><label>最新版本<textarea readOnly value={node.note} /></label></div>
      <div className={styles.conflictActions}><button type="button" disabled={resolving} onClick={() => void resolveConflict('latest')}>采用最新版本</button><button type="button" disabled={resolving} onClick={() => void resolveConflict('mine')}>保留我的草稿</button></div>
    </section>}
    {linkQuery !== null && <div className={styles.linkPicker} role="dialog" aria-label="选择链接节点">
      <input autoFocus type="search" aria-label="搜索链接节点" placeholder="搜索节点名称或路径" value={linkQuery} onChange={(event) => { setLinkQuery(event.target.value); setLinkIndex(0); }} onKeyDown={(event) => {
        if (event.key === 'Escape') setLinkQuery(null);
        else if (event.key === 'ArrowDown') { event.preventDefault(); setLinkIndex((index) => Math.min(index + 1, linkResults.length - 1)); }
        else if (event.key === 'ArrowUp') { event.preventDefault(); setLinkIndex((index) => Math.max(index - 1, 0)); }
        else if (event.key === 'Enter' && linkResults[linkIndex]) { event.preventDefault(); insertNodeLink(linkResults[linkIndex]); }
      }} />
      <div className={styles.linkResults}>{linkResults.length ? linkResults.map((target, index) => <button type="button" key={target.id} aria-selected={index === linkIndex} onMouseEnter={() => setLinkIndex(index)} onClick={() => insertNodeLink(target)}><strong>{target.text || '未命名节点'}</strong><small>{targetPath(target.id)}</small></button>) : <span>没有匹配的节点</span>}</div>
      <button type="button" onClick={() => setLinkQuery(null)}>取消</button>
    </div>}
    {showNavigator && <div className={styles.navigator}><div className={styles.search}>
      <input type="search" value={query} onChange={(event) => { setQuery(event.target.value); setMatchIndex(0); }} placeholder="在文档中查找" aria-label="在文档中查找" />
      <span>{matches.length ? `${Math.min(matchIndex + 1, matches.length)}/${matches.length}` : '0/0'}</span>
      <button type="button" onClick={() => jumpMatch(-1)} disabled={!matches.length} aria-label="上一个匹配">↑</button>
      <button type="button" onClick={() => jumpMatch(1)} disabled={!matches.length} aria-label="下一个匹配">↓</button>
    </div><div className={styles.search}><input type="text" value={replaceValue} onChange={(event) => setReplaceValue(event.target.value)} placeholder="替换为" aria-label="替换为" /><button type="button" disabled={!query} onClick={() => replaceMatches(false)}>替换</button><button type="button" disabled={!query} onClick={() => replaceMatches(true)}>全部替换</button></div><div className={styles.navigatorMeta}>{draft.length.toLocaleString()} 字符</div>
    {headings.length > 0 && <details className={styles.outline}><summary>文档大纲 · {headings.length}</summary><div>{headings.map((heading, index) => <button key={`${heading.position}-${index}`} type="button" style={{ paddingLeft: `${heading.level * 10}px` }} onClick={() => focusHeading(index, heading.position)}>{heading.title}</button>)}</div></details>}</div>}
    {backlinks.length > 0 && showNavigator && <div className={styles.backlinks}><strong>反向链接</strong>{backlinks.map((target) => <button type="button" key={target.id} onClick={() => { flush(); onNavigate(target.id); }}>{targetPath(target.id)}</button>)}</div>}
    {selectionBubble && <div className={styles.selectionBubble} style={selectionBubble} role="toolbar" aria-label="选中文本格式" onMouseDown={(event) => event.preventDefault()}><button type="button" onClick={() => format('bold')}>粗体</button><button type="button" onClick={() => format('italic')}>斜体</button><button type="button" onClick={() => format('link')}>链接</button><button type="button" onClick={createChildFromSelection}>创建子节点</button></div>}
    <div className={styles.content} data-testid="node-document-scroll">
      <div className={styles.pageTitle}><h1 title={node.text}>{node.text || '未命名节点'}</h1></div>
      <div className={`${styles.body} ${mode === 'split' ? styles.split : ''}`}>
      {(mode === 'write' || mode === 'split') && <textarea ref={textarea} className={styles.editor} aria-label="节点文档正文" defaultValue={draftRef.current} maxLength={MIND_MAP_NOTE_MAX_LENGTH} onChange={(event) => onTextChange(event.target.value)} onBlur={flush} onKeyDown={onEditorKeyDown} placeholder="开始写作。支持 Markdown，也可以像普通文档一样连续输入……" spellCheck={draft.length < 20_000} />}
      {mode === 'visual' && <div ref={visualEditor} className={`${styles.preview} ${styles.visualEditor}`} aria-label="可视化文档编辑器" role="textbox" aria-multiline="true" contentEditable suppressContentEditableWarning spellCheck onInput={syncVisual} onBlur={() => { syncVisual(); flush(); setSelectionBubble(null); }} onKeyDown={onVisualKeyDown} onKeyUp={updateSelectionBubble} onMouseUp={updateSelectionBubble} onPaste={onVisualPaste} />}
      {(mode === 'split' || mode === 'read') && <div className={styles.preview} aria-label="文档预览" onClick={(event) => {
        const anchor = (event.target as HTMLElement).closest('a');
        if (!anchor) return;
        const href = anchor.getAttribute('href');
        if (!href?.startsWith('#mind-map-node:')) return;
        event.preventDefault();
        const id = decodeURIComponent(href.slice('#mind-map-node:'.length));
        flush();
        onNavigate(id);
      }} dangerouslySetInnerHTML={{ __html: rendered || '<p>文档预览</p>' }} />}
      </div>
    </div>
  </div>;
}
