import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionCookie, SESSION_COOKIE } from '../../functions/_lib/session.ts';
import { onRequestHead as inspectArchive, onRequestPut as saveArchive } from '../../functions/api/archives/[period].ts';
import { onRequestGet as loadMindMapFile } from '../../functions/api/mind-map-files/[documentId]/[fileId].ts';
import { onRequestGet as inspectStorage } from '../../functions/api/storage/status.ts';
import {
  onRequestHead as inspectWorkspaceHistory,
  onRequestPut as saveWorkspaceHistory,
} from '../../functions/api/workspace-history/[date].ts';
import type { StorageEnv, SmartLineR2Bucket } from '../../functions/_lib/r2.ts';
import { onRequestGet as getWhiteboard, onRequestPut as putWhiteboard } from '../../functions/api/whiteboards/[id].ts';
import { writeWhiteboardObject, readWhiteboardObject } from '../../functions/_lib/whiteboards.ts';
import { createWhiteboardD1 } from '../fixtures/whiteboard-d1.ts';
import { onRequest as noteAttachment } from '../../functions/api/note-attachments/[id].ts';

const sessionEnv = {
  SMARTLINE_SESSION_SECRET: 'test-session-secret-that-is-longer-than-32-characters',
};

async function cookie(): Promise<string> {
  const value = await createSessionCookie('12345', 'owner', sessionEnv);
  return value.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1] ?? '';
}

test('note attachments are scoped to the signed-in account and downloaded as opaque files', async () => {
  const objects = new Map<string, ArrayBuffer>();
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: {
    async put(key, body) { if (body instanceof ArrayBuffer && !objects.has(key)) objects.set(key, body); },
    async get(key) {
      const body = objects.get(key);
      return body ? { body: new Blob([body]).stream() } : null;
    },
    async delete(key) { objects.delete(key); },
  } };
  const id = '11111111-2222-3333-4444-555555555555';
  const url = `https://smartline.example/api/note-attachments/${id}`;
  const session = `${SESSION_COOKIE}=${await cookie()}`;
  const invoke = (method: string, headers: HeadersInit) => noteAttachment({
    env, params: { id }, request: new Request(url, { method, headers, body: method === 'PUT' ? 'attachment bytes' : undefined }),
  });
  const ownerHeaders = { Cookie: session, 'X-SmartLine-Account': 'gh_12345' };
  assert.equal((await invoke('GET', {})).status, 401);
  assert.equal((await invoke('PUT', { ...ownerHeaders, Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await invoke('PUT', { ...ownerHeaders, Origin: 'https://smartline.example' })).status, 200);
  assert.deepEqual([...objects.keys()], [`users/12345/note-attachments/${id}`]);
  const retrieved = await invoke('GET', ownerHeaders);
  assert.equal(await retrieved.text(), 'attachment bytes');
  assert.equal(retrieved.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(retrieved.headers.get('Content-Disposition'), 'attachment');
  const other = (await createSessionCookie('999', 'other', sessionEnv)).split(';')[0];
  assert.equal((await invoke('GET', { Cookie: other, 'X-SmartLine-Account': 'gh_12345' })).status, 403);
  assert.equal((await invoke('GET', { Cookie: other, 'X-SmartLine-Account': 'gh_999' })).status, 404);
});

test('whiteboard writes require the active account, same origin, and a compare-and-set revision', async () => {
  const { db, sqlite } = createWhiteboardD1();
  const env = { ...sessionEnv, REVIEW_DB: db };
  const id = 'test-board';
  const url = `https://smartline.example/api/whiteboards/${id}`;
  const session = `${SESSION_COOKIE}=${await cookie()}`;
  const write = (extra: HeadersInit, management?: { trashedAt: number }) => putWhiteboard({ env, params: { id }, request: new Request(url, {
    method: 'PUT', headers: { Cookie: session, Origin: 'https://smartline.example', 'X-SmartLine-Account': 'gh_12345', ...extra },
    body: JSON.stringify({ id, title: 'test', updatedAt: 1, elements: [], settings: {}, files: {}, management }),
  }) });
  const created = await write({ 'If-None-Match': '*' });
  assert.equal(created.status, 200);
  const etag = created.headers.get('ETag');
  assert.ok(etag);
  const trashed = await write({ 'If-Match': etag }, { trashedAt: 100 });
  assert.equal(trashed.status, 200);
  assert.equal((await write({ 'If-Match': trashed.headers.get('ETag')! })).status, 200);
  const saved = await readWhiteboardObject({ db, owner: '12345' }, 'board', id);
  assert.deepEqual(JSON.parse(saved!.body!).management, { trashedAt: 100 });
  assert.equal((await write({ 'If-Match': '"stale"' })).status, 409);
  assert.equal((await write({})).status, 400);
  assert.equal((await write({ 'If-None-Match': '*', Origin: 'https://other.example' })).status, 403);
  assert.equal((await write({ 'If-None-Match': '*', 'X-SmartLine-Account': 'gh_999' })).status, 403);
  assert.equal((await getWhiteboard({ env, params: { id }, request: new Request(url) })).status, 401);
  const otherCookie = (await createSessionCookie('999', 'other', sessionEnv)).split(';')[0];
  const crossAccount = await getWhiteboard({ env, params: { id }, request: new Request(url, {
    headers: { Cookie: otherCookie, 'X-SmartLine-Account': 'gh_999' },
  }) });
  assert.equal(crossAccount.status, 404);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM whiteboard_chunks').get()?.count, 1);
  sqlite.close();
});

test('D1 reconstructs large whiteboard images and stale writes leave the current chunks intact', async () => {
  const { db, sqlite } = createWhiteboardD1();
  try {
    const access = { db, owner: '12345' };
    const id = 'large-image';
    const body = JSON.stringify({ dataURL: `data:image/png;base64,${'QUJD'.repeat(600_000)}`, title: '绘图🖼️' });
    const etag = await writeWhiteboardObject(access, 'image', id, body, null);
    assert.ok(etag);
    assert.equal((await readWhiteboardObject(access, 'image', id))?.body, body);
    assert.deepEqual(await readWhiteboardObject(access, 'image', id, etag), { body: null, etag });
    const chunkCount = sqlite.prepare('SELECT count(*) AS count FROM whiteboard_chunks').get()?.count as number;
    assert.ok(chunkCount > 1);
    assert.equal(await writeWhiteboardObject(access, 'image', id, '{}', '"stale"'), null);
    assert.equal((await readWhiteboardObject(access, 'image', id))?.body, body);
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM whiteboard_chunks').get()?.count, chunkCount);
  } finally {
    sqlite.close();
  }
});

test('R2 archives are authenticated and scoped to the signed-in user', async () => {
  const writes: Array<{ key: string; metadata?: Record<string, string> }> = [];
  const bucket: SmartLineR2Bucket = {
    async put(key, _value, options) { writes.push({ key, metadata: options?.customMetadata }); },
    async get() { return null; },
    async delete() { return undefined; },
  };
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: bucket };
  const sessionCookie = await cookie();
  const response = await saveArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT',
      headers: {
        Cookie: `${SESSION_COOKIE}=${sessionCookie}`,
        Origin: 'https://smartline.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ version: 1, period: '2026-07', data: {} }),
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].key, 'users/12345/archives/2026-07.json');
  assert.equal(writes[0].metadata?.owner, '12345');

  const crossOrigin = await saveArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT',
      headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}`, Origin: 'https://attacker.example' },
      body: JSON.stringify({ version: 1, period: '2026-07', data: {} }),
    }),
  });
  assert.equal(crossOrigin.status, 403);
});

test('R2 archive endpoints fail closed when login or binding is missing', async () => {
  const unauthenticated = await saveArchive({
    env: { ...sessionEnv, SMARTLINE_R2: { put: async () => undefined, get: async () => null, delete: async () => undefined } },
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT', headers: { Origin: 'https://smartline.example' }, body: JSON.stringify({ version: 1, period: '2026-07', data: {} }),
    }),
  });
  assert.equal(unauthenticated.status, 401);
  const unavailable = await saveArchive({
    env: sessionEnv,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', { method: 'PUT' }),
  });
  assert.equal(unavailable.status, 503);
});

test('storage readiness reports optional R2 archives', async () => {
  const sessionCookie = await cookie();
  const request = new Request('https://smartline.example/api/storage/status', {
    headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` },
  });
  const unavailable = await inspectStorage({ env: sessionEnv, request });
  assert.deepEqual(await unavailable.json(), {
    r2Configured: false,
    archiveEnabled: false,
  });
  const available = await inspectStorage({
    env: {
      ...sessionEnv,
      SMARTLINE_R2: { put: async () => undefined, get: async () => null, delete: async () => undefined },
    },
    request,
  });
  assert.deepEqual(await available.json(), {
    r2Configured: true,
    archiveEnabled: true,
  });
});

test('mind map LiveFile downloads are authenticated and owner-scoped', async () => {
  const sessionCookie = await cookie();
  const fileId = 'fl_123456789012345678901';
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://api.liveblocks.io/')) {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer sk_test');
      return Response.json({
        id: fileId,
        mimeType: 'image/png',
        size: 8,
        url: 'https://files.example/image',
      });
    }
    return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  };
  try {
    const response = await loadMindMapFile({
      env: { ...sessionEnv, LIVEBLOCKS_SECRET_KEY: 'sk_test' },
      params: { documentId: 'document_123', fileId },
      request: new Request(`https://smartline.example/api/mind-map-files/document_123/${fileId}`, {
        headers: { Cookie: `${SESSION_COOKIE}=${sessionCookie}` },
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'image/png');
    assert.equal((await response.arrayBuffer()).byteLength, 8);
    assert.ok(calls[0].includes('/rooms/workspace-gh_12345-mind-map-document_123/storage/files/'));
  } finally {
    globalThis.fetch = originalFetch;
  }

  const unauthenticated = await loadMindMapFile({
    env: { ...sessionEnv, LIVEBLOCKS_SECRET_KEY: 'sk_test' },
    params: { documentId: 'document_123', fileId },
    request: new Request(`https://smartline.example/api/mind-map-files/document_123/${fileId}`),
  });
  assert.equal(unauthenticated.status, 401);
});

test('R2 archives reject oversized and mismatched payloads before storage', async () => {
  let writeCount = 0;
  const env: StorageEnv = {
    ...sessionEnv,
    SMARTLINE_R2: {
      put: async () => { writeCount += 1; },
      get: async () => null,
      delete: async () => undefined,
    },
  };
  const sessionCookie = await cookie();
  const headers = {
    Cookie: `${SESSION_COOKIE}=${sessionCookie}`,
    Origin: 'https://smartline.example',
    'Content-Type': 'application/json',
  };
  const mismatched = await saveArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT', headers, body: JSON.stringify({ version: 1, period: '2026-08', data: {} }),
    }),
  });
  assert.equal(mismatched.status, 400);

  const oversized = await saveArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT', headers: { ...headers, 'Content-Length': String(11 * 1024 * 1024) }, body: '{}',
    }),
  });
  assert.equal(oversized.status, 413);
  assert.equal(writeCount, 0);
});

test('R2 archives use etags to reject stale writes from another device', async () => {
  let currentEtag = '"archive-v1"';
  const env: StorageEnv = {
    ...sessionEnv,
    SMARTLINE_R2: {
      async get() {
        return {
          body: new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }),
          httpEtag: currentEtag,
        };
      },
      async put(_key, _value, options) {
        const onlyIf = options?.onlyIf;
        const expected = onlyIf instanceof Headers ? onlyIf.get('If-Match') : onlyIf?.etagMatches;
        if (expected && expected !== currentEtag) return null;
        currentEtag = '"archive-v2"';
        return {};
      },
      async delete() { return undefined; },
    },
  };
  const sessionCookie = await cookie();
  const headers = {
    Cookie: `${SESSION_COOKIE}=${sessionCookie}`,
    Origin: 'https://smartline.example',
    'Content-Type': 'application/json',
  };
  const head = await inspectArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', { method: 'HEAD', headers }),
  });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('ETag'), '"archive-v1"');

  const first = await saveArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT', headers: { ...headers, 'If-Match': '"archive-v1"' },
      body: JSON.stringify({ version: 1, period: '2026-07', data: { device: 'A' } }),
    }),
  });
  assert.equal(first.status, 200);

  const stale = await saveArchive({
    env,
    params: { period: '2026-07' },
    request: new Request('https://smartline.example/api/archives/2026-07', {
      method: 'PUT', headers: { ...headers, 'If-Match': '"archive-v1"' },
      body: JSON.stringify({ version: 1, period: '2026-07', data: { device: 'B' } }),
    }),
  });
  assert.equal(stale.status, 409);
});

test('daily workspace history is owner-scoped and rejects a stale full-backup write', async () => {
  let currentEtag = '"history-v1"';
  let writtenKey = '';
  const env: StorageEnv = {
    ...sessionEnv,
    SMARTLINE_R2: {
      async get() {
        return {
          body: new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }),
          httpEtag: currentEtag,
        };
      },
      async put(key, _value, options) {
        writtenKey = key;
        const onlyIf = options?.onlyIf;
        const expected = onlyIf instanceof Headers ? onlyIf.get('If-Match') : onlyIf?.etagMatches;
        if (expected !== currentEtag) return null;
        currentEtag = '"history-v2"';
        return {};
      },
      async delete() { return undefined; },
    },
  };
  const sessionCookie = await cookie();
  const baseHeaders = {
    Cookie: `${SESSION_COOKIE}=${sessionCookie}`,
    Origin: 'https://smartline.example',
    'Content-Type': 'application/json',
  };
  const payload = JSON.stringify({
    version: 1,
    date: '2026-08-30',
    savedAt: '2026-08-30T00:00:00.000Z',
    hash: 'workspace-hash',
    backup: { kind: 'smart-line-workspace', schemaVersion: 8 },
  });
  const head = await inspectWorkspaceHistory({
    env,
    params: { date: '2026-08-30' },
    request: new Request('https://smartline.example/api/workspace-history/2026-08-30', { method: 'HEAD', headers: baseHeaders }),
  });
  assert.equal(head.headers.get('ETag'), '"history-v1"');

  const first = await saveWorkspaceHistory({
    env,
    params: { date: '2026-08-30' },
    request: new Request('https://smartline.example/api/workspace-history/2026-08-30', {
      method: 'PUT', headers: { ...baseHeaders, 'If-Match': '"history-v1"' }, body: payload,
    }),
  });
  assert.equal(first.status, 200);
  assert.equal(writtenKey, 'users/12345/workspace-history/2026-08-30.json');

  const stale = await saveWorkspaceHistory({
    env,
    params: { date: '2026-08-30' },
    request: new Request('https://smartline.example/api/workspace-history/2026-08-30', {
      method: 'PUT', headers: { ...baseHeaders, 'If-Match': '"history-v1"' }, body: payload,
    }),
  });
  assert.equal(stale.status, 409);
});
