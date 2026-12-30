import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect.poll(() => page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    return [stores.useTimelineStore, stores.useEbbStore, stores.useDailyScheduleStore,
      stores.useGraphStore, stores.useLifeMapStore].every((store) => store.getState().isHydrated);
  })).toBe(true);
  await page.getByTitle('日程').click();
  await expect(page.getByLabel('每日安排工作区')).toBeVisible();
});

for (const previous of [null, '{"density":"compact"}']) {
  test(`failed backup restore rolls back view preferences (${previous === null ? 'absent' : 'existing'})`, async ({ page }) => {
    const result = await page.evaluate(async (previous) => {
      const key = 'smart-timeline-view-preferences-v2';
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
      const { createWorkspaceBackupWithMindMap, restoreWorkspaceBackup } = await import('/src/services/workspaceBackup.ts');
      const { mindMapRepository } = await import('/src/mindMap/repository.ts');
      const backup = await createWorkspaceBackupWithMindMap();
      backup.settings.timelineViewPreferences = { density: 'detailed' };
      const replace = mindMapRepository.replaceFromBundle.bind(mindMapRepository);
      let fail = true;
      mindMapRepository.replaceFromBundle = async (bundle) => {
        if (fail) { fail = false; throw new Error('simulated map write failure'); }
        return replace(bundle);
      };
      let error = '';
      try { await restoreWorkspaceBackup(backup); }
      catch (reason) { error = reason instanceof Error ? reason.message : String(reason); }
      finally { mindMapRepository.replaceFromBundle = replace; }
      return { error, preferences: localStorage.getItem(key) };
    }, previous);
    expect(result).toEqual({ error: 'simulated map write failure', preferences: previous });
  });
}

test('restoring a legacy backup preserves local reviews and unsaved text drafts', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { createWorkspaceBackup, restoreWorkspaceBackup } = await import('/src/services/workspaceBackup.ts');
    const { createDailyReview, appendTextSegment } = await import('/src/review/model.ts');
    const repo = await import('/src/review/repository.ts');
    const review = appendTextSegment(createDailyReview('2026-09-27'), 'keep local record');
    await repo.saveDailyReview(review);
    await repo.saveReviewTextDrafts({ '2026-09-27': 'keep local draft' });
    await restoreWorkspaceBackup(createWorkspaceBackup());
    return { reviews: await repo.loadDailyReviews(), drafts: await repo.loadReviewTextDrafts(), id: review.id };
  });
  expect(result.reviews.map((review) => review.id)).toContain(result.id);
  expect(result.drafts).toEqual({ '2026-09-27': 'keep local draft' });
});

test('a later whiteboard failure restores the original review and its pending sync state', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { createWorkspaceBackupWithMindMap, restoreWorkspaceBackup } = await import('/src/services/workspaceBackup.ts');
    const { createDailyReview } = await import('/src/review/model.ts');
    const repo = await import('/src/review/repository.ts');
    const { enqueueReviewSync } = await import('/src/review/sync.ts');
    const date = '2026-09-27';
    const review = createDailyReview(date);
    await repo.saveDailyReview(review);
    await repo.saveReviewTextDrafts({ [date]: '保留草稿' });
    await enqueueReviewSync(review);
    const backup = await createWorkspaceBackupWithMindMap();
    backup.reviews = { version: 1, reviews: [], textDrafts: {} };
    const boardId = 'rollback-test-board';
    backup.whiteboards = { version: 1, boards: [{ id: boardId, title: '恢复失败测试', updatedAt: 1,
      settings: {}, management: {}, elements: [], files: {} }] };
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function(value, key) {
      if (this.name === 'boards' && key === boardId) throw new Error('simulated whiteboard write failure');
      return add.call(this, value, key);
    };
    let error = '';
    try { await restoreWorkspaceBackup(backup); }
    catch (reason) { error = (reason as Error).message; }
    finally { IDBObjectStore.prototype.add = add; }
    return {
      error, draft: (await repo.loadReviewTextDrafts())[date],
      dates: (await repo.loadDailyReviews()).map((item) => item.reviewDate),
      sync: (await repo.loadReviewSyncStates())[review.id]?.status,
    };
  });
  expect(result).toEqual({
    error: 'simulated whiteboard write failure', draft: '保留草稿',
    dates: ['2026-09-27'], sync: 'sync_pending',
  });
});

test('complete backups still round-trip historical maps without loading either editor', async ({ page }) => {
  const restored = await page.evaluate(async () => {
    const { createWorkspaceBackupWithMindMap, restoreWorkspaceBackup } = await import('/src/services/workspaceBackup.ts');
    const { createEmptyMindMapDocument, createTextMindMapNode, summarizeMindMapDocument } = await import('/src/mindMap/model.ts');
    const backup = await createWorkspaceBackupWithMindMap();
    const document = createEmptyMindMapDocument('历史导图', { id: 'retired-map-archive' });
    const node = createTextMindMapNode({ x: 10, y: 10 }, { id: 'archived-node', text: '保留导图正文' });
    document.nodes[node.id] = node;
    document.zOrder = [node.id];
    backup.mindMap = {
      version: 1,
      documents: [document],
      index: { schemaVersion: document.schemaVersion, activeDocumentId: document.id, documents: [summarizeMindMapDocument(document)] },
    };
    backup.lifeMap.lifeMapEvents = [{
      id: 'archived-life-event', name: '保留历史关键日期', date: '2026-09-27',
      revision: 1, createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z',
    }];
    await restoreWorkspaceBackup(backup);
    const exported = await createWorkspaceBackupWithMindMap();
    return {
      document: exported.mindMap?.documents[0]?.title,
      node: exported.mindMap?.documents[0]?.nodes[node.id]?.text,
      event: exported.lifeMap.lifeMapEvents[0]?.name,
    };
  });
  expect(restored).toEqual({ document: '历史导图', node: '保留导图正文', event: '保留历史关键日期' });
  await expect(page.getByTestId('mind-map-workspace')).toHaveCount(0);
  await expect(page.getByTitle('人生地图', { exact: true })).toHaveCount(0);
});
