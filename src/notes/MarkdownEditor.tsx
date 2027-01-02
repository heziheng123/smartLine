import { useEffect, useRef } from 'react';
import { autocompletion } from '@codemirror/autocomplete';
import { defaultKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { foldGutter, foldKeymap, HighlightStyle, LanguageDescription, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { openSearchPanel, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Facet, StateEffect, StateField, type Range } from '@codemirror/state';
import { Decoration, EditorView, drawSelection, keymap, placeholder, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';
import { insertMarkup, insertTask } from './editorCommands';
import type { NoteInfo } from './noteStore';
import { wikiLinks } from './wikiLinks';
import { editTable, moveTableCell, type TableAction } from './tableCommands';
import { attachmentFromPath, readAttachment } from './attachments';

const languages = [
  LanguageDescription.of({ name: 'JavaScript', alias: ['js', 'jsx'], load: async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: true }) }),
  LanguageDescription.of({ name: 'TypeScript', alias: ['ts', 'tsx'], load: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true }) }),
  LanguageDescription.of({ name: 'Python', alias: ['py'], load: async () => (await import('@codemirror/lang-python')).python() }),
  LanguageDescription.of({ name: 'JSON', load: async () => (await import('@codemirror/lang-json')).json() }),
  LanguageDescription.of({ name: 'CSS', load: async () => (await import('@codemirror/lang-css')).css() }),
];

type Placement = { anchor: number; scroll: number };

const refreshPreview = StateEffect.define<null>();
const assetOwner = Facet.define<string | undefined, string | undefined>({ combine: values => values[0] });
const hidden = Decoration.replace({});
const heading = Array.from({ length: 6 }, (_, index) => Decoration.line({ class: `notes-cm-h${index + 1}` }));
const quote = Decoration.line({ class: 'notes-cm-quote' });
const completedTask = Decoration.mark({ class: 'notes-task-completed' });
const mark = HighlightStyle.define([
  { tag: tags.heading, class: 'notes-token-heading' },
  { tag: tags.emphasis, class: 'notes-token-italic' },
  { tag: tags.strong, class: 'notes-token-bold' },
  { tag: tags.strikethrough, class: 'notes-token-strike' },
  { tag: [tags.link, tags.url], class: 'notes-token-link' },
  { tag: tags.monospace, class: 'notes-token-code' },
  { tag: tags.processingInstruction, class: 'notes-token-mark' },
  { tag: [tags.keyword, tags.operatorKeyword, tags.bool], class: 'notes-token-keyword' },
  { tag: [tags.string, tags.number], class: 'notes-token-string' },
  { tag: tags.comment, class: 'notes-token-mark' },
]);

class TaskCheckbox extends WidgetType {
  constructor(readonly from: number, readonly checked: boolean) { super(); }
  eq(other: TaskCheckbox) { return other.from === this.from && other.checked === this.checked; }
  toDOM(view: EditorView) {
    // 用 span 包一层撑出 44×44 的点击热区（iOS 上 display:contents 不可点，故用真实盒子），
    // 视觉仍由内部 21px 的 input 呈现。
    const hit = document.createElement('span');
    hit.className = 'notes-task-widget-hit';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.className = 'notes-task-widget';
    input.setAttribute('aria-label', this.checked ? '标记为未完成' : '标记为已完成');
    input.addEventListener('change', () => {
      const current = view.state.sliceDoc(this.from, this.from + 3);
      if (view.compositionStarted || !/^\[[ xX]\]$/.test(current)) {
        input.checked = this.checked;
        return;
      }
      view.dispatch({ changes: { from: this.from + 1, to: this.from + 2, insert: input.checked ? 'x' : ' ' }, userEvent: 'input' });
    });
    hit.appendChild(input);
    return hit;
  }
}

class AttachmentImage extends WidgetType {
  private url?: string;
  private disposed = false;
  constructor(readonly path: string, readonly owner: string | undefined, readonly alt: string) { super(); }
  eq(other: AttachmentImage) { return other.path === this.path && other.owner === this.owner && other.alt === this.alt; }
  toDOM(view: EditorView) {
    const container = document.createElement('span');
    const image = document.createElement('img');
    container.className = 'notes-inline-attachment';
    container.textContent = this.alt + ' · 加载中';
    image.alt = this.alt;
    image.addEventListener('load', () => { if (!this.disposed) view.requestMeasure(); });
    void readAttachment(this.owner, this.path).then(blob => {
      if (this.disposed) return;
      this.url = URL.createObjectURL(blob);
      image.src = this.url;
      container.replaceChildren(image);
    }).catch(() => { if (!this.disposed) container.textContent = this.alt + ' · 阅读模式中可重试'; });
    return container;
  }
  destroy() {
    this.disposed = true;
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

function decorate(view: EditorView): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  const { doc, selection } = view.state;
  const reveal = selection.ranges.map(range => ({
    from: doc.lineAt(range.from).from,
    to: doc.lineAt(range.to).to,
  }));
  const isActive = (from: number, to: number) => reveal.some(range => from <= range.to && to >= range.from);
  const tree = syntaxTree(view.state);
  const seenLines = new Set<number>();
  for (const range of view.visibleRanges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter(node) {
        const name = node.name;
        const headingLevel = /^ATXHeading([1-6])$/.exec(name);
        if (headingLevel) {
          const from = doc.lineAt(node.from).from;
          decorations.push(heading[Number(headingLevel[1]) - 1].range(from));
        }
        if (name === 'QuoteMark' && !isActive(node.from, node.to)) {
          decorations.push(quote.range(doc.lineAt(node.from).from));
        }
        if (name === 'TaskMarker') {
          const task = node.node.parent;
          const bullet = task?.parent?.getChild('ListMark');
          const from = bullet && doc.lineAt(bullet.from).number === doc.lineAt(node.from).number ? bullet.from : node.from;
          const checked = /x/i.test(doc.sliceString(node.from, node.to));
          if (checked && task && task.to > node.to) {
            decorations.push(completedTask.range(node.to, task.to));
          }
          if (!selection.ranges.some(range => range.from <= node.to && range.to >= from)) {
            decorations.push(Decoration.replace({ widget: new TaskCheckbox(node.from, checked) }).range(from, node.to));
          }
          return;
        }
        if (isActive(node.from, node.to)) return;
        if (name === 'HeaderMark' || name === 'QuoteMark') {
          const line = doc.lineAt(node.to);
          const space = doc.sliceString(node.to, Math.min(node.to + 1, line.to)) === ' ' ? 1 : 0;
          decorations.push(hidden.range(node.from, node.to + space));
        } else if (name === 'EmphasisMark' || name === 'InlineCodeMark' || name === 'StrikethroughMark') {
          decorations.push(hidden.range(node.from, node.to));
        } else if (name === 'Image') {
          const url = node.node.getChild('URL');
          const path = url ? doc.sliceString(url.from, url.to) : '';
          if (attachmentFromPath(path)?.type) {
            const alt = /^!\[([^\]]*)\]/.exec(doc.sliceString(node.from, node.to))?.[1] ?? '图片';
            decorations.push(Decoration.replace({
              widget: new AttachmentImage(path, view.state.facet(assetOwner), alt),
            }).range(node.from, node.to));
            return false;
          }
        } else if (name === 'Link') {
          const text = doc.sliceString(node.from, node.to);
          const label = /^\[([^\]\n]+)\]\([^\n]+\)$/.exec(text)?.[1];
          if (label) {
            decorations.push(hidden.range(node.from, node.from + 1));
            decorations.push(hidden.range(node.from + label.length + 1, node.to));
            return false;
          }
        }
      },
    });
    const lastLine = doc.lineAt(range.to).number;
    for (let lineNumber = doc.lineAt(range.from).number; lineNumber <= lastLine; lineNumber++) {
      if (seenLines.has(lineNumber)) continue;
      seenLines.add(lineNumber);
      const line = doc.line(lineNumber);
      if (!line.text.includes('[[')) continue;
      for (const match of line.text.matchAll(wikiLinks)) {
        const from = line.from + match.index;
        const to = from + match[0].length;
        let node = tree.resolveInner(from, 1);
        while (node.parent && !/Code|Link/.test(node.name)) node = node.parent;
        if (/Code|Link/.test(node.name) || line.text[match.index - 1] === '\\') continue;
        const labelFrom = match[2] ? to - 2 - match[2].length : from + 2;
        if (!isActive(from, to)) {
          decorations.push(hidden.range(from, labelFrom), hidden.range(to - 2, to));
        }
        decorations.push(Decoration.mark({ class: 'notes-token-wiki', attributes: { 'data-wiki-target': match[1].trim(),
          title: 'Ctrl 或 ⌘ 点击打开笔记' } }).range(labelFrom, to - 2));
      }
    }
  }
  return Decoration.set(decorations, true);
}

const livePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = decorate(view); }
  update(update: ViewUpdate) {
    if (update.view.composing || update.view.compositionStarted) {
      this.decorations = this.decorations.map(update.changes);
    } else if (update.docChanged || update.selectionSet || update.viewportChanged
      || syntaxTree(update.startState) !== syntaxTree(update.state)
      || update.transactions.some(transaction => transaction.effects.some(effect => effect.is(refreshPreview)))) {
      this.decorations = decorate(update.view);
    }
  }
}, { decorations: plugin => plugin.decorations });

const inlineMath = /\$\$([^$\n]+?)\$\$|\$([^$\n]+?)\$/g;

class MathWidget extends WidgetType {
  constructor(readonly latex: string, readonly display: boolean) { super(); }
  eq(other: MathWidget) { return other.latex === this.latex && other.display === this.display; }
  toDOM() {
    const node = document.createElement(this.display ? 'div' : 'span');
    node.className = this.display ? 'notes-cm-math notes-cm-math--block' : 'notes-cm-math';
    try {
      node.innerHTML = katex.renderToString(this.latex, { displayMode: this.display, throwOnError: false, strict: 'ignore' });
    } catch {
      const mark = this.display ? '$$' : '$';
      node.textContent = mark + this.latex + mark;
    }
    return node;
  }
}

function insideCode(tree: ReturnType<typeof syntaxTree>, position: number) {
  for (let node: SyntaxNode | null = tree.resolveInner(position, 1); node; node = node.parent) {
    if (node.name === 'InlineCode' || node.name === 'FencedCode' || node.name === 'CodeBlock') return true;
  }
  return false;
}

// Renders $...$ and $$...$$ with KaTeX inside live preview. The source is revealed
// whenever the cursor touches the math line, matching the rest of live preview.
// Block replacements are only allowed from state fields, so both kinds live here.
function mathDecorations(state: EditorState): DecorationSet {
  const { doc } = state;
  if (!doc.toString().includes('$')) return Decoration.none;
  const tree = syntaxTree(state);
  const decorations: Range<Decoration>[] = [];
  const ranges = state.selection.ranges.map(range => ({ from: doc.lineAt(range.from).number, to: doc.lineAt(range.to).number }));
  const active = (fromLine: number, toLine: number) => ranges.some(range => range.from <= toLine && range.to >= fromLine);
  const add = (from: number, to: number, latex: string, display: boolean, block: boolean, fromLine: number, toLine: number) => {
    if (!latex || active(fromLine, toLine)) return;
    if (insideCode(tree, from) || insideCode(tree, Math.max(from, to - 1))) return;
    const widget = new MathWidget(latex, display);
    decorations.push(block
      ? Decoration.replace({ widget, block: true }).range(from, to)
      : Decoration.replace({ widget }).range(from, to));
  };

  let lineNumber = 1;
  while (lineNumber <= doc.lines) {
    const line = doc.line(lineNumber);
    if (!line.text.includes('$')) { lineNumber++; continue; }
    const trimmed = line.text.trim();
    if (trimmed.startsWith('$$')) {
      const openAt = line.from + line.text.search(/\S/);
      const afterOpen = trimmed.slice(2);
      const sameLineClose = afterOpen.indexOf('$$');
      if (sameLineClose > 0 && afterOpen.slice(sameLineClose + 2).trim() === '') {
        add(line.from, line.to, afterOpen.slice(0, sameLineClose).trim(), true, true, lineNumber, lineNumber);
        lineNumber++;
        continue;
      }
      if (sameLineClose < 0) {
        let closeLine = lineNumber + 1;
        let closeIndex = -1;
        for (; closeLine <= doc.lines && closeLine <= lineNumber + 400; closeLine++) {
          const candidate = doc.line(closeLine);
          const index = candidate.text.indexOf('$$');
          if (index < 0) continue;
          if (candidate.text.slice(index + 2).trim() === '') closeIndex = index;
          break;
        }
        if (closeIndex >= 0 && closeLine <= doc.lines) {
          const closing = doc.line(closeLine);
          add(line.from, closing.to, doc.sliceString(openAt + 2, closing.from + closeIndex).trim(), true, true, lineNumber, closeLine);
          lineNumber = closeLine + 1;
          continue;
        }
      }
    }
    if (!trimmed.startsWith('$$')) {
      inlineMath.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = inlineMath.exec(line.text))) {
        const raw = match[0];
        const double = raw.startsWith('$$');
        const inner = double ? match[1] ?? '' : match[2] ?? '';
        if (double) {
          add(line.from + match.index, line.from + match.index + raw.length, inner.trim(), true, false, lineNumber, lineNumber);
          continue;
        }
        if (match.index > 0 && line.text[match.index - 1] === '\\') continue;
        if (!inner.trim() || /^\s/.test(inner) || /\s$/.test(inner)) continue;
        const end = match.index + raw.length;
        if (end < line.text.length && /\d/.test(line.text[end])) continue;
        add(line.from + match.index, line.from + end, inner.trim(), false, false, lineNumber, lineNumber);
      }
    }
    lineNumber++;
  }
  return Decoration.set(decorations, true);
}

const mathField = StateField.define<DecorationSet>({
  create: state => mathDecorations(state),
  update(value, transaction) {
    if (transaction.docChanged || transaction.selection
      || syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
      || transaction.effects.some(effect => effect.is(refreshPreview))) {
      return mathDecorations(transaction.state);
    }
    return value.map(transaction.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

interface Props {
  value: Y.Text;
  live: boolean;
  notes: NoteInfo[];
  followLink: (title: string) => void;
  attachFiles: (files: File[]) => Promise<string[]>;
  placement?: Placement;
  savePlacement: (placement: Placement) => void;
  target?: { offset: number };
  owner?: string;
  math?: boolean;
  minimal?: boolean;
  editor: React.MutableRefObject<MarkdownEditorHandle | null>;
}

export interface MarkdownEditorHandle {
  format: (before: string, after: string, sample: string) => void;
  task: () => void;
  table: (action: TableAction) => boolean;
  code: (language: string) => void;
  attach: (files: File[]) => void;
  search: () => void;
  goTo: (position: number) => void;
}

export default function MarkdownEditor({ value, live, notes, editor, followLink, attachFiles, placement, savePlacement, target, owner, math = false, minimal = false }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const mode = useRef(new Compartment());
  const mathMode = useRef(new Compartment());
  const currentNotes = useRef(notes);
  currentNotes.current = notes;
  const openLink = useRef(followLink);
  openLink.current = followLink;
  const options = useRef({ attachFiles, placement, savePlacement, minimal });
  options.current = { attachFiles, placement, savePlacement, minimal };

  useEffect(() => {
    if (!host.current) return;
    const manager = new Y.UndoManager(value, { captureTimeout: 450 });
    let frame = 0;
    let alive = true;
    const attach = async (files: File[], position: number) => {
      const reference = Y.createRelativePositionFromTypeIndex(value, position);
      const markdown = await options.current.attachFiles(files);
      if (!alive || !markdown.length || !value.doc) return;
      const index = Y.createAbsolutePositionFromRelativePosition(reference, value.doc)?.index;
      if (index === undefined) return;
      const insert = '\n' + markdown.join('\n') + '\n';
      view.dispatch({ changes: { from: index, insert }, selection: { anchor: index + insert.length }, userEvent: 'input' });
    };
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value.toString(),
        selection: { anchor: Math.min(value.length, options.current.placement?.anchor ?? 0) },
        extensions: [
          markdown({ base: markdownLanguage, extensions: GFM, codeLanguages: languages }),
          syntaxHighlighting(mark),
          mode.current.of([]),
          mathMode.current.of([]),
          EditorView.lineWrapping,
          EditorState.allowMultipleSelections.of(true),
          drawSelection(),
          ...(options.current.minimal ? [] : [foldGutter()]),
          placeholder('开始写笔记…'),
          EditorView.contentAttributes.of({ 'aria-label': 'Markdown 正文', spellcheck: 'false' }),
          EditorView.domEventHandlers({
            paste(event) {
              const files = Array.from(event.clipboardData?.files ?? []);
              if (!files.length) return false;
              void attach(files, view.state.selection.main.head);
              return true;
            },
            drop(event) {
              const files = Array.from(event.dataTransfer?.files ?? []);
              if (!files.length) return false;
              void attach(files, view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head);
              return true;
            },
            mousedown(event) {
              if (!event.ctrlKey && !event.metaKey) return false;
              const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-wiki-target]') : null;
              if (!target?.dataset.wikiTarget) return false;
              event.preventDefault();
              openLink.current(target.dataset.wikiTarget);
              return true;
            },
            compositionend(_event, editorView) {
              cancelAnimationFrame(frame);
              frame = requestAnimationFrame(() => editorView.dispatch({ effects: refreshPreview.of(null) }));
            },
          }),
          autocompletion({
            override: [context => {
              const match = context.matchBefore(/\[\[[^\]\n]{0,160}/);
              if (!match) return null;
              const options = currentNotes.current.map(note => ({
                label: note.title,
                detail: note.folder,
                apply: (note.folder ? `${note.folder}/${note.title}` : note.title).replace(/\]/g, '') + ']]',
                type: 'text',
              }));
              return options.length ? { from: match.from + 2, options, validFor: /^[^\]\n]*$/ } : null;
            }],
          }),
          keymap.of([
            { key: 'Mod-b', run: editorView => insertMarkup(editorView, '**', '**', '加粗') },
            { key: 'Mod-i', run: editorView => insertMarkup(editorView, '*', '*', '斜体') },
            { key: 'Mod-k', run: editorView => insertMarkup(editorView, '[', '](https://)', '链接') },
            { key: 'Tab', run: editorView => moveTableCell(editorView, false), shift: editorView => moveTableCell(editorView, true) },
            ...foldKeymap, ...yUndoManagerKeymap, ...searchKeymap, ...defaultKeymap,
          ]),
          yCollab(value, null, { undoManager: manager }),
        ],
      }),
    });
    const scroll = options.current.placement?.scroll;
    if (scroll) view.scrollDOM.scrollTop = scroll;
    viewRef.current = view;
    editor.current = {
      format(before, after, sample) {
        if (insertMarkup(view, before, after, sample)) view.focus();
      },
      task() { if (insertTask(view)) view.focus(); },
      table(action) { const changed = editTable(view, action); if (changed) view.focus(); return changed; },
      code(language) {
        let node = syntaxTree(view.state).resolveInner(view.state.selection.main.head, -1);
        while (node.parent && node.name !== 'FencedCode') node = node.parent;
        if (node.name === 'FencedCode') {
          const first = view.state.doc.lineAt(node.from);
          const fence = /^[ \t]*(?:```+|~~~+)/.exec(first.text);
          if (fence) view.dispatch({ changes: { from: first.from + fence[0].length, to: first.to, insert: language }, userEvent: 'input' });
        } else insertMarkup(view, '\n\n```' + language + '\n', '\n```\n\n', '');
        view.focus();
      },
      attach(files) { void attach(files, view.state.selection.main.head); },
      search() { openSearchPanel(view); },
      goTo(position) {
        if (position > view.state.doc.length || view.compositionStarted) return;
        view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
        view.focus();
      },
    };
    return () => {
      alive = false;
      options.current.savePlacement({ anchor: view.state.selection.main.head, scroll: view.scrollDOM.scrollTop });
      cancelAnimationFrame(frame);
      viewRef.current = null;
      editor.current = null;
      view.destroy();
      manager.destroy();
    };
  }, [value, editor]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: [
      mode.current.reconfigure(live ? [livePreview, assetOwner.of(owner)] : []),
      mathMode.current.reconfigure(live && math ? [mathField] : []),
    ] });
  }, [value, live, math, owner]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !target) return;
    view.dispatch({ selection: { anchor: Math.min(target.offset, view.state.doc.length) }, scrollIntoView: true });
  }, [target, value]);

  return <div className="notes-editor-host" ref={host} />;
}
