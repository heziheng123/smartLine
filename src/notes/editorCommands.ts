import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export function insertMarkup(view: EditorView, before: string, after: string, sample: string): boolean {
  if (view.compositionStarted) return false;
  view.dispatch(view.state.changeByRange(range => {
    const text = view.state.sliceDoc(range.from, range.to) || sample;
    const start = range.from + before.length;
    return {
      changes: { from: range.from, to: range.to, insert: before + text + after },
      range: EditorSelection.range(start, start + text.length),
    };
  }), { scrollIntoView: true, userEvent: 'input' });
  return true;
}

export function insertTask(view: EditorView): boolean {
  if (view.compositionStarted) return false;
  const { doc, selection } = view.state;
  const range = selection.main;
  const line = doc.lineAt(range.from);
  const prefix = /^([ \t]*(?:>[ \t]*)*)(?:([-+*]|\d+[.)])[ \t]+)?/.exec(line.text);
  if (!prefix) return false;
  const contentStart = line.from + prefix[0].length;
  const task = /^\[[ xX]\](?:[ \t]+|$)/.exec(line.text.slice(prefix[0].length));
  if (prefix[2] && task) {
    const end = contentStart + task[0].length;
    if (/\s$/.test(task[0])) view.dispatch({ selection: { anchor: Math.max(end, range.from) } });
    else view.dispatch({ changes: { from: end, insert: ' ' }, selection: { anchor: end + 1 }, userEvent: 'input' });
    return true;
  }
  const insert = `${prefix[1]}${prefix[2] ?? '-'} [ ] `;
  const offset = insert.length - prefix[0].length;
  view.dispatch({
    changes: { from: line.from, to: contentStart, insert },
    selection: { anchor: Math.max(contentStart, range.anchor) + offset, head: Math.max(contentStart, range.head) + offset },
    scrollIntoView: true,
    userEvent: 'input',
  });
  return true;
}
