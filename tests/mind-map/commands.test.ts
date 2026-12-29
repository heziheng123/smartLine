import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHistoryEntry,
  createHistoryEntry,
  emptyMindMapHistory,
  pushHistory,
} from '../../src/mindMap/commands.ts';
import {
  createEmptyMindMapDocument,
  createMindMapEdge,
  createTextMindMapNode,
} from '../../src/mindMap/model.ts';

test('a node and its edge can be deleted and restored as one history entry', () => {
  const before = createEmptyMindMapDocument('测试', { id: 'doc', now: 1 });
  const first = createTextMindMapNode({ x: 0, y: 0 }, { id: 'a', now: 1 });
  const second = createTextMindMapNode({ x: 100, y: 0 }, { id: 'b', now: 1 });
  const edge = createMindMapEdge('a', 'b', { id: 'e', now: 1 });
  before.nodes = { a: first, b: second };
  before.edges = { e: edge };
  before.zOrder = ['a', 'b'];

  const after = {
    ...before,
    nodes: { b: second },
    edges: {},
    zOrder: ['b'],
  };
  const entry = createHistoryEntry('删除节点', before, after);
  assert.ok(entry);
  const restored = applyHistoryEntry(after, entry, 'undo');
  assert.deepEqual(restored.nodes, before.nodes);
  assert.deepEqual(restored.edges, before.edges);
  assert.deepEqual(restored.zOrder, before.zOrder);
  const deletedAgain = applyHistoryEntry(restored, entry, 'redo');
  assert.deepEqual(deletedAgain.nodes, after.nodes);
  assert.deepEqual(deletedAgain.edges, after.edges);
});

test('new commands clear redo and history keeps only the configured limit', () => {
  const document = createEmptyMindMapDocument('测试', { id: 'doc', now: 1 });
  const redoEntry = createHistoryEntry('旧重做', document, {
    ...document, nodes: { old: createTextMindMapNode({ x: 0, y: 0 }, { id: 'old', now: 1 }) }, zOrder: ['old'],
  });
  assert.ok(redoEntry);
  let history: ReturnType<typeof emptyMindMapHistory> = { ...emptyMindMapHistory(), redo: [redoEntry] };
  for (let index = 0; index < 4; index += 1) {
    const next = {
      ...document,
      nodes: {
        ...document.nodes,
        [String(index)]: createTextMindMapNode({ x: index, y: 0 }, { id: String(index), now: 1 }),
      },
    };
    const entry = createHistoryEntry(String(index), document, next);
    assert.ok(entry);
    history = pushHistory(history, entry, 3);
  }
  assert.equal(history.undo.length, 3);
  assert.deepEqual(history.undo.map((entry) => entry.label), ['1', '2', '3']);
  assert.deepEqual(history.redo, []);
});

test('continuous document saves use one undo entry and preserve the first draft', () => {
  const before = createEmptyMindMapDocument('长文档', { id: 'doc', now: 1 });
  const node = createTextMindMapNode({ x: 0, y: 0 }, { id: 'n', now: 1 });
  before.nodes = { n: node };
  const middle = { ...before, nodes: { n: { ...node, note: 'a'.repeat(100_000) } } };
  const after = { ...middle, nodes: { n: { ...middle.nodes.n, note: 'b'.repeat(100_000) } } };
  const first = createHistoryEntry('编辑节点文档', before, middle);
  const second = createHistoryEntry('编辑节点文档', middle, after);
  assert.ok(first && second);
  const history = pushHistory(pushHistory(emptyMindMapHistory(), first), second);
  assert.equal(history.undo.length, 1);
  assert.equal(applyHistoryEntry(after, history.undo[0], 'undo').nodes.n.note, '');
  assert.equal(applyHistoryEntry(before, history.undo[0], 'redo').nodes.n.note, after.nodes.n.note);
});

test('brain-map mode and its centre topic are undoable document state', () => {
  const before = createEmptyMindMapDocument('脑图', { id: 'mind-map-history', now: 1 });
  before.nodes.root = createTextMindMapNode({ x: 0, y: 0 }, { id: 'root', now: 1 });
  before.zOrder = ['root'];
  const after = {
    ...before,
    settings: { ...before.settings, mode: 'mind-map' as const },
    mindMapRootId: 'root',
  };
  const entry = createHistoryEntry('启用脑图模式', before, after);
  assert.ok(entry);
  assert.equal(applyHistoryEntry(after, entry, 'undo').settings.mode, 'canvas');
  assert.equal(applyHistoryEntry(after, entry, 'undo').mindMapRootId, null);
  assert.equal(applyHistoryEntry(before, entry, 'redo').mindMapRootId, 'root');
});

test('brain-map theme templates are undoable settings', () => {
  const before = createEmptyMindMapDocument('主题', { id: 'theme-history', now: 1 });
  const after = { ...before, settings: { ...before.settings, mapTheme: 'warm' as const } };
  const entry = createHistoryEntry('切换脑图主题', before, after);
  assert.ok(entry);
  assert.equal(applyHistoryEntry(after, entry, 'undo').settings.mapTheme, 'classic');
  assert.equal(applyHistoryEntry(before, entry, 'redo').settings.mapTheme, 'warm');
});
