import { expect, test, type Page } from '@playwright/test';

const openFullViewOnPhone = async (page: Page) => {
  if (await page.locator('.phone-workspace').count() === 0) return;
  await page.getByLabel('打开完整视图').click();
  await expect(page.locator('.phone-full-view-return')).toBeVisible();
};

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible({ timeout: 30_000 });
});

test('daily schedule opens the review archive in the full workspace', async ({ page }) => {
  await page.getByTitle('日程').click();
  await page.getByRole('button', { name: /写今日复盘|每日复盘/ }).click();
  await expect(page.locator('.ds-review-dialog')).toBeVisible();
  await page.getByRole('button', { name: '所有记录' }).click();
  await expect(page.getByRole('heading', { name: '过去的复盘' })).toBeVisible();
  await expect(page.getByRole('button', { name: '按类别汇总' })).toBeVisible();
});

test('timeline fills the workspace when opened from home', async ({ page }) => {
  await page.getByTitle('项目规划').click();
  await openFullViewOnPhone(page);
  const workspace = page.locator('.project-workspace-content');
  await expect(workspace).toBeVisible();
  const layout = await workspace.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const parent = element.parentElement?.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      display: style.display,
      flexGrow: style.flexGrow,
      width: rect.width,
      parentWidth: parent?.width ?? 0,
    };
  });
  expect(layout.display).toBe('flex');
  expect(layout.flexGrow).toBe('1');
  expect(layout.width).toBeGreaterThanOrEqual(layout.parentWidth - 2);
});

test('planning pages share the same title size and origin on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const titlePositions = [];
  for (const [tab, title] of [
    ['日程', '今日计划'],
    ['周矩阵', '周矩阵'],
    ['项目规划', '项目规划'],
  ]) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    const heading = page.getByRole('heading', { name: title, level: 1, exact: true });
    await expect(heading).toHaveCSS('font-size', '24px');
    await expect(heading).toHaveCSS('font-variant-numeric', 'tabular-nums');
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const { x, y } = (await heading.boundingBox())!;
    titlePositions.push({ x, y });
  }

  for (const position of titlePositions.slice(1)) {
    expect(position.x).toBeCloseTo(titlePositions[0].x, 0);
    expect(position.y).toBeCloseTo(titlePositions[0].y, 0);
  }
});

test('planning toolbars keep primary controls visible with the navigation rail expanded', async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 850 });
  await page.getByRole('button', { name: '展开导航', exact: true }).click();

  for (const { view, header, button } of [
    { view: '周矩阵', header: '周矩阵工作区', button: '今天' },
    { view: '项目规划', header: '项目规划工作区', button: '新建项目' },
    { view: '艾宾浩斯复习', header: '艾宾浩斯复习工作区', button: '快速添加复习内容' },
  ]) {
    await page.getByTitle(view, { exact: true }).click();
    const toolbar = page.getByRole('banner', { name: header });
    const primary = toolbar.getByRole('button', { name: button, exact: true });
    await expect(primary).toBeVisible({ timeout: 20_000 });
    const frame = (await toolbar.boundingBox())!;
    const control = (await primary.boundingBox())!;
    expect(control.x).toBeGreaterThanOrEqual(frame.x);
    expect(control.x + control.width).toBeLessThanOrEqual(frame.x + frame.width + 1);
    expect(await toolbar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2);
  }
});

test('project details use a landscape split and a portrait right-side drawer', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 1024 });
  await page.evaluate(async () => {
      const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    useTimelineStore.getState().addTask({
      id: 'tablet-drawer-task', name: '平板详情测试', start: '2026-08-01', end: '2026-08-31', blocks: [],
    });
    window.dispatchEvent(new CustomEvent('tl-navigate', { detail: { view: 'timeline', taskId: 'tablet-drawer-task' } }));
  });

  const drawer = page.locator('.tl-project-workspace-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('.pdv-container')).toBeVisible();
  const projectMain = page.locator('.project-workspace-content > .tl-app-main');
  await expect(projectMain).toBeVisible();
  await page.waitForTimeout(400);
  const landscape = await drawer.evaluate((detail) => {
    const main = detail.parentElement?.querySelector<HTMLElement>(':scope > .tl-app-main')?.getBoundingClientRect();
    if (!main) throw new Error('项目主视图尚未挂载。');
    const detailRect = detail.getBoundingClientRect();
    return {
      position: getComputedStyle(detail).position,
      mainRight: main.right,
      drawerLeft: detailRect.left,
      drawerRight: detailRect.right,
      drawerWidth: detailRect.width,
    };
  });
  expect(landscape.position).not.toBe('fixed');
  expect(Math.abs(landscape.mainRight - landscape.drawerLeft)).toBeLessThanOrEqual(2);
  expect(landscape.drawerWidth).toBeGreaterThanOrEqual(420);
  expect(landscape.drawerWidth).toBeLessThanOrEqual(600);
  expect(landscape.drawerRight).toBeLessThanOrEqual(1367);

  await page.setViewportSize({ width: 820, height: 1180 });
  await expect(drawer.locator('.pdv-container')).toBeVisible();
  const portrait = await drawer.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const contentRect = element.querySelector<HTMLElement>('.pdv-container')!.getBoundingClientRect();
    return {
      position: getComputedStyle(element).position,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      contentWidth: contentRect.width,
    };
  });
  expect(portrait.position).toBe('fixed');
  expect(portrait.left).toBeGreaterThanOrEqual(250);
  expect(Math.abs(portrait.right - 820)).toBeLessThanOrEqual(1);
  expect(portrait.width).toBeGreaterThanOrEqual(540);
  expect(portrait.width).toBeLessThanOrEqual(560);
  expect(portrait.contentWidth).toBeGreaterThanOrEqual(540);
  expect(portrait.bottom).toBeLessThanOrEqual(1099);
});

test('all main workspaces remain reachable through the real interface', async ({ page }) => {
  await expect(page.getByRole('button', { name: '打开专注面板' })).toHaveCount(0);
  const workspaces = [
    ['日程', 'view-daily-schedule'],
    ['白板', 'view-whiteboard'],
    ['笔记', 'view-notes'],
    ['周矩阵', 'view-week-matrix'],
    ['艾宾浩斯复习', 'view-ebb'],
    ['知识大盘', 'view-knowledge-graph'],
    ['项目规划', 'view-timeline'],
  ] as const;
  for (const [title, viewId] of workspaces) {
    await page.getByTitle(title, { exact: true }).click();
    await expect(page.getByTitle(title, { exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator(`#${viewId}`)).toBeVisible();
    await expect(page.locator('[role="tabpanel"][id^="view-"]:visible')).toHaveCount(1);
  }
  await expect(page.getByRole('button', { name: '快速开始专注' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打开专注复盘' })).toHaveCount(0);
  await expect(page.getByTitle('任务总览')).toHaveCount(0);
});

test('switching workspaces immediately removes the previous interactive view', async ({ page }) => {
  await page.getByTitle('项目规划').click();
  await expect(page.locator('#view-timeline')).toBeVisible();
  const state = await page.getByTitle('日程').evaluate(async (button) => {
    (button as HTMLElement).click();
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    const hit = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return {
      timelineHidden: (document.querySelector('#view-timeline') as HTMLElement | null)?.style.display === 'none',
      hitView: hit?.closest('[role="tabpanel"]')?.id,
    };
  });

  expect(state).toEqual({
    timelineHidden: true,
    hitView: 'view-daily-schedule',
  });
});

test('view navigation also clears project interactions rendered outside the view tree', async ({ page }) => {
  await page.getByTitle('项目规划').click();
  await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    useTimelineStore.getState().addTask({
      id: 'switch-context-task',
      name: '切换视图右键菜单测试',
      start: date,
      end: date,
      blocks: [],
    });
  });

  const taskBar = page.locator('.tl-seg').filter({ hasText: '切换视图右键菜单测试' }).first();
  await taskBar.focus();
  await taskBar.press('Shift+F10');
  await expect(page.getByRole('menu', { name: '上下文菜单' })).toBeVisible();

  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('tl-navigate', { detail: { view: 'daily-schedule' } }));
  });

  await expect(page.getByRole('menu', { name: '上下文菜单' })).toHaveCount(0);
  await expect(page.locator('#view-timeline')).toBeHidden();
  await expect(page.locator('#view-daily-schedule')).toBeVisible();
});

test('sync dialog moves focus inside, traps Tab, closes with Escape, and restores focus', async ({ page }) => {
  const opener = page.getByRole('button', { name: /打开同步与备份/ });
  await opener.click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true);
  for (let index = 0; index < 40; index += 1) await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('phone viewport uses dedicated execution views without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();

  await expect(page.locator('.tl-app')).toHaveClass(/tl-app--phone/);
  await expect(page.locator('#view-daily-schedule')).toBeVisible();
  await expect(page.getByTitle('日程')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.phone-header h1')).toContainText('月');

  for (const title of ['白板', '项目规划', '日程', '周矩阵', '艾宾浩斯复习', '知识大盘']) {
    await page.getByTitle(title).click();
    await expect(page.getByTitle(title)).toHaveAttribute('aria-selected', 'true');
    if (title === '白板') {
      await expect(page.getByTestId('whiteboard-mobile-library')).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    } else {
      await expect.poll(() => page.locator('.phone-workspace').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBeTruthy();
    }
  }

  const undersizedTargets = await page.locator('.phone-workspace button:visible, .tl-dock button:visible').evaluateAll((buttons) => buttons
    .map((button) => button.getBoundingClientRect())
    .filter((rect) => rect.width < 44 || rect.height < 44)
    .length);
  expect(undersizedTargets).toBe(0);

  await page.getByLabel('打开完整视图').click();
  await expect(page.locator('.phone-full-view-return')).toBeVisible();
  await page.locator('.phone-full-view-return').click();
  await expect(page.locator('.phone-workspace')).toBeVisible();
});

test.describe('phone review archive', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('opens all records from today', async ({ page }) => {
    await page.getByTitle('日程').click();
    await page.locator('.phone-review-actions').getByRole('button', { name: '所有记录' }).click();
    await expect(page.getByRole('dialog', { name: '每日复盘' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '过去的复盘' })).toBeVisible();
    await expect(page.getByRole('button', { name: '按日期看' })).toBeVisible();
    await page.getByRole('button', { name: '按类别汇总' }).click();
    await expect(page.getByRole('button', { name: /^问题与原因/ })).toBeVisible();
    await page.getByRole('button', { name: '返回每日安排' }).click();
    await expect(page.getByRole('dialog', { name: '每日复盘' })).toHaveCount(0);
  });
});

test('tablet viewport keeps the existing project timeline layout', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 844 });
  await page.reload();
  await expect(page.locator('.tl-app')).not.toHaveClass(/tl-app--phone/);
  await expect(page.locator('.phone-workspace')).toHaveCount(0);
  await page.getByTitle('项目规划').click();
  await expect(page.getByTitle('项目规划')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.tl-year-stack')).toBeVisible();

  await page.setViewportSize({ width: 820, height: 1180 });
  await page.reload();

  await expect(page.locator('.tl-app')).not.toHaveClass(/tl-app--phone/);
  await expect(page.locator('.phone-workspace')).toHaveCount(0);
  await page.getByTitle('项目规划').click();
  await expect(page.getByTitle('项目规划')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.tl-year-stack')).toBeVisible();
});

test('whiteboard and knowledge graph remain available without legacy map navigation', async ({ page }) => {
  await expect(page.getByTitle('人生地图', { exact: true })).toHaveCount(0);
  await page.getByTitle('白板', { exact: true }).click();
  await expect(page.getByTestId('whiteboard-canvas')).toBeVisible();
  await expect(page.getByRole('button', { name: '旧地图', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('mind-map-workspace')).toHaveCount(0);
  await page.getByTitle('知识大盘', { exact: true }).click();
  await expect(page.locator('#view-knowledge-graph')).toBeVisible();
});

test('project planning opens the timeline directly without an internal view menu', async ({ page }) => {
  await page.getByTitle('日程').click();
  await page.getByTitle('项目规划').click();
  await openFullViewOnPhone(page);
  await expect(page.getByTitle('项目规划')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.tl-year-stack')).toBeVisible();
  await page.getByTitle('项目规划').click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.locator('.tl-year-stack')).toBeVisible();
});

test('daily schedule and week matrix keep focused planning controls without an all-project task shortcut', async ({ page }) => {
  await page.getByTitle('日程').click();
  await openFullViewOnPhone(page);
  await expect(page.getByRole('button', { name: '自动排期' })).toBeVisible();
  await page.getByLabel('更多设置').click();
  await expect(page.getByRole('menuitem', { name: '明日负荷规划' })).toBeVisible();
  await expect(page.getByRole('button', { name: '新建项目任务' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '查看全部项目任务' })).toHaveCount(0);

  await page.getByTitle('周矩阵').click();
  await openFullViewOnPhone(page);
  await expect(page.getByRole('button', { name: '查看全部项目任务' })).toHaveCount(0);
  await expect(page.getByTitle('周矩阵')).toHaveAttribute('aria-selected', 'true');
});

test('retired project overview preferences are cleared after refresh', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('project-workspace-view-v1', 'overview');
    localStorage.setItem('task-overview-preferences-v1', JSON.stringify({ groupBy: 'project' }));
  });
  await page.reload();
  await expect(page.getByTitle('日程')).toHaveAttribute('aria-selected', 'true');
  await page.getByTitle('项目规划').click();
  await openFullViewOnPhone(page);
  await expect(page.locator('.tl-year-stack')).toBeVisible();
  await expect.poll(() => page.evaluate(() => ({
    workspace: localStorage.getItem('project-workspace-view-v1'),
    preferences: localStorage.getItem('task-overview-preferences-v1'),
  }))).toEqual({ workspace: null, preferences: null });
});

test('global search is removed while archive search remains available', async ({ page }) => {
  await expect(page.getByTitle(/全局搜索/)).toHaveCount(0);
  await page.getByTitle('知识大盘').click();
  await openFullViewOnPhone(page);
  await page.getByTitle(/归档库/).click();
  const archiveSearch = page.getByLabel('搜索归档知识节点');
  await expect(archiveSearch).toBeVisible();
  await archiveSearch.fill('不存在的归档节点');
  await expect(page.getByText('没有找到匹配的归档节点')).toBeVisible();
  await page.getByLabel('关闭归档库').click();
  await expect(archiveSearch).toBeHidden();
});

test('daily schedule uses the single slot view without a mode switch', async ({ page }) => {
  await page.getByTitle('日程').click();
  await openFullViewOnPhone(page);
  await expect(page.getByRole('banner', { name: '每日安排工作区' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '时段' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '时间块' })).toHaveCount(0);
  await expect(page.locator('.ds-mode-switch')).toHaveCount(0);
  await expect(page.getByTestId('daily-slot-morning')).toBeVisible();
  await expect(page.getByTestId('daily-slot-afternoon')).toBeVisible();
  await expect(page.getByTestId('daily-slot-evening')).toBeVisible();
  await page.getByLabel('更多设置').click();
  const settingsButton = page.getByRole('menuitem', { name: '时间与容量' });
  await expect(settingsButton).toBeVisible();
  await settingsButton.click();
  const settingsPanel = page.getByLabel('时间段与可规划时间设置');
  await expect(settingsPanel).toBeVisible();
  await expect(settingsPanel).toContainText('可规划时间只参与负荷提醒');
  await expect(settingsPanel).toContainText('随统一工作区同步');
  await expect.poll(() => settingsPanel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

  const morningStart = page.getByLabel('上午开始时间');
  await morningStart.selectOption('7');
  await expect(morningStart).toHaveValue('7');
  const morningCapacity = page.getByLabel('上午可规划时间');
  await morningCapacity.selectOption('180');
  await expect(morningCapacity).toHaveValue('180');
  await page.getByLabel('关闭时间设置').click();
  await expect(page.locator('.ds-slot-capacity').first()).toHaveAttribute('aria-label', /可规划 3 小时/);
  await page.getByLabel('更多设置').click();
  await settingsButton.click();
  await expect(page.getByLabel('上午开始时间')).toHaveValue('7');
  await expect(page.getByLabel('上午可规划时间')).toHaveValue('180');
});

test('small screens expose the daily task pool as a closable bottom drawer', async ({ page }) => {
  await page.getByTitle('日程').click();
  await openFullViewOnPhone(page);
  const trigger = page.locator('.ds-task-pool-trigger');
  if ((page.viewportSize()?.width ?? 1200) > 900) return;
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(page.getByLabel('待安排任务池')).toHaveClass(/ds-right--open/);
  await page.getByLabel('关闭任务池').click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

test('operation history and recycle library are removed with their legacy storage', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('line-operation-history-v2', '[{"id":"legacy-operation"}]');
    localStorage.setItem('line-recycle-bin-v1', '[{"id":"legacy-recycled-task"}]');
  });
  await page.reload();
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible();
  await expect(page.getByTitle('最近操作与回收站')).toHaveCount(0);
  await expect(page.getByLabel('最近操作面板')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => ({
    history: localStorage.getItem('line-operation-history-v2'),
    recycle: localStorage.getItem('line-recycle-bin-v1'),
  }))).toEqual({ history: null, recycle: null });
});

test('small screens can scroll the EBB content without the fixed toolbar swallowing the page', async ({ page }) => {
  await page.getByTitle('艾宾浩斯复习').click();
  const result = await page.evaluate(() => {
    const root = document.scrollingElement;
    if (!root) return false;
    const before = root.scrollTop;
    root.scrollTo({ top: root.scrollHeight, behavior: 'instant' });
    return root.scrollHeight <= root.clientHeight || root.scrollTop > before;
  });
  expect(result).toBeTruthy();
  await expect(page.getByRole('tablist', { name: '主导航' })).toBeVisible();
});

test('EBB safe mode keeps recovery controls usable and disables the high-load board', async ({ page }) => {
  await page.evaluate(() => sessionStorage.setItem('smart-line-ebb-safe-mode', '1'));
  await page.getByTitle('艾宾浩斯复习').click();
  await openFullViewOnPhone(page);
  const safeModeStatus = page.getByRole('status').filter({ hasText: '安全模式已开启' });
  await expect(safeModeStatus).toBeVisible();
  await expect(page.locator('#view-ebb').getByText('复习计划', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '日历', exact: true })).toBeDisabled();
  const exitButton = page.getByRole('button', { name: '退出安全模式' });
  await expect(exitButton).toBeVisible();
  await exitButton.click();
  await expect(safeModeStatus).toHaveCount(0);
  await page.getByTitle('艾宾浩斯复习').click();
  await openFullViewOnPhone(page);
  await expect(page.getByRole('button', { name: '日历', exact: true })).toBeEnabled();
});

test('EBB complexity settings can be edited, saved and reset without closing the panel', async ({ page }) => {
  await page.getByTitle('艾宾浩斯复习').click();
  await openFullViewOnPhone(page);
  await page.getByLabel('复习更多操作').click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();

  const panel = page.locator('.eb-panel--settings');
  const section = panel.locator('.eb-settings-section').filter({ hasText: '复杂度配置' });
  const easyRow = section.locator('.eb-complexity-row').filter({ hasText: '🟢 简单' });

  await easyRow.getByRole('button', { name: '编辑' }).click();
  await expect(panel).toBeVisible();
  const editor = easyRow.getByRole('group', { name: '🟢 简单复杂度编辑器' });
  await expect(editor).toBeVisible();

  await editor.getByLabel('间隔序列').fill('1, 4, 9');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect(easyRow).toContainText('间隔：1, 4, 9');
  await expect(panel).toBeVisible();

  await easyRow.getByRole('button', { name: '重置🟢 简单复杂度配置' }).click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toContainText('重置');
  await confirmation.getByRole('button', { name: '继续' }).click();
  await expect(easyRow).toContainText('间隔：1, 3, 7, 15, 30');
  await expect(panel).toBeVisible();
});
