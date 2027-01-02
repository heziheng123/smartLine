import { expect, test, type Page } from '@playwright/test';

async function openHydratedWorkspace(page: Page) {
  await page.goto('/');
  await expect(page.locator('.tl-dock')).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    return [
      stores.useTimelineStore,
      stores.useEbbStore,
      stores.useDailyScheduleStore,
      stores.useGraphStore,
      stores.useLifeMapStore,
    ].every((store) => store.getState().isHydrated);
  })).toBe(true);
}

test('workspace audit report can be downloaded from backup settings', async ({ page }) => {
  await openHydratedWorkspace(page);
  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await dialog.getByText('开发者详情：房间号与诊断').click();

  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '导出盘点报告' }).click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toMatch(/^smart-line-audit-.+\.json$/);
  await expect(dialog).toContainText(/数据盘点报告已导出/);
});

test('audit-only blockers open their details even without a sync conflict', async ({ page }) => {
  await openHydratedWorkspace(page);
  const originalNodes = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const originalNodes = stores.useGraphStore.getState().nodes;
    stores.useGraphStore.setState({ nodes: Array.from({ length: 15 }, (_, index) => ({
      id: `audit-node-${index}`,
      name: `待校验的知识节点 ${index}`,
      parentId: `missing-parent-${index}`,
      createdAt: Date.now(),
    })) });
    const roomCode = 'audit-ui';
    localStorage.setItem('smart-line-sync-architecture-v1', JSON.stringify({
      architecture: 'unified', roomCode, unifiedRoomId: `workspace-owner-${roomCode}`,
    }));
    for (const store of [
      stores.useTimelineStore, stores.useEbbStore, stores.useDailyScheduleStore,
      stores.useGraphStore, stores.useLifeMapStore,
    ]) {
      (store as unknown as typeof stores.useTimelineStore).setState({
        syncEnabled: true, syncStatus: 'connected', syncRoomCode: roomCode,
      });
    }
    return originalNodes;
  });

  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog.getByText('15 项待处理')).toBeVisible();
  await dialog.getByRole('button', { name: '查看处理' }).click();
  const issues = dialog.getByRole('region', { name: '同步与数据校验详情' });
  await expect(issues).toBeFocused();
  await expect(issues.getByRole('list', { name: '数据校验明细' })).toContainText('待校验的知识节点 14');
  await expect(issues.getByText(/缺失关联编号 missing-parent-14/)).toBeVisible();
  await expect(dialog.getByRole('region', { name: '当前同步冲突' })).toHaveCount(0);

  await dialog.getByRole('button', { name: '详情', exact: true }).click();
  await expect(issues).toBeFocused();
  await page.evaluate(async (nodes) => {
    const { useGraphStore } = await import('/src/testing/workspaceStoreAccess.ts');
    useGraphStore.setState({ nodes });
  }, originalNodes);
  await issues.getByRole('button', { name: '重新校验' }).click();
  await expect(dialog.getByText('15 项待处理')).toHaveCount(0);
  await expect(issues.getByText(/缺失关联编号 missing-parent-14/)).toHaveCount(0);
});
