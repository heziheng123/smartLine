import assert from 'node:assert/strict';
import test from 'node:test';

class MemoryStorage {
  private items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(key: string) { return this.items.get(key) ?? null; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  removeItem(key: string) { this.items.delete(key); }
  setItem(key: string, value: string) { this.items.set(key, String(value)); }
}

function installBrowserStubs(): MemoryStorage {
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: { onLine: true, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36' },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true; },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'document', {
    value: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    configurable: true,
  });
  return storage;
}

// App modules must be imported after the browser stubs exist: localforage
// picks its storage driver when the module is first evaluated.
const storage = installBrowserStubs();
const { createLocalSnapshot, getLocalSnapshot, workspaceSnapshotFingerprint } = await import('../../src/services/workspaceBackup.ts');
const {
  deleteWorkspaceRecoveryPoint,
  listWorkspaceRecoveryPoints,
  pullCloudAutoSnapshotInterval,
  pushCloudAutoSnapshotInterval,
  startWorkspacePointCloudSync,
} = await import('../../src/services/workspacePoints.ts');
const { saveAutoSnapshotIntervalMinutes } = await import('../../src/services/workspaceSnapshotSettings.ts');
const {
  useDailyScheduleStore,
  useEbbStore,
  useGraphStore,
  useLifeMapStore,
  useTimelineStore,
} = await import('../../src/testing/workspaceStoreAccess.ts');

useTimelineStore.setState({ isHydrated: true });
useEbbStore.setState({ isHydrated: true });
useDailyScheduleStore.setState({ isHydrated: true });
useGraphStore.setState({ isHydrated: true });
useLifeMapStore.setState({ isHydrated: true });

function installFakeCloud() {
  const points = new Map<string, { meta: Record<string, unknown>; chunks: Record<string, unknown> }>();
  const state = { settings: null as number | null, failList: false, failSettings: false };
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'https://smartline.example');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/api/workspace-points') {
      if (state.failList) return new Response(JSON.stringify({ error: 'R2 storage is not configured.' }), { status: 503 });
      return Response.json({ points: [...points.values()].map((entry) => entry.meta) });
    }
    if (url.pathname.startsWith('/api/workspace-points/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/workspace-points/'.length));
      if (method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { meta: Record<string, unknown>; chunks: Record<string, unknown> };
        const existing = points.get(id);
        if (existing) {
          return existing.meta.fingerprint === body.meta.fingerprint
            ? Response.json({ ok: true, duplicated: true, meta: existing.meta })
            : new Response(JSON.stringify({ error: 'Workspace recovery point already exists with different content.' }), { status: 409 });
        }
        const twin = [...points.values()].find((entry) => entry.meta.fingerprint === body.meta.fingerprint);
        if (twin) return Response.json({ ok: true, duplicated: true, meta: twin.meta });
        points.set(id, { meta: body.meta, chunks: body.chunks });
        return Response.json({ ok: true, meta: body.meta });
      }
      if (method === 'GET') {
        const entry = points.get(id);
        if (!entry) return new Response(JSON.stringify({ error: 'Workspace recovery point not found.' }), { status: 404 });
        return Response.json({ version: 1, meta: entry.meta, chunks: entry.chunks });
      }
      if (method === 'DELETE') {
        points.delete(id);
        return Response.json({ ok: true });
      }
    }
    if (url.pathname === '/api/workspace-settings') {
      if (method === 'GET') {
        if (state.failSettings) return new Response(JSON.stringify({ error: 'temporarily unavailable' }), { status: 503 });
        return Response.json({ autoSnapshotIntervalMinutes: state.settings });
      }
      if (method === 'PUT') {
        if (state.failSettings) return new Response(JSON.stringify({ error: 'temporarily unavailable' }), { status: 503 });
        const body = JSON.parse(String(init?.body)) as { autoSnapshotIntervalMinutes: number };
        state.settings = body.autoSnapshotIntervalMinutes;
        return Response.json({ ok: true, autoSnapshotIntervalMinutes: state.settings });
      }
    }
    return new Response(JSON.stringify({ error: 'not mocked' }), { status: 404 });
  };
  return { points, state, fetchImpl };
}

function outboxEmpty(): boolean {
  const raw = localStorage.getItem('smart-line-workspace-point-outbox-v1:gh_12345');
  if (!raw) return true;
  const parsed = JSON.parse(raw) as { uploads?: string[]; deletes?: string[] };
  return (parsed.uploads?.length ?? 0) === 0 && (parsed.deletes?.length ?? 0) === 0;
}

async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 6000): Promise<NonNullable<T>> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('client recovery point flow: local list, cloud upload, delete and offline fallback', async () => {
  storage.clear();
  const cloud = installFakeCloud();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = cloud.fetchImpl as typeof fetch;
  cloud.state.settings = 45;

  const local = await listWorkspaceRecoveryPoints({ remote: false });
  assert.equal(local.mode, 'local');
  assert.deepEqual(local.points, []);

  const stop = startWorkspacePointCloudSync('gh_12345');
  try {
    const snapshot = await createLocalSnapshot('手动恢复点');
    const fingerprint = workspaceSnapshotFingerprint(snapshot.chunks);
    assert.ok(fingerprint.length > 0);

    await waitFor(() => cloud.points.size === 1 && outboxEmpty());
    const stored = cloud.points.get(snapshot.id);
    assert.ok(stored);
    assert.equal(stored.meta.reason, '手动恢复点');
    assert.equal(stored.meta.kind, 'manual');
    assert.equal(stored.meta.deviceName, 'Chrome · Windows');
    assert.equal(stored.meta.fingerprint, fingerprint);
    assert.ok(Object.keys(stored.chunks).length > 0);

    const remote = await waitFor(async () => {
      const result = await listWorkspaceRecoveryPoints({ remote: true });
      return result.mode === 'cloud' && result.points[0]?.syncState === 'synced' ? result : null;
    });
    assert.equal(remote.points.length, 1);
    assert.equal(remote.points[0]?.kind, 'manual');
    assert.equal(remote.points[0]?.reason, '手动恢复点');
    // The uploaded local copy is marked as a mirror so it is not queued again.
    assert.equal((await getLocalSnapshot(snapshot.id))?.mirrored, true);

    // An identical snapshot created again is deduplicated against the cloud copy.
    const duplicate = await createLocalSnapshot('手动恢复点');
    assert.notEqual(duplicate.id, snapshot.id);
    await waitFor(async () => outboxEmpty() && (await getLocalSnapshot(duplicate.id))?.localOriginal === true);
    assert.equal(cloud.points.size, 1);

    // Deleting removes it locally, on the server and from the shared list.
    await deleteWorkspaceRecoveryPoint(snapshot.id);
    await waitFor(() => cloud.points.size === 0 && outboxEmpty());
    await waitFor(async () => (await getLocalSnapshot(snapshot.id)) === null);
    const afterDelete = await listWorkspaceRecoveryPoints({ remote: true });
    assert.equal(afterDelete.mode, 'cloud');
    assert.deepEqual(afterDelete.points.map(({ id, syncState }) => [id, syncState]), [[duplicate.id, 'local']]);

    // With a cached list, a temporary server failure keeps showing it with a hint.
    await createLocalSnapshot('手动恢复点');
    await waitFor(() => cloud.points.size === 1 && outboxEmpty());
    cloud.state.failList = true;
    const cached = await listWorkspaceRecoveryPoints({ remote: true });
    assert.equal(cached.mode, 'cloud');
    assert.equal(cached.points.filter(({ syncState }) => syncState === 'synced').length, 1);
    assert.match(cached.error ?? '', /暂时无法连接云端/);
  } finally {
    stop();
    cloud.state.failList = false;
    globalThis.fetch = originalFetch;
  }
});

test('client auto snapshot interval follows the account setting', async () => {
  storage.clear();
  const cloud = installFakeCloud();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = cloud.fetchImpl as typeof fetch;
  try {
    cloud.state.settings = 45;
    assert.equal(await pullCloudAutoSnapshotInterval(), 45);
    assert.equal(localStorage.getItem('smart-line-auto-snapshot-interval-minutes'), '45');

    await pushCloudAutoSnapshotInterval(30);
    assert.equal(cloud.state.settings, 30);
    assert.equal(localStorage.getItem('smart-line-auto-snapshot-interval-minutes'), '45');
    // Pushing the same value again is a no-op.
    await pushCloudAutoSnapshotInterval(30);
    assert.equal(cloud.state.settings, 30);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('switching accounts never lists or uploads the previous account’s queued points', async () => {
  storage.clear();
  const previous = installFakeCloud();
  const current = installFakeCloud();
  const originalFetch = globalThis.fetch;
  const headersSeen: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const owner = new Headers(init?.headers).get('X-SmartLine-Account') ?? '';
    headersSeen.push(owner);
    return (owner === 'gh_previous' ? previous : current).fetchImpl(input, init);
  }) as typeof fetch;
  const stopPrevious = startWorkspacePointCloudSync('gh_previous');
  let stopCurrent: (() => void) | undefined;
  try {
    const snapshot = await createLocalSnapshot('手动恢复点');
    stopPrevious();
    stopCurrent = startWorkspacePointCloudSync('gh_current');
    const list = await listWorkspaceRecoveryPoints({ remote: true });
    assert.equal(list.points.some(({ id }) => id === snapshot.id), false);
    assert.equal(current.points.size, 0);
    assert.equal((await getLocalSnapshot(snapshot.id))?.owner, 'gh_previous');
    assert.ok(headersSeen.includes('gh_previous') && headersSeen.includes('gh_current'));
  } finally {
    stopPrevious();
    stopCurrent?.();
    globalThis.fetch = originalFetch;
  }
});

test('a failed interval push is retried instead of rolling back to the cloud value', async () => {
  storage.clear();
  const cloud = installFakeCloud();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = cloud.fetchImpl as typeof fetch;
  try {
    cloud.state.settings = 90;
    assert.equal(await pullCloudAutoSnapshotInterval(), 90);
    assert.equal(localStorage.getItem('smart-line-auto-snapshot-interval-minutes'), '90');

    cloud.state.failSettings = true;
    assert.equal(saveAutoSnapshotIntervalMinutes(20), null);
    await assert.rejects(() => pushCloudAutoSnapshotInterval(20), /temporarily unavailable/);
    // A stale cloud value must not overwrite the user's local choice.
    assert.equal(await pullCloudAutoSnapshotInterval(), 20);
    assert.equal(localStorage.getItem('smart-line-auto-snapshot-interval-minutes'), '20');

    cloud.state.failSettings = false;
    assert.equal(await pullCloudAutoSnapshotInterval(), 20);
    assert.equal(cloud.state.settings, 20);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a remote interval change updates the local setting', async () => {
  storage.clear();
  const cloud = installFakeCloud();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = cloud.fetchImpl as typeof fetch;
  try {
    cloud.state.settings = 60;
    assert.equal(await pullCloudAutoSnapshotInterval(), 60);
    cloud.state.settings = 15;
    assert.equal(await pullCloudAutoSnapshotInterval(), 15);
    assert.equal(localStorage.getItem('smart-line-auto-snapshot-interval-minutes'), '15');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
