import { expect, test, type Page } from '@playwright/test';

test.setTimeout(60_000);

async function openHarness(page: Page): Promise<void> {
  await page.route('**/__sync-faults__', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<html><body><div id="probe"></div><script type="module">
      import RefreshRuntime from '/@react-refresh';
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => type => type;
      window.__vite_plugin_react_preamble_installed__ = true;
    </script></body></html>`,
  }));
  await page.goto('/__sync-faults__');
}

test('501 conflicts survive confirmation and an unsupported writer never touches the cloud', async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async () => {
    const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
    const sync = await import('/src/services/workspaceSync.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const { listWorkspaceAlternates } = await import('/src/services/workspaceAlternateHistory.ts');
    const base = Array.from({ length: 501 }, (_, index) => ({
      id: `note-${index}`, name: 'base', date: '2026-10-01', type: 'pin' as const, color: '#111111',
    }));
    const local = base.map((note) => ({ ...note, name: 'local' }));
    const remote = base.map((note) => ({ ...note, name: 'remote' }));
    const cloud: Record<string, unknown> = { tasks: [], groups: [], notes: remote, metadata: { schemaVersion: 13 } };
    let batches = 0;
    const root = {
      toJSON: () => structuredClone(cloud),
      set: (key: string, value: unknown) => { cloud[key] = value; },
      delete: (key: string) => { delete cloud[key]; },
    };
    const room = {
      id: 'many-conflicts', getStatus: () => 'connected', getStorageStatus: () => 'synchronized',
      getStorage: async () => ({ root }), batch: (write: () => void) => { batches += 1; write(); },
    };
    const state = useTimelineStore.getState();
    useTimelineStore.setState({ isHydrated: true, notes: local, tasks: [], groups: [],
      liveblocks: { ...state.liveblocks, room: room as unknown as NonNullable<typeof state.liveblocks.room> } });
    await queue.queueWorkspaceFields({ notes: local }, { notes: base }, { origin: 'user' });
    try { await sync.flushWorkspaceQueue(); } catch { /* this writer must be blocked */ }
    const blocked = { batches, pending: Boolean(await queue.readPendingWorkspaceSync()) };
    cloud.metadata = { schemaVersion: 12 };
    const flushed = await sync.flushWorkspaceQueue();
    return { blocked, conflict: flushed.conflict, pending: Boolean(await queue.readPendingWorkspaceSync()),
      recoverable: (await listWorkspaceAlternates()).length };
  });
  expect(result).toEqual({ blocked: { batches: 0, pending: true }, conflict: true, pending: false, recoverable: 501 });
});

test('restoring one alternate keeps a note added on another device', async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const sync = await import('/src/services/workspaceSync.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const { restoreWorkspaceAlternate } = await import('/src/services/workspaceOfflineQueue.ts');
    const history = await import('/src/services/workspaceAlternateHistory.ts');
    const note = { id: 'note-a', name: 'current', date: '2026-10-01', type: 'pin' as const, color: '#111111' };
    const added = { ...note, id: 'note-b', name: 'added on another device' };
    stores.useTimelineStore.setState({ isHydrated: true, notes: [note], tasks: [], groups: [] });
    stores.useEbbStore.setState({ isHydrated: true });
    stores.useDailyScheduleStore.setState({ isHydrated: true });
    stores.useGraphStore.setState({ isHydrated: true });
    stores.useLifeMapStore.setState({ isHydrated: true });
    const cloud: Record<string, unknown> = { notes: [note, added], tasks: [], groups: [], metadata: { schemaVersion: 12 } };
    const root = {
      toJSON: () => structuredClone(cloud),
      set: (key: string, value: unknown) => { cloud[key] = value; },
      delete: (key: string) => { delete cloud[key]; },
    };
    const room = { id: 'restore-alternate', getStatus: () => 'connected', getStorageStatus: () => 'synchronized',
      getStorage: async () => ({ root }), batch: (write: () => void) => write() };
    const { liveblocks } = stores.useTimelineStore.getState();
    stores.useTimelineStore.setState({ liveblocks: { ...liveblocks, room: room as unknown as NonNullable<typeof liveblocks.room> } });
    const now = new Date().toISOString();
    const alternates = history.buildWorkspaceAlternateRecords({
      version: 1, deviceId: 'local', createdAt: now, updatedAt: now, fields: {},
    }, [{
      path: 'notes[note-a].name', baseValue: 'original', localValue: 'restored', remoteValue: 'current',
      baseHash: 'a', localHash: 'b', remoteHash: 'c', resolution: 'remote-current',
    }]);
    await history.persistWorkspaceAlternates(alternates);
    await restoreWorkspaceAlternate(alternates[0]!.recoveryId);
    await sync.flushWorkspaceQueue();
    return { notes: (cloud.notes as Array<{ name: string }>).map(({ name }) => name),
      queued: Boolean(await queue.readPendingWorkspaceSync()) };
  });
  expect(result).toEqual({ notes: ['restored', 'added on another device'], queued: false });
});

test('a storage acknowledgement delayed past two seconds still completes without losing the queued edit', async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const backupModule = await import('/src/services/workspaceBackup.ts');
    const sync = await import('/src/services/workspaceSync.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const baseNote = { id: 'fault-note', name: 'base', date: '2026-10-01', type: 'pin' as const, color: '#111111' };
    const localNote = { ...baseNote, color: '#222222' };
    stores.useTimelineStore.setState({ isHydrated: true, notes: [localNote] });
    stores.useEbbStore.setState({ isHydrated: true });
    stores.useDailyScheduleStore.setState({ isHydrated: true });
    stores.useGraphStore.setState({ isHydrated: true });
    stores.useLifeMapStore.setState({ isHydrated: true });
    const backup = backupModule.createWorkspaceBackup();
    const rootData: Record<string, unknown> = { ...backup.timeline, ...backup.ebb, ...backup.lifeMap,
      nodes: backup.graph.nodes, schedules: backup.daily.schedules, notes: [baseNote], metadata: { schemaVersion: 12 } };
    let storageReady = false;
    const readyAt = Date.now() + 2300;
    const root = {
      toJSON: () => structuredClone(rootData),
      set(key: string, value: unknown) { rootData[key] = value; },
      delete(key: string) { delete rootData[key]; },
    };
    const room = {
      id: 'fault-ack-delay-room',
      getStatus: () => 'connected',
      getStorageStatus: () => {
        if (!storageReady && Date.now() >= readyAt) storageReady = true;
        return storageReady ? 'synchronized' : 'loading';
      },
      getStorage: async () => ({ root }),
      batch: (callback: () => void) => callback(),
    };
    const state = stores.useTimelineStore.getState();
    stores.useTimelineStore.setState({ liveblocks: { ...state.liveblocks, room: room as unknown as NonNullable<typeof state.liveblocks.room> } });
    await queue.queueWorkspaceFields({ notes: [localNote] }, { notes: [baseNote] }, { origin: 'user' });
    const startedAt = performance.now();
    const outcome = await sync.flushWorkspaceQueue();
    return {
      outcome,
      elapsedMs: performance.now() - startedAt,
      pending: await queue.readPendingWorkspaceSync(),
      notes: rootData.notes,
    };
  });
  expect(result.outcome.conflict).toBe(false);
  expect(result.outcome.skipped).toBeUndefined();
  expect(result.outcome.applied).toBeGreaterThan(0);
  expect(result.elapsedMs).toBeGreaterThanOrEqual(2000);
  expect(result.pending).toBeNull();
  expect(result.notes).toEqual([{ id: 'fault-note', name: 'base', date: '2026-10-01', type: 'pin', color: '#222222' }]);
});

test('edits queued while offline survive a pong timeout during storage acknowledgement and converge after reconnect', async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async () => {
    const stores = await import('/src/testing/workspaceStoreAccess.ts');
    const backupModule = await import('/src/services/workspaceBackup.ts');
    const sync = await import('/src/services/workspaceSync.ts');
    const queue = await import('/src/services/workspaceSyncQueueCore.ts');
    const baseNote = { id: 'fault-note', name: 'base', date: '2026-10-01', type: 'pin' as const, color: '#111111' };
    const localNote = { ...baseNote, color: '#222222' };
    stores.useTimelineStore.setState({ isHydrated: true, notes: [localNote] });
    stores.useEbbStore.setState({ isHydrated: true });
    stores.useDailyScheduleStore.setState({ isHydrated: true });
    stores.useGraphStore.setState({ isHydrated: true });
    stores.useLifeMapStore.setState({ isHydrated: true });
    const backup = backupModule.createWorkspaceBackup();
    const baseRootData: Record<string, unknown> = { ...backup.timeline, ...backup.ebb, ...backup.lifeMap,
      nodes: backup.graph.nodes, schedules: backup.daily.schedules, notes: [baseNote], metadata: { schemaVersion: 12 } };
    let rootData: Record<string, unknown> = structuredClone(baseRootData);
    let status = 'disconnected';
    let storage = 'loading';
    let loseNextAck = false;
    let lost = false;
    const root = {
      toJSON: () => structuredClone(rootData),
      set(key: string, value: unknown) {
        rootData[key] = structuredClone(value);
        if (loseNextAck) {
          loseNextAck = false;
          lost = true;
          storage = 'loading';
          window.setTimeout(() => {
            status = 'disconnected';
            rootData = structuredClone(baseRootData);
          }, 300);
        }
      },
      delete(key: string) { delete rootData[key]; },
    };
    const room = {
      id: 'fault-pong-room',
      getStatus: () => status,
      getStorageStatus: () => storage,
      getStorage: async () => ({ root }),
      batch: (callback: () => void) => callback(),
    };
    const state = stores.useTimelineStore.getState();
    stores.useTimelineStore.setState({ liveblocks: { ...state.liveblocks, room: room as unknown as NonNullable<typeof state.liveblocks.room> } });
    await queue.queueWorkspaceFields({ notes: [localNote] }, { notes: [baseNote] }, { origin: 'user' });

    const offline = await sync.flushWorkspaceQueue();
    const pendingWhileOffline = Boolean(await queue.readPendingWorkspaceSync());

    status = 'connected';
    storage = 'synchronized';
    loseNextAck = true;
    let reconnectFailure = '';
    try { await sync.flushWorkspaceQueue(); } catch (error) { reconnectFailure = error instanceof Error ? error.message : String(error); }
    const pendingAfterTimeout = Boolean(await queue.readPendingWorkspaceSync());
    const remoteAfterRollback = structuredClone(rootData.notes);

    status = 'connected';
    storage = 'synchronized';
    const recovered = await sync.flushWorkspaceQueue();
    return {
      offline,
      pendingWhileOffline,
      lost,
      reconnectFailure,
      pendingAfterTimeout,
      remoteAfterRollback,
      recovered,
      pendingAfterRecovery: await queue.readPendingWorkspaceSync(),
      remoteAfterRecovery: rootData.notes,
    };
  });
  expect(result.offline).toMatchObject({ applied: 0, conflict: false, skipped: true });
  expect(result.pendingWhileOffline).toBe(true);
  expect(result.lost).toBe(true);
  expect(result.reconnectFailure).toContain('连接中断');
  expect(result.pendingAfterTimeout).toBe(true);
  expect(result.remoteAfterRollback).toEqual([{ id: 'fault-note', name: 'base', date: '2026-10-01', type: 'pin', color: '#111111' }]);
  expect(result.recovered.conflict).toBe(false);
  expect(result.recovered.applied).toBeGreaterThan(0);
  expect(result.pendingAfterRecovery).toBeNull();
  expect(result.remoteAfterRecovery).toEqual([{ id: 'fault-note', name: 'base', date: '2026-10-01', type: 'pin', color: '#222222' }]);
});

test('slow IndexedDB queue writes keep every rapid edit in order without conflicts', async ({ page }) => {
  await openHarness(page);
  const result = await page.evaluate(async () => {
    const originalPut = IDBObjectStore.prototype.put;
    const delayMs = 20;
    let delayedPuts = 0;
    // Simulate a slow disk by spending time inside each put to the queue store.
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.name === 'workspace_sync_queue') {
        delayedPuts += 1;
        const until = performance.now() + delayMs;
        while (performance.now() < until) { /* deliberately slow write */ }
      }
      return key === undefined ? originalPut.call(this, value) : originalPut.call(this, value, key);
    };
    try {
      const queue = await import('/src/services/workspaceSyncQueueCore.ts');
      const startedAt = performance.now();
      let list: Array<{ id: string; name: string; blocks: unknown[] }> = [];
      const calls: Promise<void>[] = [];
      for (let index = 0; index < 4; index += 1) {
        list = [...list, { id: `slow-task-${index}`, name: `edit-${index}`, blocks: [] }];
        calls.push(queue.queueWorkspaceFields({ tasks: list }, { tasks: [] }, { origin: 'user', bypassSuppression: true }));
      }
      await Promise.all(calls);
      const elapsedMs = performance.now() - startedAt;
      const pending = await queue.readPendingWorkspaceSync();
      const conflicts = await queue.listWorkspaceConflicts();
      return { elapsedMs, delayedPuts, tasks: pending?.fields.tasks, conflicts };
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }
  });
  expect(result.delayedPuts).toBeGreaterThanOrEqual(6);
  expect(result.elapsedMs).toBeGreaterThanOrEqual(100);
  expect(result.conflicts).toEqual([]);
  expect(result.tasks).toEqual([
    { id: 'slow-task-0', name: 'edit-0', blocks: [] },
    { id: 'slow-task-1', name: 'edit-1', blocks: [] },
    { id: 'slow-task-2', name: 'edit-2', blocks: [] },
    { id: 'slow-task-3', name: 'edit-3', blocks: [] },
  ]);
});
