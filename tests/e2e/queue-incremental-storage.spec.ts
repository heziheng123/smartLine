import { expect, test } from '@playwright/test';

test('editing one task writes a small queue delta instead of the whole field', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.tl-dock')).toBeVisible();

  const result = await page.evaluate(async () => {
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const makeTask = (index: number) => ({
      id: `inc-${index}`,
      name: `项目 ${index}`,
      start: '2027-01-01',
      end: '2027-01-02',
      color: '#93c5fd',
      completed: false,
      blocks: [{
        type: 'smart-task',
        id: `inc-block-${index}`,
        header: { title: `块 ${index}`, isCompleted: false, date: '2027-01-01' },
        body: '内容'.repeat(30),
      }],
    });
    const base = Array.from({ length: 500 }, (_, index) => makeTask(index));
    const first = [...base, makeTask(500)];
    await queue.queueWorkspaceFields(
      { tasks: first },
      { tasks: base },
      { bypassSuppression: true, origin: 'user' },
    );

    const puts: Array<{ key: unknown; bytes: number }> = [];
    const originalPut = IDBObjectStore.prototype.put;
    const encoder = new TextEncoder();
    IDBObjectStore.prototype.put = function patchedPut(value: unknown, key?: IDBValidKey) {
      if (this.name === 'workspace_sync_queue') {
        puts.push({
          key,
          bytes: encoder.encode(JSON.stringify(value) ?? 'null').byteLength,
        });
      }
      return key === undefined ? originalPut.call(this, value) : originalPut.call(this, value, key);
    };

    const next = first.map((task) => (
      task.id === 'inc-250' ? { ...task, name: '只改一个任务' } : task
    ));
    const startedAt = performance.now();
    try {
      await queue.queueWorkspaceFields(
        { tasks: next },
        { tasks: first },
        { bypassSuppression: true, origin: 'user' },
      );
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }
    const elapsedMs = performance.now() - startedAt;

    const pending = await queue.readPendingWorkspaceSync();
    const { createScopedStorage } = await import('/src/utils/persistence.ts');
    const { readPendingStorage } = await import('/src/services/workspaceQueueStorageV2.ts');
    const stored = await readPendingStorage(createScopedStorage('workspace_sync_queue'));
    const storedTasks = stored?.fields.tasks as Array<{ id: string; name: string }> | undefined;
    const pendingTasks = pending?.fields.tasks as Array<{ id: string; name: string }> | undefined;
    const fullFieldBytes = encoder.encode(JSON.stringify(next)).byteLength;
    return {
      writtenBytes: puts.reduce((total, entry) => total + entry.bytes, 0),
      putCount: puts.length,
      elapsedMs,
      fullFieldBytes,
      pendingName: pendingTasks?.find((task) => task.id === 'inc-250')?.name,
      storedName: storedTasks?.find((task) => task.id === 'inc-250')?.name,
      storedCount: storedTasks?.length,
    };
  });

  expect(result.pendingName).toBe('只改一个任务');
  expect(result.storedName).toBe('只改一个任务');
  expect(result.storedCount).toBe(501);
  // The edit only writes one delta record plus the small metadata commit.
  expect(result.writtenBytes).toBeLessThan(50 * 1024);
  expect(result.writtenBytes).toBeLessThan(result.fullFieldBytes / 10);
  expect(result.putCount).toBeLessThanOrEqual(3);
  expect(result.elapsedMs).toBeLessThan(250);
});
