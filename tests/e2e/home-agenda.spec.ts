import { expect, test, type Page } from '@playwright/test';

async function usesEventDrawer(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) < 600) return true;
  const board = page.locator('.ds-body');
  await expect(board).toBeVisible({ timeout: 20_000 });
  return await board.getAttribute('data-event-layout') === 'drawer';
}

async function openCompactEventPanel(page: Page) {
  if (!(await usesEventDrawer(page))) return;
  await page.getByRole('button', { name: /^(今日|当日)事件/ }).click();
  await expect(page.getByRole('dialog', { name: /事件侧栏/ })).toBeVisible();
}

async function closeCompactEventPanel(page: Page) {
  if (!(await usesEventDrawer(page))) return;
  await page.getByRole('button', { name: '关闭事件侧栏' }).click();
}

test('today events switch between list and a proportional timeline and remember the view on reload', async ({ page }) => {
  const date = '2026-10-13';
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript((today) => {
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({
      notes: [], groups: [], tasks: [], milestones: [{ id: 'deadline', name: '准考证打印截止', date: today }],
    }));
    const blocks = [
      { id: 'exam', name: '英语模拟考试', startTime: '09:00', endTime: '11:00', detail: '带准考证' },
      { id: 'meeting', name: '小组讨论', startTime: '10:00', endTime: '11:00' },
      { id: 'reminder', name: '提交回执', startTime: '11:55', endTime: '12:05' },
    ].map((block) => ({ ...block, source: 'free', sourceId: block.id, event: {} }));
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [today]: { date: today, items: [], blocks } }));
  }, date);
  await page.goto('/');
  await openCompactEventPanel(page);
  const events = page.getByRole('region', { name: '今日事件', exact: true });
  await expect(events).toBeVisible({ timeout: 20_000 });
  const list = events.getByRole('button', { name: '列表', exact: true });
  const timeline = events.getByRole('button', { name: '时间线', exact: true });
  await expect(list).toHaveAttribute('aria-pressed', 'true');
  const examRow = events.getByRole('button', { name: /^09:00.*英语模拟考试/ });
  if (await examRow.getAttribute('aria-expanded') === 'false') await examRow.click();
  await expect(events.getByText('带准考证')).toBeVisible();

  await timeline.click();
  await expect(events.getByText('现在 08:25')).toBeVisible();
  await expect(events.getByText('准考证打印截止')).toBeVisible();
  await expect(events.getByText('带准考证')).toBeVisible();
  const track = events.getByRole('group', { name: '今日事件时间线' });
  const exam = track.getByRole('button', { name: /英语模拟考试/ });
  const meeting = track.getByRole('button', { name: /小组讨论/ });
  const examBox = (await exam.boundingBox())!;
  const meetingBox = (await meeting.boundingBox())!;
  expect(examBox.height / meetingBox.height).toBeCloseTo(2, 1);
  expect(meetingBox.x).toBeGreaterThanOrEqual(examBox.x + examBox.width);

  await events.getByRole('button', { name: /提交回执/ }).click();
  await expect(events.getByRole('region', { name: '提交回执详情' })).toBeFocused();
  await events.getByRole('button', { name: '编辑事件' }).click();
  await expect(page.getByRole('dialog', { name: '编辑事件' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();

  await page.reload();
  await openCompactEventPanel(page);
  await expect(timeline).toHaveAttribute('aria-pressed', 'true');
  await closeCompactEventPanel(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(page.getByRole('dialog', { name: '今日事件侧栏' })).toBeHidden();
  await openCompactEventPanel(page);
  await expect(exam).toBeVisible();
  expect(await events.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);
  await list.click();
  await expect(examRow).toBeVisible();
});

test('timeline opens an event draft inside a gap and keeps other precise time occupied', async ({ page }) => {
  const date = '2026-10-13';
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript((date) => {
    if (sessionStorage.getItem('timeline-gap-fixture')) return;
    sessionStorage.setItem('timeline-gap-fixture', '1');
    localStorage.setItem('smartline-home-event-view', 'timeline');
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [date]: { date, items: [], blocks: [
      { id: 'meeting', sourceId: 'meeting', source: 'free', name: '上午会议', startTime: '09:00', endTime: '10:00', event: {} },
      { id: 'focus', sourceId: 'focus', source: 'free', name: '已安排的专注时间', startTime: '10:15', endTime: '11:00' },
    ] } }));
  }, date);
  await page.goto('/');
  await openCompactEventPanel(page);
  const track = page.getByRole('group', { name: '今日事件时间线' });
  await expect(track.getByText('已安排的专注时间')).toBeVisible();
  await track.getByRole('button', { name: /^10:00–10:15 空闲/ }).press('Enter');
  const dialog = page.getByRole('dialog', { name: '新增事件' });
  await expect(dialog.getByLabel('开始时间')).toHaveValue('10:00');
  await expect(dialog.getByLabel('结束时间')).toHaveValue('10:15');
  await dialog.getByLabel('事件名称').fill('提交会议纪要');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('region', { name: '今日事件', exact: true }).getByRole('button', { name: /提交会议纪要/ })).toBeVisible();
  await expect(track.getByRole('button', { name: /^10:00–10:15 空闲/ })).toHaveCount(0);
});

test('task pool groups collapse and a sorted selection can be scheduled as a batch', async ({ page }) => {
  const date = '2026-10-13';
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript((date) => {
    if (sessionStorage.getItem('batch-planning-fixture')) return;
    sessionStorage.setItem('batch-planning-fixture', '1');
    const blocks = [15, 45, 25].map((duration) => ({ id: `task-${duration}`, type: 'smart-task', body: '',
      header: { title: `任务 ${duration}`, tag: '学习', duration, date, isCompleted: false, autoSyncEbb: false } }));
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({
      tasks: [{ id: 'batch-project', name: '批量安排示例', start: date, end: date, blocks }], notes: [], groups: [], milestones: [],
    }));
  }, date);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '时段安排' })).toBeVisible({ timeout: 20_000 });
  const trigger = page.locator('.ds-task-pool-trigger[aria-expanded="false"]');
  if (await trigger.isVisible()) await trigger.click();
  const pool = page.getByRole('complementary', { name: '待安排任务池' });
  const group = pool.getByRole('button', { name: /^项目任务/ });
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(pool.getByText('任务 45')).toHaveCount(0);
  await group.press('Enter');
  await pool.getByLabel('待安排任务排序').selectOption('duration');
  await expect(pool.locator('.ds-pool-item-name')).toHaveText(['任务 15', '任务 25', '任务 45']);
  await pool.getByRole('button', { name: '批量安排', exact: true }).click();
  await pool.getByRole('checkbox', { name: '选择：任务 25' }).check();
  await pool.getByRole('checkbox', { name: '选择：任务 45' }).check();
  await pool.getByLabel('批量安排时段').selectOption('evening');
  await pool.getByRole('button', { name: '安排所选任务' }).click();
  const closePool = page.getByRole('button', { name: '关闭任务池', exact: true });
  if (await closePool.isVisible()) await closePool.click();
  const evening = page.getByTestId('daily-slot-evening');
  await expect(evening.locator('.ds-item-name')).toHaveText(['任务 25', '任务 45']);
  await page.reload();
  await expect(evening.locator('.ds-item-name')).toHaveText(['任务 25', '任务 45']);
});

test('the unified schedule edits events, prevents overlap, and locates rescheduled events', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.goto('/');
  await expect(page.getByRole('tab', { name: '日程' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: '首页' })).toHaveCount(0);
  const nextEvent = await usesEventDrawer(page)
    ? page.getByRole('button', { name: /^今日事件.*下一场/ })
    : page.getByRole('region', { name: '下一场' }).getByRole('button');
  await openCompactEventPanel(page);
  const create = page.getByRole('button', { name: '新增事件' });
  await create.click();
  let dialog = page.getByRole('dialog', { name: '新增事件' });
  await dialog.getByLabel('事件名称').fill('英语模拟考试');
  await dialog.getByLabel('结束时间').fill('11:00');
  await dialog.getByLabel('地点').fill('教学楼 302');
  await dialog.getByLabel('备注').fill('带准考证');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  const todayEvents = page.getByRole('region', { name: '今日事件' });
  await todayEvents.getByRole('button', { name: /^09:00.*英语模拟考试/ }).click();
  await expect(page.getByText('带准考证')).toBeVisible();

  await create.click();
  dialog = page.getByRole('dialog', { name: '新增事件' });
  await dialog.getByLabel('事件名称').fill('冲突事项');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByText(/时间块重叠/)).toBeVisible();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await closeCompactEventPanel(page);
  await expect(nextEvent).toHaveAccessibleName(/还有 35 分钟/);

  await page.reload();
  await expect(nextEvent).toHaveAccessibleName(/09:00–11:00/);
  await nextEvent.click();
  await expect(todayEvents).toContainText('教学楼 302');
  await expect(todayEvents.getByText('带准考证')).toBeVisible();
  await todayEvents.getByRole('button', { name: '编辑事件' }).click();
  const edit = page.getByRole('dialog', { name: '编辑事件' });
  await expect(edit.getByLabel('备注')).toHaveValue('带准考证');
  await edit.getByLabel('地点').fill('教学楼 503');
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  await closeCompactEventPanel(page);
  await expect(nextEvent).toHaveAccessibleName(/教学楼 503/);

  const restored = await page.evaluate(async () => {
    const { useDailyScheduleStore } = await import('/src/testing/workspaceStoreAccess.ts');
    const { createWorkspaceBackupWithMindMap, restoreWorkspaceBackup, validateWorkspaceBackup } =
      await import('/src/services/workspaceBackup.ts');
    const exported = await createWorkspaceBackupWithMindMap();
    const parsed = validateWorkspaceBackup(JSON.parse(JSON.stringify(exported)));
    if (!parsed.backup || parsed.errors.length) throw new Error(parsed.errors.join(', '));
    useDailyScheduleStore.getState().replaceSchedules({});
    await restoreWorkspaceBackup(parsed.backup);
    return useDailyScheduleStore.getState().schedules['2026-10-13']?.blocks[0]?.event?.location;
  });
  expect(restored).toBe('教学楼 503');

  await nextEvent.click();
  await page.getByRole('button', { name: '编辑事件', exact: true }).click();
  await edit.getByLabel('日期').fill('2026-10-14');
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  await closeCompactEventPanel(page);
  await expect(nextEvent).toHaveCount(0);
  await page.getByRole('button', { name: '未来 7 天' }).click();
  await page.getByRole('button', { name: /明天.*英语模拟考试/ }).click();
  const selectedEvents = page.getByRole('region', { name: '当日事件' });
  await expect(selectedEvents).toContainText('教学楼 503');
  await expect(selectedEvents.getByRole('button', { name: /英语模拟考试/ })).toBeFocused();
  await expect(selectedEvents.getByText('带准考证')).toBeVisible();
  await selectedEvents.getByRole('button', { name: '时间线' }).click();
  await expect(selectedEvents.getByText(/^现在 /)).toHaveCount(0);
});

test('the task summary uses the same completion state as the time slots and opens the review plan', async ({ page }) => {
  const date = '2026-10-13';
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript((target) => {
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({ notes: [], groups: [], tasks: [{
      id: 'home-project', name: '备考', start: target, end: target,
      blocks: [{ type: 'smart-task', id: 'home-task', body: '', header: {
        date: target, title: '整理错题', tag: '默认', tagColor: '#555555', isCompleted: false, autoSyncEbb: false, duration: 30,
      } }],
    }], milestones: [{ id: 'upcoming', name: '提交报名资料', date: '2026-10-14' }] }));
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [target]: { date: target, items: [{
      id: 'home-slot', sourceId: 'project-blk:home-project::home-task', name: '整理错题', source: 'project',
      timeSlot: 'afternoon', order: 0,
    }], blocks: [] } }));
  }, date);
  await page.goto('/');
  await page.getByRole('button', { name: '未来 7 天' }).click();
  await expect(page.getByRole('button', { name: /提交报名资料/ })).toBeVisible();
  await page.getByRole('button', { name: /任务总览/ }).click();
  const task = page.getByRole('region', { name: '任务总览' }).getByRole('checkbox', { name: '完成：整理错题' });
  await expect(task).toHaveCount(1);
  await task.check();
  await expect(page.getByText('1 / 1 已完成')).toBeVisible();
  const slot = page.getByTestId('daily-slot-afternoon');
  await expect(slot.getByRole('button', { name: '取消完成：整理错题' })).toBeVisible();
  await slot.getByRole('button', { name: '取消完成：整理错题' }).click();
  await expect(task).not.toBeChecked();
  await page.getByRole('button', { name: '复习计划' }).click();
  await expect(page.getByRole('dialog', { name: '今日复习计划' })).toBeVisible();
  await page.getByRole('button', { name: '关闭今日复习计划' }).click();
  await page.getByRole('button', { name: '写今日复盘' }).click();
  await expect(page.getByRole('dialog', { name: /每日复盘/ })).toBeVisible();
});

test('a future-day task records the actual completion day from either entry point', async ({ page }) => {
  const today = '2026-10-13';
  const tomorrow = '2026-10-14';
  await page.clock.setFixedTime(new Date(`${today}T00:25:00Z`));
  await page.addInitScript((target) => {
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({
      notes: [], groups: [], milestones: [], tasks: [{
        id: 'future-project', name: '未来项目', start: target, end: target,
        blocks: [{ type: 'smart-task', id: 'future-task', body: '', header: {
          date: target, title: '提前整理资料', tag: '默认', tagColor: '#555555', isCompleted: false, autoSyncEbb: false, duration: 30,
        } }],
      }],
    }));
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [target]: { date: target, items: [{
      id: 'future-slot', sourceId: 'project-blk:future-project::future-task',
      name: '提前整理资料', source: 'project', timeSlot: 'afternoon', order: 0, duration: 30,
    }], blocks: [] } }));
  }, tomorrow);
  await page.goto('/');
  await page.getByRole('button', { name: '下一日', exact: true }).click();
  await page.getByRole('button', { name: /任务总览/ }).click();
  const summary = page.getByRole('region', { name: '任务总览' });
  const completedDate = () => page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    const block = useTimelineStore.getState().tasks.find((task) => task.id === 'future-project')?.blocks[0];
    return block?.type === 'smart-task' ? block.header.completedDate : undefined;
  });
  await summary.getByRole('checkbox', { name: '完成：提前整理资料' }).check();
  await expect.poll(completedDate).toBe(today);
  const slot = page.getByTestId('daily-slot-afternoon');
  await slot.getByRole('button', { name: '取消完成：提前整理资料' }).click();
  await expect.poll(completedDate).toBeUndefined();
  await slot.getByRole('button', { name: '完成：提前整理资料' }).click();
  await expect.poll(completedDate).toBe(today);
});

test('legacy precise time and fixed events both reserve space during automatic scheduling', async ({ page }) => {
  const date = '2026-10-13';
  await page.clock.setFixedTime(new Date(`${date}T00:25:00Z`));
  await page.addInitScript((target) => {
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({
      notes: [], groups: [], milestones: [], tasks: [{
        id: 'capacity-project', name: '占用时段测试', start: target, end: target,
        blocks: [{ type: 'smart-task', id: 'capacity-task', body: '', header: {
          date: target, title: '一小时项目任务', tag: '默认', tagColor: '#555555', isCompleted: false, autoSyncEbb: false, duration: 60,
        } }],
      }],
    }));
    const blocks = [
      { id: 'legacy', sourceId: 'legacy', name: '历史安排', source: 'free', startTime: '06:00', endTime: '09:00' },
      { id: 'exam', sourceId: 'exam', name: '固定考试', source: 'free', startTime: '09:00', endTime: '10:00', event: {} },
    ];
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [target]: { date: target, items: [], blocks } }));
  }, date);
  await page.goto('/');
  const morning = page.getByTestId('daily-slot-morning');
  await expect(morning.getByText('历史安排')).toBeVisible();
  await expect(morning.getByText('06:00-09:00')).toBeVisible();
  await expect(morning.getByText('固定考试')).toHaveCount(0);
  await expect(page.getByRole('region', { name: /上午/ }).getByRole('button', { name: '定位固定事件：固定考试' })).toBeVisible();
  await page.getByRole('button', { name: '自动排期' }).click();
  await expect(page.getByTestId('daily-slot-afternoon').getByText('一小时项目任务')).toBeVisible();
  await expect(morning.getByText('一小时项目任务')).toHaveCount(0);
});

test('the phone keeps the date between the schedule summary and drag workspace', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript(() => {
    const date = '2026-10-13';
    const exam = { id: 'exam', sourceId: 'exam', source: 'free', name: '上午考试', startTime: '09:00', endTime: '11:00', event: {} };
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [date]: { date, items: [], blocks: [exam] } }));
  });
  await page.goto('/');
  const schedule = page.locator('#view-daily-schedule');
  await expect(schedule).toBeVisible();
  expect(await schedule.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.getByRole('tablist', { name: '主导航' }).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  const eventTrigger = page.getByRole('button', { name: /^今日事件/ });
  await expect(eventTrigger).toHaveAccessibleName(/上午考试.*下一场.*还有 35 分钟/);
  await expect(page.getByRole('region', { name: '今日事件', exact: true })).toBeHidden();
  await openCompactEventPanel(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /事件侧栏/ })).toBeHidden();
  await expect(eventTrigger).toBeFocused();
  await schedule.getByRole('button', { name: '定位固定事件：上午考试' }).click();
  await expect(page.getByRole('dialog', { name: '今日事件侧栏' }).getByRole('region', { name: '上午考试详情' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('选择日期', { exact: true })).toHaveValue('2026-10-13');
  await page.getByRole('button', { name: '前一天' }).click();
  await expect(page.getByLabel('选择日期', { exact: true })).toHaveValue('2026-10-12');
  await schedule.getByRole('button', { name: '拖拽排程' }).click();
  const fullDate = page.getByLabel(/^选择日期，按/);
  await expect(fullDate).toHaveValue('2026-10-12');
  await page.getByRole('button', { name: '下一日' }).click();
  await expect(fullDate).toHaveValue('2026-10-13');
  await page.getByRole('button', { name: '返回手机视图' }).click();
  await expect(page.getByLabel('选择日期', { exact: true })).toHaveValue('2026-10-13');
});

test('the events rail contracts with the workspace and previews the latest ended event', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.setFixedTime(new Date('2026-10-13T03:15:00Z'));
  await page.addInitScript(() => {
    const date = '2026-10-13';
    const blocks = [
      { id: 'early', name: '取资料', startTime: '08:00', endTime: '08:30', event: {} },
      { id: 'exam', name: '完成数学分析试卷', startTime: '09:00', endTime: '10:00', event: { location: '教学楼 302' } },
    ].map((event) => ({ ...event, source: 'free', sourceId: event.id }));
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [date]: { date, items: [], blocks } }));
  });
  await page.goto('/');
  const workspace = page.locator('.ds-page');
  const board = workspace.locator('.ds-body');
  const rail = board.locator('.ds-event-rail');
  const slot = page.getByTestId('daily-slot-morning');
  await expect(board).toHaveAttribute('data-event-layout', 'full', { timeout: 20_000 });
  await expect(rail.getByText('教学楼 302')).toBeVisible();
  const fullRailWidth = (await rail.boundingBox())!.width;
  await workspace.evaluate((element) => { element.style.maxWidth = '1050px'; });
  await expect(board).toHaveAttribute('data-event-layout', 'compact');
  expect((await rail.boundingBox())!.width).toBeLessThan(fullRailWidth);
  await expect(rail.getByText('完成数学分析试卷')).toBeVisible();
  await expect(rail.getByText('教学楼 302')).toBeHidden();
  await rail.getByRole('button', { name: /完成数学分析试卷/ }).click();
  await expect(rail.getByRole('region', { name: '完成数学分析试卷详情' })).toContainText('教学楼 302');
  await expect(slot).toBeInViewport();

  await workspace.evaluate((element) => { element.style.maxWidth = '820px'; });
  await expect(board).toHaveAttribute('data-event-layout', 'drawer');
  await expect(rail).toHaveCount(0);
  const preview = page.getByRole('button', { name: /^今日事件.*完成数学分析试卷/ });
  await expect(preview).toContainText('09:00–10:00');
  await expect(preview).toContainText('已结束');
  await expect(preview).toContainText('另有 1 场');
  await expect(slot).toBeInViewport();
  await preview.click();
  const drawer = page.getByRole('dialog', { name: '今日事件侧栏' });
  await expect(drawer.getByRole('button', { name: /完成数学分析试卷/ })).toBeFocused();
  await expect(drawer.getByRole('region', { name: '完成数学分析试卷详情' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeFocused();
  await workspace.evaluate((element) => { element.style.removeProperty('max-width'); });
  await expect(board).toHaveAttribute('data-event-layout', 'full');
  await expect(rail.getByText('完成数学分析试卷')).toBeVisible();
  await expect(rail.getByRole('region', { name: '完成数学分析试卷详情' })).toBeVisible();
});

test('changing available planner width switches both panels and keeps explicit pool state', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto('/');
  const workspace = page.locator('.ds-page');
  const board = workspace.locator('.ds-body');
  const pool = page.getByRole('complementary', { name: '待安排任务池' });
  const trigger = board.locator('.ds-task-pool-trigger');
  const search = pool.getByRole('searchbox', { name: '搜索待安排任务' });
  const setWidth = (width: number) => workspace.evaluate((element, width) => {
    element.style.maxWidth = `${width}px`;
  }, width);

  await expect(board).toHaveAttribute('data-event-layout', 'full', { timeout: 20_000 });
  await expect(board).toHaveAttribute('data-pool-layout', 'rail');
  await pool.getByRole('button', { name: '收起任务池' }).click();
  await expect(pool.getByRole('button', { name: /^展开任务池/ })).toBeVisible();

  await setWidth(820);
  await expect(board).toHaveAttribute('data-event-layout', 'drawer');
  await expect(board).toHaveAttribute('data-pool-layout', 'rail');
  await expect(trigger).toHaveCount(0);

  await setWidth(740);
  await expect(board).toHaveAttribute('data-pool-layout', 'drawer');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(search).toBeFocused();
  await search.fill('待查事项');
  await expect(page.getByRole('button', { name: '关闭任务池' })).toBeVisible();

  await setWidth(1120);
  await expect(board).toHaveAttribute('data-pool-layout', 'rail');
  await expect(pool.getByRole('button', { name: /^展开任务池/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '关闭任务池' })).toHaveCount(0);

  await setWidth(740);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(search).toHaveValue('待查事项');
  await expect(page.getByTestId('daily-slot-morning')).toBeInViewport();
});

test('dragging from the task pool updates the summary and survives a refresh', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript(() => {
    if (sessionStorage.getItem('schedule-drag-fixture')) return;
    sessionStorage.setItem('schedule-drag-fixture', '1');
    const date = '2026-10-13';
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({ notes: [], groups: [], milestones: [], tasks: [{
      id: 'lab', name: '实验课', start: date, end: date,
      blocks: [{ type: 'smart-task', id: 'report', body: '', header: {
        date, title: '整理实验报告', tag: '默认', tagColor: '#555555', isCompleted: false, autoSyncEbb: false, duration: 30,
      } }],
    }] }));
    const extraEvents = Array.from({ length: 24 }, (_, index) => {
      const hour = String(11 + Math.floor(index / 4)).padStart(2, '0');
      const minute = (index % 4) * 15;
      return {
        id: `event-${index}`, sourceId: `event-${index}`, source: 'free', name: `事件 ${index + 1}`,
        startTime: `${hour}:${String(minute).padStart(2, '0')}`, endTime: `${hour}:${String(minute + 10).padStart(2, '0')}`, event: {},
      };
    });
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [date]: { date, items: [], blocks: [{
      id: 'exam', sourceId: 'exam', source: 'free', name: '数学考试', startTime: '09:00', endTime: '11:00', event: {},
    }, ...extraEvents] } }));
  });
  await page.goto('/');
  await expect(page.getByRole('region', { name: '下一场' })).toContainText('数学考试');
  await page.getByRole('button', { name: /任务总览/ }).click();
  const summary = page.getByRole('region', { name: '任务总览' });
  await expect(summary.getByRole('button', { name: /整理实验报告/ })).toContainText('待排时段');
  const source = page.locator('.ds-pool-item').filter({ hasText: '整理实验报告' });
  const destination = page.getByTestId('daily-slot-afternoon');
  const eventRail = page.locator('.ds-event-rail');
  await expect(eventRail.getByRole('button', { name: /事件 24$/ })).toBeAttached();
  const destinationBefore = (await destination.boundingBox())!;
  const eventBounds = (await eventRail.boundingBox())!;
  expect(eventBounds.x + eventBounds.width).toBeLessThanOrEqual(destinationBefore.x);
  await eventRail.getByRole('button', { name: /事件 24$/ }).scrollIntoViewIfNeeded();
  expect((await destination.boundingBox())?.y).toBe(destinationBefore.y);
  await page.locator('.ds-page').evaluate((element) => { element.style.maxWidth = '1050px'; });
  await expect(page.locator('.ds-body')).toHaveAttribute('data-event-layout', 'compact');
  await source.scrollIntoViewIfNeeded();
  await destination.scrollIntoViewIfNeeded();
  await source.evaluate(async (element) => {
    await Promise.allSettled(element.closest('.ds-right')?.getAnimations().map((animation) => animation.finished) ?? []);
  });
  const from = (await source.boundingBox())!;
  const to = (await destination.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 - 12, from.y + from.height / 2, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 18 });
  await expect(destination).toHaveClass(/ds-slot-dropzone--active/);
  await page.mouse.up();
  await expect(destination).toContainText('整理实验报告');
  await expect(summary.getByRole('button', { name: /整理实验报告/ })).toContainText('下午');
  await page.reload();
  await expect(destination).toContainText('整理实验报告');
});

test('reopening the task pool after resizing keeps the visible tasks in place', async ({ page }) => {
  const date = '2026-10-13';
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.addInitScript((date) => {
    const tasks = Array.from({ length: 72 }, (_, index) => ({
      id: `anchor-${index}`, type: 'smart-task', body: '', header: {
        title: `资料核对 ${index} · 整理模拟练习与需要反复检查的推导过程`, date, duration: 25,
        tag: '资料', isCompleted: false, autoSyncEbb: false,
      },
    }));
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({
      tasks: [{ id: 'anchor-project', name: '学习项目', start: date, end: date, blocks: tasks }],
      notes: [], groups: [], milestones: [],
    }));
    const items = tasks.slice(0, 22).map((task, order) => ({
      id: task.id, sourceId: `project-blk:anchor-project::${task.id}`, source: 'project', name: task.header.title,
      timeSlot: 'morning', order, duration: 25,
    }));
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({ [date]: { date, items, blocks: [] } }));
  }, date);
  await page.goto('/');
  const pool = page.getByRole('complementary', { name: '待安排任务池' });
  const search = pool.getByRole('searchbox', { name: '搜索待安排任务' });
  const list = pool.locator('.ds-pool-scroll');
  const slots = page.locator('.ds-left');
  await expect(list.locator('[data-work-position]')).toHaveCount(50, { timeout: 20_000 });
  await search.fill('资料核对');

  const anchor = (node: Element) => {
    const top = node.getBoundingClientRect().top;
    const row = [...node.querySelectorAll<HTMLElement>('[data-work-position]')]
      .find((item) => item.getBoundingClientRect().bottom > top);
    return row ? { id: row.dataset.workPosition, offset: Math.round(row.getBoundingClientRect().top - top) } : null;
  };
  await list.evaluate((node) => { node.scrollTop = 730; });
  await slots.evaluate((node) => { node.scrollTop = 620; });
  const poolAnchor = await list.evaluate(anchor);
  const slotAnchor = await slots.evaluate(anchor);
  expect(poolAnchor?.id).toBeTruthy();
  expect(slotAnchor?.id).toBeTruthy();
  await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBeGreaterThan(600);
  await page.setViewportSize({ width: 820, height: 800 });
  await page.locator('.ds-task-pool-trigger').click();
  await expect(search).toHaveValue('资料核对');
  await expect.poll(async () => (await list.evaluate(anchor))?.id).toBe(poolAnchor?.id);
  await expect.poll(async () => (await slots.evaluate(anchor))?.id).toBe(slotAnchor?.id);

  await page.getByRole('button', { name: '关闭任务池', exact: true }).click();
  const nextVisibleTask = await slots.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    return [...node.querySelectorAll<HTMLElement>('[data-schedule-item-id]')]
      .find((item) => {
        const row = item.getBoundingClientRect();
        return row.top >= bounds.top + 8 && row.bottom <= bounds.bottom - 8;
      })?.dataset.scheduleItemId;
  });
  expect(nextVisibleTask).toBeTruthy();
  const task = slots.locator(`[data-schedule-item-id="${nextVisibleTask}"]`);
  await task.getByRole('button', { name: /^完成：/ }).click();
  await expect(task).toHaveClass(/ds-item--completed/);
  await expect.poll(async () => (await slots.evaluate(anchor))?.id).toBe(slotAnchor?.id);
});

test('event dialog keeps save reachable on a short phone viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 320 });
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.goto('/');
  await openCompactEventPanel(page);
  await page.getByRole('button', { name: '新增事件', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新增事件' });
  const body = dialog.locator('.tl-dialog-body');
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  await expect(dialog).toBeVisible();
  await expect.poll(() => body.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await dialog.getByLabel('事件名称').fill('短窗口保存测试');
  const button = (await save.boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(320);
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('region', { name: '今日事件', exact: true }).getByRole('button', { name: /短窗口保存测试/ })).toBeVisible();
});

test('desktop planning columns can be resized, collapsed, searched and operated from the keyboard', async ({ page }) => {
  const date = '2026-10-13';
  const longTitle = '结合课堂例题整理数学分析模拟考试中的证明题与需要复习的知识点';
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.setFixedTime(new Date(`${date}T00:25:00Z`));
  await page.addInitScript(({ date, longTitle }) => {
    if (sessionStorage.getItem('planner-redesign-seeded')) return;
    sessionStorage.setItem('planner-redesign-seeded', '1');
    const blocks = [longTitle, '整理物理实验报告', '核对学习资料'].map((title, index) => ({
      type: 'smart-task', id: `task-${index}`, body: '',
      header: { date, title, tag: '复习资料', tagColor: '#656192', duration: 35, isCompleted: false, autoSyncEbb: false },
    }));
    localStorage.setItem('smart-timeline-data:mirror', JSON.stringify({
      tasks: [{ id: 'planner', name: '项目资料', start: date, end: date, blocks }], notes: [], groups: [], milestones: [],
    }));
    localStorage.setItem('daily-schedule-data:mirror', JSON.stringify({
      [date]: {
        date,
        items: [{
          id: 'placed', sourceId: 'project-blk:planner::task-2', source: 'project',
          name: '核对学习资料', timeSlot: 'morning', order: 0, duration: 35,
        }],
        blocks: [{ id: 'exam', sourceId: 'exam', source: 'free', name: '考试', startTime: '09:00', endTime: '11:00', event: {} }],
      },
    }));
  }, { date, longTitle });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: '应用导航' });
  const events = page.getByRole('region', { name: '今日事件', exact: true });
  const eventHandle = page.getByRole('separator', { name: '调整事件栏宽度' });
  const poolHandle = page.getByRole('separator', { name: '调整任务池宽度' });
  const pool = page.getByRole('complementary', { name: '待安排任务池' });
  await expect(nav.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');
  const narrowNav = (await nav.boundingBox())!.width;
  await nav.getByRole('button', { name: '展开导航', exact: true }).click();
  expect((await nav.boundingBox())!.width).toBeGreaterThan(narrowNav);
  await nav.getByRole('button', { name: '折叠导航', exact: true }).click();
  await expect(events).toBeVisible();
  const eventWidth = Number(await eventHandle.getAttribute('aria-valuenow'));
  await eventHandle.press('ArrowRight');
  await expect(eventHandle).toHaveAttribute('aria-valuenow', String(eventWidth + 16));

  const poolWidth = Number(await poolHandle.getAttribute('aria-valuenow'));
  const handleBox = (await poolHandle.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 45);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 30, handleBox.y + 45, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Number(await poolHandle.getAttribute('aria-valuenow'))).toBeGreaterThan(poolWidth);

  await events.getByRole('button', { name: '收起事件栏' }).click();
  const expandEvents = page.getByRole('button', { name: '展开事件栏' });
  await expect(expandEvents).toBeFocused();
  await expandEvents.press('Enter');
  await expect(events.getByRole('button', { name: '收起事件栏' })).toBeFocused();
  await pool.getByRole('button', { name: '收起任务池' }).click();
  const expandPool = pool.getByRole('button', { name: /展开任务池/ });
  await expect(expandPool).toBeFocused();
  await expandPool.press('Enter');

  const search = pool.getByRole('searchbox', { name: '搜索待安排任务' });
  await expect(search).toBeFocused();
  await search.fill('模拟考试 证明题');
  const rows = pool.locator('.ds-pool-item');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator('.ds-pool-item-name')).toHaveAttribute('title', longTitle);
  expect(await rows.first().evaluate((row) => {
    const identity = row.querySelector('.ds-task-identity')?.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return identity && identity.bottom <= box.bottom && identity.right <= box.right && row.scrollWidth <= row.clientWidth + 1;
  })).toBeTruthy();
  await pool.getByRole('button', { name: '清除任务搜索' }).click();
  await expect(rows).toHaveCount(2);

  const slot = page.getByTestId('daily-slot-morning');
  await slot.getByLabel('任务菜单：核对学习资料').focus();
  await slot.getByLabel('任务菜单：核对学习资料').press('Enter');
  await expect(slot.getByRole('menuitem', { name: '移回待排期箱' })).toBeVisible();
  await page.reload();
  await expect(eventHandle).toHaveAttribute('aria-valuenow', String(eventWidth + 16));
  await expect.poll(async () => Number(await poolHandle.getAttribute('aria-valuenow'))).toBeGreaterThan(poolWidth);
});

test('calendar series can move and skip one occurrence, and imported events occupy the schedule', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.goto('/');
  await openCompactEventPanel(page);
  await page.getByRole('button', { name: '新增事件', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: '新增事件' });
  await dialog.getByLabel('事件名称').fill('每周研讨课');
  await dialog.getByRole('combobox', { name: '重复', exact: true }).selectOption('weekly');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  await closeCompactEventPanel(page);

  const goTo = async (date: string) => {
    await page.getByLabel(/^选择日期，按/).fill(date);
    await openCompactEventPanel(page);
  };
  const seriesRow = () => page.getByRole('region', { name: /^(今日|当日)事件$/ })
    .getByRole('button', { name: /每周研讨课/ });
  const editEvent = async () => {
    if (await seriesRow().getAttribute('aria-expanded') !== 'true') await seriesRow().click();
    await page.getByRole('button', { name: '编辑事件', exact: true }).click();
    return page.getByRole('dialog', { name: '编辑事件' });
  };

  await goTo('2026-10-20');
  await expect(page.locator('.ds-day-capacity')).toContainText('占用 1 小时');
  dialog = await editEvent();
  await expect(dialog.getByRole('combobox', { name: '编辑范围' })).toHaveValue('single');
  await dialog.getByLabel('日期', { exact: true }).fill('2026-10-21');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(seriesRow()).toHaveCount(0);
  await closeCompactEventPanel(page);
  await goTo('2026-10-21');
  dialog = await editEvent();
  await dialog.getByRole('button', { name: '跳过本次', exact: true }).click();
  await page.getByRole('button', { name: '跳过', exact: true }).click();
  await expect(seriesRow()).toHaveCount(0);
  await closeCompactEventPanel(page);
  await goTo('2026-10-27');
  await expect(seriesRow()).toBeVisible();

  await page.getByRole('button', { name: '导入外部日历' }).click();
  dialog = page.getByRole('dialog', { name: '导入外部日历' });
  await dialog.getByLabel('日历文件').setInputFiles({
    name: 'external.ics',
    mimeType: 'text/calendar',
    buffer: Buffer.from([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:external-clinic',
      'DTSTART:20261027T100000', 'DTEND:20261027T110000', 'SUMMARY:复诊',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n')),
  });
  await dialog.getByRole('button', { name: '预览导入' }).click();
  await expect(dialog.getByRole('status')).toContainText('找到 1 条固定安排');
  await dialog.getByRole('button', { name: '导入事件' }).click();
  await expect(dialog.getByRole('status')).toContainText('已导入 1 条固定安排');
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.ds-day-capacity')).toContainText('占用 2 小时');
  await page.reload();
  await goTo('2026-10-27');
  await expect(seriesRow()).toBeVisible();
  await expect(page.getByRole('region', { name: '当日事件', exact: true }).getByRole('button', { name: /复诊/ })).toBeVisible();
});

test('an event reminder fires in the app and opens the event', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.goto('/');
  await openCompactEventPanel(page);
  await page.getByRole('button', { name: '新增事件', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新增事件' });
  await dialog.getByLabel('事件名称').fill('课前提醒测试');
  await dialog.getByLabel('开始时间').fill('08:30');
  await dialog.getByRole('combobox', { name: '提醒', exact: true }).selectOption('5');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  await closeCompactEventPanel(page);
  await expect(page.getByRole('status').filter({ hasText: '日程提醒' })).toContainText('课前提醒测试');
  await page.getByRole('button', { name: '查看事件', exact: true }).click();
  await expect(page.getByRole('region', { name: '课前提醒测试详情' })).toBeVisible();
});
