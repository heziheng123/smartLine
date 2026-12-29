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
  const examRow = events.getByRole('button', { name: /英语模拟考试/ });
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
  await expect(events.getByText('英语模拟考试', { exact: true })).toBeVisible();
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
  await todayEvents.getByText('英语模拟考试', { exact: true }).click();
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
  await page.getByRole('button', { name: '自动排期' }).click();
  await expect(page.getByTestId('daily-slot-afternoon').getByText('一小时项目任务')).toBeVisible();
  await expect(morning.getByText('一小时项目任务')).toHaveCount(0);
});

test('the phone keeps the date between the schedule summary and drag workspace', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.clock.setFixedTime(new Date('2026-10-13T00:25:00Z'));
  await page.goto('/');
  const schedule = page.locator('#view-daily-schedule');
  await expect(schedule).toBeVisible();
  expect(await schedule.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.getByRole('tablist', { name: '主导航' }).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  const eventTrigger = page.getByRole('button', { name: /^今日事件/ });
  await expect(page.getByRole('region', { name: '今日事件', exact: true })).toBeHidden();
  await openCompactEventPanel(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /事件侧栏/ })).toBeHidden();
  await expect(eventTrigger).toBeFocused();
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
