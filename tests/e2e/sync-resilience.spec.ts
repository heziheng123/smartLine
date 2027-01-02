import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';

test.setTimeout(60_000);

async function waitForApp(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('.tl-dock')).toBeVisible({ timeout: 30_000 });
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
  // Let the post-hydration queue and cross-tab effects attach their listeners.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('healthy foreground resume reuses the unified rooms instead of entering them again', async ({ page }) => {
  await waitForApp(page);

  const result = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const sync = await import('/src/services/workspaceSync.ts');
    const roomId = 'workspace-resume-fast-path';
    let enterCount = 0;
    const room = {
      id: roomId,
      getStatus: () => 'connected',
      getStorageStatus: () => 'synchronized',
      reconnect: () => undefined,
    };
    localStorage.setItem('smart-line-sync-architecture-v1', JSON.stringify({
      architecture: 'unified', roomCode: 'resume-fast-path', unifiedRoomId: roomId,
    }));
    for (const store of [
      stores.useTimelineStore,
      stores.useEbbStore,
      stores.useDailyScheduleStore,
      stores.useGraphStore,
      stores.useLifeMapStore,
    ]) {
      const current = store.getState();
      (store as unknown as typeof stores.useTimelineStore).setState({
        syncEnabled: true,
        syncRoomCode: 'resume-fast-path',
        syncStatus: 'connected',
        liveblocks: {
          ...current.liveblocks,
          room: room as unknown as NonNullable<typeof current.liveblocks.room>,
          status: 'connected',
          isStorageLoading: false,
          enterRoom: () => { enterCount += 1; return () => {}; },
        },
      });
    }
    const resumed = await sync.resumeConfiguredWorkspace('resume-owner');
    return { enterCount, roomId: resumed?.roomId };
  });

  expect(result).toEqual({ enterCount: 0, roomId: 'workspace-resume-fast-path' });
});

test('a local save waiting more than two seconds shows its cloud-confirmation delay', async ({ page }) => {
  await waitForApp(page);

  await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const queue = await import('/src/services/workspaceOfflineQueue.ts');
    for (const store of [
      stores.useTimelineStore,
      stores.useEbbStore,
      stores.useDailyScheduleStore,
      stores.useGraphStore,
      stores.useLifeMapStore,
    ]) {
      (store as unknown as typeof stores.useTimelineStore).setState({ syncEnabled: true, syncStatus: 'connected' });
    }
    await queue.queueWorkspaceFields({ tasks: [] }, { tasks: [] }, { origin: 'user' });
  });

  const indicator = page.locator('[data-sync-state="pending"]').first();
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveAttribute('title', /本地已保存，等待云端确认/);
  await expect.poll(() => indicator.getAttribute('title')).toMatch(/已等待 [2-9]\d* 秒/);
  await expect(indicator.locator('.workspace-sync-status__badge')).toHaveText(/[2-9]\d*秒/);
});

test('a cached sync indicator refreshes when its workspace becomes visible again', async ({ page }) => {
  await waitForApp(page);
  await page.getByTitle('项目规划').click();
  const indicator = page.locator('#view-timeline .workspace-sync-status');
  await expect(indicator).toBeVisible();
  await page.getByTitle('艾宾浩斯复习').click();
  await expect(indicator).toBeHidden();
  await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const queue = await import('/src/services/workspaceOfflineQueue.ts');
    for (const store of [stores.useTimelineStore, stores.useEbbStore, stores.useDailyScheduleStore, stores.useGraphStore, stores.useLifeMapStore]) {
      (store as unknown as typeof stores.useTimelineStore).setState({ syncEnabled: true, syncStatus: 'connected' });
    }
    await queue.queueWorkspaceFields({ tasks: [] }, { tasks: [] }, { origin: 'user' });
  });
  await page.getByTitle('项目规划').click();
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveAttribute('data-sync-state', 'pending');
});

test('workspace hashing in the browser preserves canonical cross-device values', async ({ page }) => {
  await waitForApp(page);
  const hashes = await page.evaluate(async () => {
    const { hashWorkspaceValue } = await import('/src/services/workspaceSyncCore.ts');
    return Promise.all([
      hashWorkspaceValue({ z: 1, a: [{ b: 2, a: 3 }] }),
      hashWorkspaceValue({ a: [{ a: 3, b: 2 }], z: 1 }),
    ]);
  });
  const expected = createHash('sha256').update('{"a":[{"a":3,"b":2}],"z":1}').digest('hex');
  expect(hashes).toEqual([expected, expected]);
});

test('edits made while first connection is being inspected enter the durable queue', async ({ page }) => {
  await waitForApp(page);

  await page.evaluate(async () => {
    localStorage.removeItem('smart-line-sync-architecture-v1');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    queue.setWorkspaceConnectionMutationCapture(true);
    try {
      useTimelineStore.getState().addLifeStage({
        id: 'connection-window-stage',
        name: '连接期间编辑',
        start: '2026-08-12',
        end: '2026-08-12',
      });
    } finally {
      queue.setWorkspaceConnectionMutationCapture(false);
    }
  });

  await expect.poll(() => page.evaluate(async () => {
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const pending = await queue.readPendingWorkspaceSync();
    const stages = pending?.fields.lifeStages as Array<{ id?: string }> | undefined;
    return stages?.some((stage) => stage.id === 'connection-window-stage') ?? false;
  })).toBe(true);
});

test('a follower tab receives cloud-hydrated fields forwarded by the leader tab', async ({ context }) => {
  const [leader, follower] = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all([waitForApp(leader), waitForApp(follower)]);

  await leader.evaluate(async () => {
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    queue.broadcastWorkspaceFields({
      lifeStages: [{
        id: 'remote-forwarded-stage',
        name: '另一设备更新',
        start: '2026-08-12',
        end: '2026-08-12',
      }],
    });
  });

  await expect.poll(() => follower.evaluate(async () => {
    const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    return useTimelineStore.getState().lifeStages.some((stage) => stage.id === 'remote-forwarded-stage');
  })).toBe(true);
});

test('tabs without Web Locks serialize simultaneous offline queue writes', async ({ context }) => {
  const disableWebLocks = () => {
    try {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    } catch { /* older WebKit already has no Web Locks API */ }
  };
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all([first.addInitScript(disableWebLocks), second.addInitScript(disableWebLocks)]);
  await Promise.all([waitForApp(first), waitForApp(second)]);

  await Promise.all([
    first.evaluate(async () => {
      const queue = await import('/src/services/workspaceSyncQueueCore.ts');
      await queue.queueWorkspaceFields(
        { tasks: [{ id: 'fallback-lock-task', name: '来自标签页 A' }] },
        { tasks: [] },
        { bypassSuppression: true, origin: 'user' },
      );
    }),
    second.evaluate(async () => {
      const queue = await import('/src/services/workspaceSyncQueueCore.ts');
      await queue.queueWorkspaceFields(
        { nodes: [{ id: 'fallback-lock-node', title: '来自标签页 B' }] },
        { nodes: [] },
        { bypassSuppression: true, origin: 'user' },
      );
    }),
  ]);

  await expect.poll(() => first.evaluate(async () => {
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const pending = await queue.readPendingWorkspaceSync();
    return Object.keys(pending?.fields ?? {}).sort();
  })).toEqual(['nodes', 'tasks']);
});

test('restoring an old conflict keeps selected entities mergeable with newer cloud data', async ({ page }) => {
  await waitForApp(page);

  const result = await page.evaluate(async () => {
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const recovery = await import('/src/services/workspaceOfflineQueue.ts');
    await queue.queueWorkspaceFields(
      {
        tasks: [{ id: 'recovered-task', name: '保留本机任务' }],
        nodes: [{ id: 'unselected-node', title: '暂不处理' }],
      },
      { tasks: [], nodes: [] },
      { bypassSuppression: true, origin: 'user' },
    );
    const pending = await queue.readPendingWorkspaceSync();
    if (!pending) throw new Error('测试冲突队列创建失败');
    await queue.preserveWorkspaceConflict(
      pending,
      '2026-08-12T00:00:00.000Z',
      { tasks: [], nodes: [] },
      ['tasks', 'nodes'],
    );
    const conflict = (await queue.listWorkspaceConflicts())[0];
    await recovery.restoreWorkspaceConflictFields(conflict.id, ['tasks']);
    const restored = await queue.readPendingWorkspaceSync();
    const remaining = await queue.listWorkspaceConflicts();
    return {
      pendingKeys: Object.keys(restored?.fields ?? {}).sort(),
      forceFields: restored?.forceFields?.slice().sort() ?? [],
      remainingKeys: Object.keys(remaining[0]?.pending.fields ?? {}).sort(),
    };
  });

  expect(result).toEqual({
    pendingKeys: ['nodes', 'tasks'],
    forceFields: [],
    remainingKeys: ['nodes'],
  });
});

test('ordinary UI reports active conflicts and archives resolved recovery copies', async ({ page }) => {
  await waitForApp(page);

  const before = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const currentTasks = stores.useTimelineStore.getState().tasks;
    const roomCode = 'historical-conflict-room';
    const roomId = `workspace-owner-${roomCode}`;

    localStorage.setItem('smart-line-sync-architecture-v1', JSON.stringify({
      architecture: 'unified',
      roomCode,
      unifiedRoomId: roomId,
    }));
    for (const store of [
      stores.useTimelineStore,
      stores.useEbbStore,
      stores.useDailyScheduleStore,
      stores.useGraphStore,
      stores.useLifeMapStore,
    ]) {
      (store as unknown as typeof stores.useTimelineStore).setState({ syncEnabled: true, syncStatus: 'connected', syncRoomCode: roomCode });
    }

    await queue.queueWorkspaceFields(
      { tasks: [{ id: 'old-recovery-task', name: '旧恢复副本' }] },
      { tasks: currentTasks },
      { bypassSuppression: true, origin: 'user' },
    );
    const pending = await queue.readPendingWorkspaceSync();
    if (!pending) throw new Error('测试冲突队列创建失败');
    await queue.preserveWorkspaceConflict(pending, '2026-08-12T11:20:00.000Z', { tasks: [] }, ['tasks']);
    localStorage.setItem('smart-line-sync-last-connected', JSON.stringify({
      workspace: '2099-08-12T14:58:23.000Z',
      workspaceRoomId: roomId,
    }));
    window.dispatchEvent(new CustomEvent('smartline:workspace-verified'));
    window.dispatchEvent(new CustomEvent(queue.WORKSPACE_QUEUE_EVENT));
    return JSON.stringify(currentTasks);
  });

  await expect(page.locator('.workspace-sync-status')).toHaveAttribute('data-sync-state', 'needs-action');
  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await expect(dialog.getByText(/冲突待处理 1/)).toBeVisible();
  await expect(dialog.getByRole('region', { name: '当前同步冲突' })).toHaveCount(0);
  await expect(dialog.getByRole('region', { name: '历史恢复副本' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '查看处理' }).click();
  const activeConflict = dialog.getByRole('region', { name: '当前同步冲突' });
  await expect(activeConflict).toBeVisible();
  await activeConflict.getByRole('button', { name: '从旧副本找回数据' }).click();
  await expect(dialog.getByRole('region', { name: '选择恢复数据' }).getByRole('checkbox')).toHaveCount(1);
  await dialog.getByRole('region', { name: '选择恢复数据' }).getByRole('button', { name: '取消' }).click();
  await expect(dialog.getByRole('region', { name: '选择恢复数据' })).toHaveCount(0);

  await page.evaluate(async () => {
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const active = (await queue.listWorkspaceConflicts()).find((item) => item.status !== 'resolved');
    if (!active) throw new Error('测试活动冲突不存在');
    await queue.markWorkspaceConflictResolved(active.id, 'current');
    window.dispatchEvent(new CustomEvent(queue.WORKSPACE_QUEUE_EVENT));
  });
  await expect(dialog.getByText(/历史副本归档（1）/)).toBeVisible();
  const recovery = dialog.getByRole('region', { name: '历史副本归档' });
  await expect(recovery).toBeVisible();
  await recovery.locator('summary').click();
  await expect(recovery).toContainText('不能代替完整恢复点');
  await expect(recovery.getByRole('checkbox')).toHaveCount(0);
  await expect(recovery.getByRole('button', { name: '查看可恢复数据' })).toHaveCount(0);
  await expect(recovery.getByRole('button', { name: '删除此副本' })).toBeVisible();
  await expect(recovery.getByRole('button', { name: '导出全部副本' })).toBeVisible();
  await expect(recovery.getByRole('button', { name: '清理全部历史副本' })).toBeVisible();
  await expect(dialog.getByRole('region', { name: '时间点恢复' })).toBeVisible();
  await expect(page.locator('.workspace-sync-status')).toHaveAttribute('data-sync-state', 'pending');

  const after = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const pending = await queue.readPendingWorkspaceSync();
    return {
      tasks: JSON.stringify(stores.useTimelineStore.getState().tasks),
      pendingFields: Object.keys(pending?.fields ?? {}),
      pendingOrigin: pending?.origin,
      conflictCount: (await queue.listWorkspaceConflicts()).length,
    };
  });
  expect(after).toEqual({
    tasks: before,
    pendingFields: ['tasks'],
    pendingOrigin: 'user',
    conflictCount: 1,
  });
});

test('recovering an old field creates a complete snapshot before replacing current data', async ({ page }) => {
  await waitForApp(page);

  const result = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const recovery = await import('/src/services/workspaceOfflineQueue.ts');
    const backups = await import('/src/services/workspaceBackup.ts');
    const currentTasks = stores.useTimelineStore.getState().tasks;
    await queue.queueWorkspaceFields(
      { tasks: [{ id: 'old-recovery-task', name: '需要找回的旧任务' }] },
      { tasks: currentTasks },
      { bypassSuppression: true, origin: 'user' },
    );
    const pending = await queue.readPendingWorkspaceSync();
    if (!pending) throw new Error('测试冲突队列创建失败');
    await queue.preserveWorkspaceConflict(pending, '2026-08-12T11:20:00.000Z', { tasks: [] }, ['tasks']);
    const conflict = (await queue.listWorkspaceConflicts())[0];
    await recovery.restoreWorkspaceConflictFields(conflict.id, ['tasks']);
    const snapshot = (await backups.listLocalSnapshots())[0];
    await backups.restoreLocalSnapshot(snapshot);
    return {
      reason: snapshot.reason,
      restoredCurrentTasks: JSON.stringify(stores.useTimelineStore.getState().tasks),
      expectedCurrentTasks: JSON.stringify(currentTasks),
    };
  });

  expect(result.reason).toContain('恢复冲突副本前');
  expect(result.restoredCurrentTasks).toBe(result.expectedCurrentTasks);
});

test('time-point restore puts the whole workspace back to an earlier point', async ({ page }) => {
  await waitForApp(page);

  await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const backup = await import('/src/services/workspaceBackup.ts');
    const note = { id: 'timepoint-note', name: '时间点之前的内容', date: '2026-09-27', type: 'pin' as const, color: '#111111' };
    stores.useTimelineStore.setState({ isHydrated: true });
    stores.useEbbStore.setState({ isHydrated: true });
    stores.useDailyScheduleStore.setState({ isHydrated: true });
    stores.useGraphStore.setState({ isHydrated: true });
    stores.useLifeMapStore.setState({ isHydrated: true });
    stores.useTimelineStore.setState({ notes: [note] });
    await backup.createLocalSnapshot('手动恢复点');
    stores.useTimelineStore.setState({ notes: [] });
  });

  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  const points = dialog.getByRole('region', { name: '时间点恢复' });
  await expect(points).toContainText('手动保存');
  await points.getByRole('button', { name: '恢复到此时间点' }).first().click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('恢复预览');
  await confirm.getByRole('button', { name: '确认恢复' }).click();
  await expect(dialog.getByRole('status')).toContainText('已恢复');
  const notes = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    return stores.useTimelineStore.getState().notes.map((item) => item.name);
  });
  expect(notes).toContain('时间点之前的内容');
});

test('an alternate version from an automatic merge can be restored on its own', async ({ page }) => {
  await waitForApp(page);
  await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const history = await import('/src/services/workspaceAlternateHistory.ts');
    stores.useTimelineStore.setState({ isHydrated: true });
    stores.useTimelineStore.setState({
      tasks: [{ id: 'alt-task', name: '云端新名字', start: '2026-10-01', end: '2026-10-01', blocks: [] }],
    });
    await history.persistWorkspaceAlternates([{
      recoveryId: 'alt-e2e-1',
      source: 'schema8-auto-resolution',
      field: 'tasks',
      entityId: 'alt-task',
      path: 'tasks[alt-task].name',
      baseValue: '最初名字',
      localValue: '本地旧名字',
      remoteValue: '云端新名字',
      baseHash: 'base', localHash: 'local', remoteHash: 'remote',
      localWriteId: 'write-1',
      deviceId: 'device-e2e',
      createdAt: new Date().toISOString(),
      resolvedAt: new Date().toISOString(),
      resolution: 'remote-current',
    }]);
  });

  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  const alternates = dialog.getByRole('region', { name: '被覆盖的本地修改' });
  await expect(alternates).toBeVisible();
  await alternates.locator('summary').click();
  await expect(alternates).toContainText('本地旧名字');
  await alternates.getByRole('button', { name: '找回这条' }).click();
  await expect(dialog.getByRole('status')).toContainText('已找回这条本地修改');
  await expect(alternates).toHaveCount(0);
  const restoredName = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    return stores.useTimelineStore.getState().tasks.find((task) => task.id === 'alt-task')?.name;
  });
  expect(restoredName).toBe('本地旧名字');
});

test('a recovery point can be exported as a backup file', async ({ page }) => {
  await waitForApp(page);
  await page.evaluate(async () => {
    const backup = await import('/src/services/workspaceBackup.ts');
    await backup.createLocalSnapshot('手动恢复点');
  });
  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  const points = dialog.getByRole('region', { name: '时间点恢复' });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    points.getByRole('button', { name: '导出' }).first().click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^smart-line-workspace-.*\.json$/);
  await expect(dialog.getByRole('status')).toContainText('已导出该恢复点');
});

test('the automatic recovery point interval can be configured in the time point panel', async ({ page }) => {
  await waitForApp(page);
  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  const points = dialog.getByRole('region', { name: '时间点恢复' });
  const input = points.getByLabel('自动保存间隔');
  await expect(input).toHaveValue('6');
  await expect(points.getByLabel('间隔单位')).toHaveValue('hour');

  await input.fill('1');
  await points.getByLabel('间隔单位').selectOption('minute');
  await points.getByRole('button', { name: '保存间隔' }).click();
  await expect(points.getByRole('alert')).toContainText('最短');

  await input.fill('30');
  await points.getByRole('button', { name: '保存间隔' }).click();
  await expect(points).toContainText('已保存：每 30 分钟');
  expect(await page.evaluate(() => localStorage.getItem('smart-line-auto-snapshot-interval-minutes'))).toBe('30');

  await waitForApp(page);
  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const reopened = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(reopened).toBeVisible({ timeout: 30_000 });
  const reopenedPoints = reopened.getByRole('region', { name: '时间点恢复' });
  await expect(reopenedPoints.getByLabel('自动保存间隔')).toHaveValue('30');
  await expect(reopenedPoints.getByLabel('间隔单位')).toHaveValue('minute');

  // A remote interval update (another device) refreshes the editor fields too.
  await page.evaluate(() => {
    localStorage.setItem('smart-line-auto-snapshot-interval-minutes', '120');
    window.dispatchEvent(new CustomEvent('smart-line-auto-snapshot-settings-changed'));
  });
  await expect(reopenedPoints.getByLabel('自动保存间隔')).toHaveValue('2');
  await expect(reopenedPoints.getByLabel('间隔单位')).toHaveValue('hour');
});

test('a locally applied timeline repair remains uploadable after reload', async ({ page }) => {
  await waitForApp(page);

  const repairId = await page.evaluate(async () => {
    const backups = await import('/src/services/workspaceBackup.ts');
    const repairs = await import('/src/services/workspaceTimelineRepair.ts');
    const backup = backups.createWorkspaceBackup();
    backup.timeline.tasks = [{
      id: 'repair-retry-task',
      name: 'repair retry task',
      start: '2026-09-03',
      end: '2026-09-03',
      blocks: [{ type: 'text', id: '', content: 'must survive reload' }],
    }] as unknown as typeof backup.timeline.tasks;
    backup.timeline.groups = [];
    const prepared = await repairs.prepareTimelineBlocksRepair({
      workspaceId: 'workspace-repair-retry',
      local: backup,
      remoteRoot: { tasks: backup.timeline.tasks, groups: backup.timeline.groups },
    });
    await repairs.executePreparedTimelineBlocksRepair(backup, prepared);
    const uploads = await repairs.listPendingTimelineBlocksRepairUploads();
    if (!uploads.some((upload) => upload.repairId === prepared.plan.repairId)) {
      throw new Error('repair upload was not persisted');
    }
    return prepared.plan.repairId;
  });

  await page.reload();
  await expect(page.locator('.tl-dock')).toBeVisible();
  await expect.poll(() => page.evaluate(async (expectedRepairId) => {
    const repairs = await import('/src/services/workspaceTimelineRepair.ts');
    const uploads = await repairs.listPendingTimelineBlocksRepairUploads();
    return uploads.some((upload) => upload.repairId === expectedRepairId);
  }, repairId)).toBe(true);
});

test('a recovery point can be deleted from the time point panel', async ({ page }) => {
  await waitForApp(page);
  await page.evaluate(async () => {
    const backup = await import('/src/services/workspaceBackup.ts');
    await backup.createLocalSnapshot('手动恢复点');
  });
  await page.getByRole('button', { name: /打开同步与备份/ }).click();
  const dialog = page.getByRole('dialog', { name: '云同步与完整备份' });
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  const points = dialog.getByRole('region', { name: '时间点恢复' });
  const manual = points.locator('.tl-timepoint').filter({ hasText: '手动保存' }).first();
  await expect(manual).toBeVisible();
  await manual.getByRole('button', { name: '删除' }).click();
  const confirm = page.getByRole('alertdialog');
  await confirm.getByRole('button', { name: '确认删除' }).click();
  await expect(points.locator('.tl-timepoint').filter({ hasText: '手动保存' })).toHaveCount(0);
  await expect(dialog.getByRole('status')).toContainText('已删除该恢复点');
});
