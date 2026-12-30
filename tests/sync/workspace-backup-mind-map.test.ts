import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_EBB_SETTINGS } from '../../src/ebb/constants.ts';
import { appendTextSegment, createDailyReview } from '../../src/review/model.ts';
import { normalizeReview } from '../../functions/_lib/reviews.ts';
import { createEmptyMindMapDocument, createTextMindMapNode } from '../../src/mindMap/model.ts';
import { parseMindMapBackupBundle } from '../../src/mindMap/repository.ts';
import { validateWorkspaceBackup, type WorkspaceBackup } from '../../src/services/workspaceBackup.ts';
import { createMergedBackup } from '../../src/services/workspaceSync.ts';
import { mergeBoardContent, type CloudBoard } from '../../src/whiteboard/model.ts';

function emptyBackup(): WorkspaceBackup {
  return {
    kind: 'smart-line-workspace',
    schemaVersion: 8,
    revision: 1,
    exportedAt: '2026-09-04T00:00:00.000Z',
    deviceId: 'device-a',
    timeline: { tasks: [], groups: [], notes: [], milestones: [], lifeStages: [] },
    lifeMap: {
      lifeMapAreas: [],
      lifeMapPlanGroups: [],
      lifeMapStages: [],
      lifeMapThemes: [],
      lifeMapGoals: [],
      lifeMapSystems: [],
      lifeMapSystemCheckIns: [],
      lifeMapEvents: [],
      lifeMapFocuses: [],
      lifeMapNotes: [],
      lifeMapReviews: [],
    },
    ebb: {
      reviewTasks: [],
      inboxItems: [],
      outlineNodes: [],
      ebbSettings: { ...DEFAULT_EBB_SETTINGS },
    },
    graph: { nodes: [] },
    daily: { schedules: {} },
    settings: {},
  };
}

test('workspace backups preserve whiteboard drawings and images, and reject invalid image data', () => {
  const board = { id: 'example-board', title: '白板', updatedAt: 3,
    elements: [{ id: 'shape', type: 'image', fileId: 'file' }], settings: { gridModeEnabled: true },
    files: { file: { id: 'file', mimeType: 'image/png', created: 3, dataURL: 'data:image/png;base64,YWJjZA==' } } };
  const included = validateWorkspaceBackup({ ...emptyBackup(), whiteboards: { version: 1, boards: [board] } });
  assert.deepEqual(included.backup?.whiteboards?.boards[0], board);
  assert.equal(included.summary?.whiteboardDocuments, 1);
  const invalid = { ...board, files: { file: { ...board.files.file, dataURL: 'https://example.test/img.png' } } };
  assert.ok(validateWorkspaceBackup({ ...emptyBackup(), whiteboards: { version: 1, boards: [invalid] } }).errors.length);
});

test('whiteboard merge keeps independent edits, honors deletions, and detects competing changes', () => {
  const base: CloudBoard = { id: 'example-board', title: '白板', updatedAt: 1, settings: {}, files: {},
    elements: [{ id: 'old', type: 'ellipse' }, { id: 'same', type: 'rectangle', x: 0 }] };
  const local = { ...base, elements: [{ ...base.elements[1], x: 3 }, { id: 'new', type: 'line' }] };
  const remote = { ...base, elements: [{ ...base.elements[0] }, { ...base.elements[1], x: 8 }, { id: 'remote', type: 'ellipse' }] };
  const merged = mergeBoardContent(base, local, remote);
  assert.equal(merged.conflict, true);
  assert.deepEqual(merged.board.elements.map((element) => element.id).sort(), ['new', 'remote', 'same']);
  assert.equal(merged.board.elements.find((element) => element.id === 'same')?.x, 8);
});

test('whiteboard merge resolves offline layer collisions before editors can normalize them independently', () => {
  const base: CloudBoard = { id: 'example-board', title: '白板', updatedAt: 1, settings: {}, files: {},
    elements: [{ id: 'base', type: 'ellipse', index: 'a0', version: 1, boundElements: null }] };
  const local = { ...base, elements: [...base.elements, { id: 'local', type: 'ellipse', index: 'a1', version: 1, boundElements: null }] };
  const remote = { ...base, elements: [...base.elements, { id: 'remote', type: 'rectangle', index: 'a1', version: 1, boundElements: null }] };
  const merged = mergeBoardContent(base, local, remote);
  assert.equal(merged.conflict, false);
  assert.deepEqual(merged.board.elements.map(({ index }) => index), ['a0', 'a1', 'a2']);
  assert.deepEqual(mergeBoardContent(base, remote, local).board.elements, merged.board.elements);

  const normalized = { ...merged.board, elements: merged.board.elements.map((element) => ({
    ...element, version: 2, versionNonce: 7, updated: 20, boundElements: [],
  })) };
  const edited = { ...merged.board, elements: merged.board.elements.map((element) =>
    element.id === 'base' ? { ...element, x: 15, version: 3 } : element) };
  const next = mergeBoardContent(merged.board, normalized, edited);
  assert.equal(next.conflict, false);
  assert.equal(next.board.elements.find(({ id }) => id === 'base')?.x, 15);
});

test('old workspace backups remain valid without a mind map field', () => {
  const result = validateWorkspaceBackup(emptyBackup());
  assert.equal(result.errors.length, 0);
  assert.equal(result.summary?.mindMapDocuments, 0);
  assert.equal(result.backup?.mindMap, undefined);
});

test('workspace backups validate portable review records and reject malformed bundles', () => {
  const review = appendTextSegment(createDailyReview('2026-09-27'), 'local original');
  const valid = validateWorkspaceBackup({ ...emptyBackup(), reviews: { version: 1, reviews: [review], textDrafts: { '2026-09-27': 'draft' } } });
  assert.equal(valid.errors.length, 0);
  assert.equal(valid.backup?.reviews?.reviews[0]?.id, review.id);
  for (const bundle of [
    { version: 1, reviews: [{}], textDrafts: {} },
    { version: 1, reviews: [review, review], textDrafts: {} },
    { version: 1, reviews: [review], textDrafts: { broken: 12 } },
  ]) assert.ok(validateWorkspaceBackup({ ...emptyBackup(), reviews: bundle }).errors.some((error) => error.includes('复盘')));
});

test('backup validation preserves oversized offline text without relaxing API quotas', () => {
  const review = appendTextSegment(createDailyReview('2026-09-27'), '长'.repeat(10_001));
  assert.equal(normalizeReview(review, review.reviewDate), null);
  const result = validateWorkspaceBackup({ ...emptyBackup(), reviews: { version: 1, reviews: [review], textDrafts: {} } });
  assert.equal(result.errors.length, 0);
  assert.equal(result.backup?.reviews?.reviews[0]?.inputSegments[0]?.type, 'text');
});

test('workspace backups can carry map documents', () => {
  const document = createEmptyMindMapDocument('主图', { id: 'map-doc-1' });
  const result = validateWorkspaceBackup({
    ...emptyBackup(),
    mindMap: {
      version: 1,
      index: {
        schemaVersion: document.schemaVersion,
        activeDocumentId: document.id,
        documents: [{
          id: document.id,
          title: document.title,
          createdAt: document.createdAt,
          updatedAt: document.updatedAt,
          nodeCount: 0,
          edgeCount: 0,
        }],
      },
      documents: [document],
    },
  });
  assert.equal(result.errors.length, 0);
  assert.equal(result.summary?.mindMapDocuments, 1);
  assert.equal(result.backup?.mindMap?.documents[0]?.id, 'map-doc-1');
});

test('invalid map payloads fail backup validation', () => {
  const result = validateWorkspaceBackup({ ...emptyBackup(), mindMap: { version: 1 } });
  assert.ok(result.errors.some((error) => error.includes('地图')));
});

test('map backups validate embedded image resources', () => {
  const document = createEmptyMindMapDocument('图片图', { id: 'map-with-image' });
  document.nodes.image = {
    ...createTextMindMapNode({ x: 0, y: 0 }, { id: 'image' }), id: 'image', type: 'image', text: '', x: 0, y: 0, width: 100, height: 100,
    link: null,
    imageSrc: null, imageAssetId: 'asset-1', createdAt: 1, updatedAt: 1,
  };
  const baseBundle = {
    version: 1 as const,
    index: { schemaVersion: document.schemaVersion, activeDocumentId: document.id, documents: [] },
    documents: [document],
  };
  assert.ok(parseMindMapBackupBundle({ ...baseBundle, assets: [] }).error);
  assert.equal(parseMindMapBackupBundle({
    ...baseBundle,
    assets: [{ id: 'asset-1', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' }],
  }).bundle?.assets?.length, 1);
});

test('parseMindMapBackupBundle ignores a missing payload', () => {
  assert.deepEqual(parseMindMapBackupBundle(undefined), {});
  assert.equal(parseMindMapBackupBundle({ version: 1, documents: [] }).bundle?.documents.length, 0);
});

test('first connection can keep cloud projects and local daily data by domain', () => {
  const local = emptyBackup();
  local.timeline.tasks = [{ id: 'local-project' }] as WorkspaceBackup['timeline']['tasks'];
  local.daily.schedules = { '2026-09-05': { date: '2026-09-05', items: [], blocks: [] } } as WorkspaceBackup['daily']['schedules'];
  const remote = emptyBackup();
  remote.timeline.tasks = [{ id: 'cloud-project' }] as WorkspaceBackup['timeline']['tasks'];
  remote.daily.schedules = { '2026-09-04': { date: '2026-09-04', items: [], blocks: [] } } as WorkspaceBackup['daily']['schedules'];

  const merged = createMergedBackup(local, remote, {
    tasks: 'cloud',
    schedules: 'local',
  });

  assert.equal(merged.timeline.tasks[0]?.id, 'cloud-project');
  assert.deepEqual(Object.keys(merged.daily.schedules), ['2026-09-05']);
});
