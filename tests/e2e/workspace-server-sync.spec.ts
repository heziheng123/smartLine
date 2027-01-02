import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { createSessionCookie } from '../../functions/_lib/session';
import { onRequestGet, onRequestPut } from '../../functions/api/workspace-sync/[room]';
import { readWorkspaceCloudRevision, writeWorkspaceCloudRevision } from '../../functions/_lib/workspaceSyncStore';
import { createWhiteboardD1 } from '../fixtures/whiteboard-d1';

test('two devices retry a stale server commit and both independent task edits survive', async ({ browser, baseURL }) => {
  const { db, sqlite } = createWhiteboardD1((database) => database.exec(
    readFileSync(new URL('../../migrations/0004_workspace_sync.sql', import.meta.url), 'utf8'),
  ));
  const scope = { owner: '12345', room: 'workspace-gh_12345-audit' };
  const env = {
    SMARTLINE_SESSION_SECRET: 'workspace-browser-transaction-session-secret',
    WORKSPACE_SYNC_DB: db,
    WORKSPACE_SYNC_ROOMS: scope.room,
  };
  const cookie = (await createSessionCookie(scope.owner, 'tester', env)).split(';')[0]!;
  const task = { id: 'shared-task', name: 'Base task', start: '2026-10-01', end: '2026-10-01', color: '#111111', completed: false, blocks: [] };
  const metadata = { schemaVersion: 12, minimumWriterSchemaVersion: 12, writerProtocolVersion: 1 };
  await writeWorkspaceCloudRevision(db, scope, 0, crypto.randomUUID(), 'seed', { tasks: [task], groups: [], metadata });
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const statuses: number[] = [];
  let arriving = 0;
  let release: () => void = () => undefined;
  const bothArrived = new Promise<void>((resolve) => { release = resolve; });
  try {
    await Promise.all(contexts.map(async (context) => {
      await context.routeWebSocket(/liveblocks/i, (socket) => socket.close());
      await context.route('**/__workspace-server-test__', (route) => route.fulfill({
        contentType: 'text/html',
        body: `<script type="module">
          import RefreshRuntime from '/@react-refresh';
          RefreshRuntime.injectIntoGlobalHook(window);
          window.$RefreshReg$ = () => {};
          window.$RefreshSig$ = () => type => type;
          window.__vite_plugin_react_preamble_installed__ = true;
        </script>`,
      }));
      await context.route('**/api/workspace-sync/*', async (route) => {
        const intercepted = route.request();
        const method = intercepted.method();
        const body = intercepted.postData() ?? undefined;
        if (method === 'PUT' && body && (JSON.parse(body) as { revision?: number }).revision === 1) {
          arriving += 1;
          if (arriving === 2) release();
          await bothArrived;
        }
        const headers = new Headers(intercepted.headers());
        headers.set('Cookie', cookie);
        headers.set('Origin', new URL(intercepted.url()).origin);
        const response = await (method === 'PUT' ? onRequestPut : onRequestGet)({
          env,
          params: { room: scope.room },
          request: new Request(intercepted.url(), {
            method,
            headers,
            body,
          }),
        });
        if (method === 'PUT') statuses.push(response.status);
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
      });
    }));
    const pages = await Promise.all(contexts.map((context) => context.newPage()));
    await Promise.all(pages.map(async (page) => {
      await page.goto(`${baseURL}/__workspace-server-test__`);
      await page.evaluate(async ({ room, task }) => {
        const stores = await import('/src/testing/workspaceStoreAccess.ts');
        const sync = await import('/src/services/workspaceSync.ts');
        const { setWorkspaceServerAccount } = await import('/src/services/workspaceServerRoom.ts');
        setWorkspaceServerAccount('gh_12345');
        localStorage.setItem('smart-line-sync-architecture-v1', JSON.stringify({
          architecture: 'unified', roomCode: 'audit', unifiedRoomId: room, serverManaged: true,
        }));
        stores.useTimelineStore.setState({ isHydrated: true, tasks: [task], groups: [] });
        stores.useEbbStore.setState({ isHydrated: true });
        stores.useDailyScheduleStore.setState({ isHydrated: true });
        stores.useGraphStore.setState({ isHydrated: true });
        stores.useLifeMapStore.setState({ isHydrated: true });
        await sync.connectUnifiedWorkspace('audit', room);
      }, { room: scope.room, task });
    }));
    await Promise.all(pages.map((page, index) => page.evaluate(async ({ task, index }) => {
      const queue = await import('/src/services/workspaceSyncQueueCore.ts');
      const sync = await import('/src/services/workspaceSync.ts');
      const edited = index === 0 ? { ...task, name: 'Device A' } : { ...task, color: '#222222' };
      await queue.queueWorkspaceFields({ tasks: [edited] }, { tasks: [task] }, { origin: 'user' });
      try { await sync.flushWorkspaceQueue(); } catch { /* the losing revision is retried */ }
    }, { task, index })));
    expect(statuses).toContain(409);
    await expect.poll(async () => (await readWorkspaceCloudRevision(db, scope))?.root.tasks).toEqual([
      { ...task, name: 'Device A', color: '#222222' },
    ]);
    await Promise.all(pages.map((page) => expect.poll(() => page.evaluate(async () => {
      const { readPendingWorkspaceSync } = await import('/src/services/workspaceSyncQueueCore.ts');
      const { useTimelineStore } = await import('/src/testing/workspaceStoreAccess.ts');
      const current = useTimelineStore.getState().tasks[0];
      return { pending: Boolean(await readPendingWorkspaceSync()), name: current?.name, color: current?.color };
    })).toEqual({ pending: false, name: 'Device A', color: '#222222' })));
  } finally {
    release();
    await Promise.all(contexts.map((context) => context.close()));
    sqlite.close();
  }
});
