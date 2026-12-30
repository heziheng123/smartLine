import { expect, test, type Page } from '@playwright/test';

const businessSnapshot = async (page: Page) => page.evaluate(async () => {
  const {
    useDailyScheduleStore,
    useEbbStore,
    useGraphStore,
    useLifeMapStore,
    useTimelineStore,
  } = await import('/src/testing/workspaceStoreAccess.ts');
  const timeline = useTimelineStore.getState();
  const daily = useDailyScheduleStore.getState();
  const ebb = useEbbStore.getState();
  const graph = useGraphStore.getState();
  const lifeMap = useLifeMapStore.getState();
  return JSON.stringify({
    timeline: {
      tasks: timeline.tasks,
      groups: timeline.groups,
      notes: timeline.notes,
      milestones: timeline.milestones,
      lifeStages: timeline.lifeStages,
    },
    daily: { schedules: daily.schedules },
    ebb: {
      reviewTasks: ebb.reviewTasks,
      inboxItems: ebb.inboxItems,
      outlineNodes: ebb.outlineNodes,
      ebbSettings: ebb.ebbSettings,
    },
    graph: { nodes: graph.nodes },
    lifeMap: Object.fromEntries(Object.entries(lifeMap).filter(([key]) => key.startsWith('lifeMap'))),
  });
});

const waitForBusinessHydration = async (page: Page) => {
  await expect.poll(() => page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    return [
      stores.useTimelineStore, stores.useDailyScheduleStore, stores.useEbbStore,
      stores.useGraphStore, stores.useLifeMapStore,
    ].every((store) => store.getState().isHydrated);
  }), { timeout: 20_000 }).toBe(true);
};

for (const viewport of [
  { name: '390px phone', width: 390, height: 844 },
  { name: '820px tablet', width: 820, height: 1180 },
  { name: '1440px desktop', width: 1440, height: 1000 },
]) {
  test(`${viewport.name} keeps business and legacy data intact while editing a whiteboard`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chromium');
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/');
    await waitForBusinessHydration(page);
    const before = await businessSnapshot(page);
    await page.getByTitle('白板', { exact: true }).click();
    await expect(page.getByTestId('whiteboard-canvas')).toBeVisible();
    await page.getByLabel('白板名称').fill(`隔离验收 ${viewport.width}`);
    await page.getByRole('button', { name: '新建白板', exact: true }).focus();
    await page.getByTitle('项目规划', { exact: true }).click();
    expect(await businessSnapshot(page)).toBe(before);
  });
}
