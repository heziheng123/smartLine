import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';

const rowText = (cells: string[]) => `| ${cells.join(' | ')} |`;

function splitRow(text: string) {
  return text.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim());
}

function activeTable(view: EditorView) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const tree = ensureSyntaxTree(state, line.to, 30) ?? syntaxTree(state);
  let node = tree.resolveInner(line.from, 1);
  while (node.name !== 'Table' && node.parent) node = node.parent;
  if (node.name !== 'Table') return undefined;
  const first = state.doc.lineAt(node.from);
  const last = state.doc.lineAt(node.to);
  const rows = Array.from({ length: last.number - first.number + 1 }, (_, index) => splitRow(state.doc.line(first.number + index).text));
  const column = Math.max(0, (line.text.slice(0, state.selection.main.head - line.from).match(/(?<!\\)\|/g)?.length ?? 1) - 1);
  return { first, last, rows, row: line.number - first.number, column };
}

export type TableAction = 'insert' | 'row' | 'column' | 'remove-row' | 'remove-column';

export function editTable(view: EditorView, action: TableAction): boolean {
  if (view.compositionStarted) return false;
  if (action === 'insert') {
    const { from, to } = view.state.selection.main;
    const text = '\n\n| 列 1 | 列 2 |\n| --- | --- |\n|  |  |\n\n';
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + 4 }, scrollIntoView: true, userEvent: 'input' });
    return true;
  }
  const table = activeTable(view);
  if (!table) return false;
  const { first, last, rows, row, column } = table;
  const width = rows[0].length;
  if (action === 'row') rows.splice(Math.max(2, row + 1), 0, Array<string>(width).fill(''));
  if (action === 'remove-row' && row >= 2) rows.splice(row, 1);
  if (action === 'column') rows.forEach((cells, index) => cells.splice(column + 1, 0, index === 1 ? '---' : ''));
  if (action === 'remove-column' && width > 1) rows.forEach(cells => cells.splice(column, 1));
  const next = rows.map(rowText);
  const nextRow = Math.min(next.length - 1, row);
  const position = first.from + next.slice(0, nextRow).reduce((sum, text) => sum + text.length + 1, 0) + 2;
  view.dispatch({ changes: { from: first.from, to: last.to, insert: next.join('\n') }, selection: { anchor: position }, scrollIntoView: true, userEvent: 'input' });
  return true;
}

export function moveTableCell(view: EditorView, reverse: boolean): boolean {
  if (view.compositionStarted) return false;
  const table = activeTable(view);
  if (!table) return false;
  const { first, last, rows, row, column } = table;
  const width = rows[0].length;
  let nextRow = row;
  let nextColumn = column + (reverse ? -1 : 1);
  if (nextColumn >= width) { nextColumn = 0; nextRow = row === 0 ? 2 : row + 1; }
  if (nextColumn < 0) { nextColumn = width - 1; nextRow = row <= 2 ? 0 : row - 1; }
  if (row === 0 && reverse && column === 0) return false;
  if (nextRow >= rows.length) {
    const text = rowText(Array<string>(width).fill(''));
    view.dispatch({ changes: { from: last.to, insert: '\n' + text }, selection: { anchor: last.to + 3 }, scrollIntoView: true, userEvent: 'input' });
    return true;
  }
  const line = view.state.doc.line(first.number + nextRow);
  const pipes = Array.from(line.text.matchAll(/(?<!\\)\|/g), match => match.index);
  const leading = line.text.trimStart().startsWith('|');
  const left = pipes[nextColumn - (leading ? 0 : 1)] ?? -1;
  const right = pipes[nextColumn + (leading ? 1 : 0)] ?? line.length;
  const offset = Math.min(right, left + 1 + (/^\s*/.exec(line.text.slice(left + 1, right))?.[0].length ?? 0));
  view.dispatch({ selection: { anchor: line.from + offset }, scrollIntoView: true });
  return true;
}
