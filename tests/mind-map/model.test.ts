import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MIND_MAP_SCHEMA_VERSION,
  MIND_MAP_NOTE_MAX_LENGTH,
  MindMapVersionError,
  createEmptyMindMapDocument,
  createMindMapEdge,
  duplicateMindMapDocument,
  normalizeMindMapDocument,
  type MindMapNode,
} from '../../src/mindMap/model.ts';
import { restoreMindMapSnapshot, trimMindMapSnapshots } from '../../src/mindMap/snapshots.ts';

const node = (id: string, x = 0): MindMapNode => ({
  id,
  type: 'text',
  x,
  y: 0,
  width: 180,
  height: 56,
  rotation: 0,
  text: id,
  link: null,
  imageSrc: null,
  imageAssetId: null,
  sizeMode: 'auto',
  parentSectionId: null,
  groupId: null,
  locked: false,
  participatesInLayout: true,
  collapsed: false,
  note: '',
  taskStatus: 'none',
  priority: 'none',
  dueDate: null,
  style: {
    fill: '#ffffff',
    fillOpacity: 1,
    borderColor: '#c7c7cc',
    borderWidth: 1,
    borderStyle: 'solid',
    borderRadius: 12,
    shadow: true,
    fontSize: 15,
    fontWeight: 500,
    textColor: '#1d1d1f',
    textAlign: 'center',
    lineHeight: 1.45,
  },
  createdAt: 1,
  updatedAt: 1,
});

test('an empty document has a stable independent schema', () => {
  const document = createEmptyMindMapDocument('测试', { id: 'doc-1', now: 10 });
  assert.equal(document.kind, 'smart-line-mind-map');
  assert.equal(document.id, 'doc-1');
  assert.deepEqual(document.nodes, {});
  assert.deepEqual(document.edges, {});
  assert.deepEqual(document.viewport, { x: 0, y: 0, scale: 1 });
});

test('normalization drops dangling edges and repairs z-order and numeric ranges', () => {
  const document = createEmptyMindMapDocument('测试', { id: 'doc-1', now: 10 });
  document.nodes.a = { ...node('a'), width: -5, x: Number.POSITIVE_INFINITY };
  document.nodes.b = node('b', 20);
  document.edges.good = {
    ...createMindMapEdge('a', 'b', { id: 'good', now: 1 }), id: 'good',
    sourceId: 'a',
    targetId: 'b',
    type: 'straight',
    direction: 'forward',
    label: '',
    style: { color: '#8e8e93', width: 2, dash: 'solid' },
    createdAt: 1,
    updatedAt: 1,
  };
  document.edges.bad = { ...document.edges.good, id: 'bad', target: { type: 'node', id: 'missing' }, targetId: 'missing' };
  document.zOrder = ['b', 'b', 'missing'];

  const normalized = normalizeMindMapDocument(document);
  assert.ok(normalized);
  assert.equal(normalized.nodes.a?.width, 80);
  assert.equal(normalized.nodes.a?.x, 0);
  assert.deepEqual(Object.keys(normalized.edges), ['good']);
  assert.deepEqual(normalized.zOrder, ['b', 'a']);
});

test('duplicating a document remaps every internal id without retaining references', () => {
  const source = createEmptyMindMapDocument('原图', { id: 'doc-1', now: 10 });
  source.nodes.a = node('a');
  source.nodes.b = node('b');
  source.edges.e = {
    ...createMindMapEdge('a', 'b', { id: 'e', now: 1 }), id: 'e',
    sourceId: 'a',
    targetId: 'b',
    type: 'curve',
    direction: 'both',
    label: '关系',
    style: { color: '#8e8e93', width: 2, dash: 'solid' },
    createdAt: 1,
    updatedAt: 1,
  };
  source.zOrder = ['a', 'b'];

  const copy = duplicateMindMapDocument(source, { id: 'doc-2', now: 20 });
  assert.equal(copy.id, 'doc-2');
  assert.equal(copy.title, '原图 副本');
  assert.equal(Object.keys(copy.nodes).length, 2);
  const copiedEdge = Object.values(copy.edges)[0];
  assert.ok(copiedEdge);
  assert.notEqual(copiedEdge.id, 'e');
  assert.notEqual(copiedEdge.sourceId, 'a');
  assert.notEqual(copiedEdge.targetId, 'b');
  assert.ok(copy.nodes[copiedEdge.sourceId]);
  assert.ok(copy.nodes[copiedEdge.targetId]);
});

test('future document schemas fail closed instead of being normalized or overwritten', () => {
  const document = createEmptyMindMapDocument('未来版本', { id: 'future', now: 1 });
  assert.throws(
    () => normalizeMindMapDocument({ ...document, schemaVersion: MIND_MAP_SCHEMA_VERSION + 1 }),
    MindMapVersionError,
  );
});

test('task metadata is normalized and snapshots retain restorable documents', () => {
  const document = createEmptyMindMapDocument('任务', { id: 'task-doc', now: 1 });
  document.nodes.task = {
    ...node('task'),
    note: '准备材料',
    taskStatus: 'doing',
    priority: 'high',
    dueDate: '2026-09-30',
  };
  const normalized = normalizeMindMapDocument(document);
  assert.equal(normalized?.nodes.task.taskStatus, 'doing');
  assert.equal(normalized?.nodes.task.priority, 'high');
  assert.equal(normalized?.nodes.task.dueDate, '2026-09-30');
  const snapshots = trimMindMapSnapshots(Array.from({ length: 13 }, (_, index) => ({
    id: String(index), savedAt: index, label: '快照', document,
  })));
  assert.equal(snapshots.length, 12);
  assert.equal(restoreMindMapSnapshot(snapshots[0])?.id, document.id);
});

test('long node documents survive normalization without silent truncation', () => {
  const document = createEmptyMindMapDocument('长文', { id: 'long-note', now: 1 });
  document.nodes.chapter = { ...node('chapter'), note: '文'.repeat(50_000) };
  assert.equal(normalizeMindMapDocument(document)?.nodes.chapter.note.length, 50_000);
  document.nodes.chapter.note = '文'.repeat(MIND_MAP_NOTE_MAX_LENGTH + 1);
  assert.equal(normalizeMindMapDocument(document)?.nodes.chapter.note.length, MIND_MAP_NOTE_MAX_LENGTH);
});

test('semantic presentation, icon and tags survive normalization with bounded values', () => {
  const document = createEmptyMindMapDocument('语义节点', { id: 'semantic-doc', now: 1 });
  document.nodes.topic = {
    ...node('topic'),
    semantic: 'summary',
    icon: '💡',
    tags: [' 重要 ', '重要', '待确认', 'x'.repeat(40)],
    marker: 'flag',
    progress: 120,
    colorMode: 'inherit',
    summarySourceIds: ['source', 'missing', 'topic'],
  };
  document.nodes.source = node('source');
  document.sections.boundary = { id: 'boundary', title: '边界', x: 0, y: 0, width: 300, height: 200, sizeMode: 'auto', collapsed: false, shape: 'cloud', createdAt: 1, updatedAt: 1 };
  document.settings.mapTheme = 'warm';

  const normalized = normalizeMindMapDocument(document);
  assert.equal(normalized?.nodes.topic.semantic, 'summary');
  assert.equal(normalized?.nodes.topic.icon, '💡');
  assert.deepEqual(normalized?.nodes.topic.tags, ['重要', '待确认', 'x'.repeat(24)]);
  assert.equal(normalized?.nodes.topic.marker, 'flag');
  assert.equal(normalized?.nodes.topic.progress, 100);
  assert.equal(normalized?.nodes.topic.colorMode, 'inherit');
  assert.deepEqual(normalized?.nodes.topic.summarySourceIds, ['source']);
  assert.equal(normalized?.sections.boundary.shape, 'cloud');
  assert.equal(normalized?.settings.mapTheme, 'warm');

  const invalid = normalizeMindMapDocument({
    ...document,
    nodes: { topic: { ...document.nodes.topic, semantic: 'unsupported' } },
  });
  assert.equal(invalid?.nodes.topic.semantic, 'auto');
});

test('duplicating structural summaries remaps their source nodes', () => {
  const document = createEmptyMindMapDocument('摘要', { id: 'summary-doc', now: 1 });
  document.nodes.source = node('source');
  document.nodes.summary = { ...node('summary'), semantic: 'summary', summarySourceIds: ['source'] };
  document.zOrder = ['source', 'summary'];
  const duplicate = duplicateMindMapDocument(document, { id: 'summary-copy', now: 2 });
  const summary = Object.values(duplicate.nodes).find((item) => item.semantic === 'summary');
  assert.ok(summary?.summarySourceIds?.[0]);
  assert.ok(duplicate.nodes[summary.summarySourceIds[0]]);
  assert.notEqual(summary.summarySourceIds[0], 'source');
});
