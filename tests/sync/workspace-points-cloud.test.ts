import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionCookie, SESSION_COOKIE } from '../../functions/_lib/session.ts';
import type { SmartLineR2Bucket, StorageEnv } from '../../functions/_lib/r2.ts';
import {
  parseWorkspacePointMeta,
  retainWorkspacePoints,
} from '../../functions/_lib/workspacePoints.ts';
import { onRequestGet as listPoints } from '../../functions/api/workspace-points/index.ts';
import {
  onRequestDelete as deletePoint,
  onRequestGet as getPoint,
  onRequestPut as putPoint,
} from '../../functions/api/workspace-points/[id].ts';
import {
  onRequestGet as getSettings,
  onRequestPut as putSettings,
} from '../../functions/api/workspace-settings.ts';

const sessionEnv = {
  SMARTLINE_SESSION_SECRET: 'test-session-secret-that-is-longer-than-32-characters',
};
const origin = 'https://smartline.example';
const cookieOwners = new Map<string, string>();

function accountHeaders(cookie: string) {
  return { Cookie: `${SESSION_COOKIE}=${cookie}`, 'X-SmartLine-Account': `gh_${cookieOwners.get(cookie)}` };
}

async function cookieFor(userId: string): Promise<string> {
  const value = await createSessionCookie(userId, 'owner', sessionEnv);
  const cookie = value.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1] ?? '';
  cookieOwners.set(cookie, userId);
  return cookie;
}

function createFakeBucket(options: { failIndexWriteOnce?: boolean } = {}) {
  const objects = new Map<string, { body: string; etag: string }>();
  let counter = 0;
  let failedIndexWrite = false;
  const bucket: SmartLineR2Bucket = {
    async put(key, value, putOptions) {
      const onlyIf = putOptions?.onlyIf;
      const headers = onlyIf instanceof Headers ? onlyIf : null;
      const ifNoneMatch = headers?.get('If-None-Match') ?? null;
      const ifMatch = headers?.get('If-Match') ?? null;
      const current = objects.get(key);
      if (ifNoneMatch === '*' && current) return null;
      if (ifMatch && current?.etag !== ifMatch) return null;
      if (options.failIndexWriteOnce && !failedIndexWrite && key.endsWith('/workspace-points/index.json')) {
        failedIndexWrite = true;
        return null;
      }
      let body: string;
      if (typeof value === 'string') body = value;
      else if (value instanceof ArrayBuffer) body = new TextDecoder().decode(value);
      else body = await new Response(value).text();
      counter += 1;
      objects.set(key, { body, etag: `"e${counter}"` });
      return {};
    },
    async get(key) {
      const entry = objects.get(key);
      return entry === undefined ? null : { body: new Blob([entry.body]).stream(), httpEtag: entry.etag };
    },
    async delete(key) { objects.delete(key); },
    async list({ prefix }) {
      return {
        objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key, uploaded: new Date() })),
        truncated: false,
      };
    },
  };
  return { bucket, objects };
}

function hexHash(index: number): string {
  return index.toString(16).padStart(64, 'a');
}

function makePoint(id: string, createdAt: string, hash = hexHash(1), fingerprint = `fp-${hash.slice(0, 8)}`) {
  const section = { timeline: hash };
  return {
    version: 1,
    meta: {
      version: 1,
      id,
      createdAt,
      reason: '手动恢复点',
      kind: 'manual',
      deviceId: 'device-1',
      deviceName: 'Chrome · Windows',
      fingerprint,
      storedBytes: 12,
      sections: section,
    },
    chunks: {
      [hash]: { encoding: 'json', data: '{"ok":true}', rawBytes: 11, storedBytes: 11 },
    },
  };
}

function jsonRequest(url: string, method: string, cookie: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      ...accountHeaders(cookie),
      Origin: origin,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('shared recovery points are owner-scoped, deduplicated and removable', async () => {
  const { bucket, objects } = createFakeBucket();
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: bucket };
  const cookie = await cookieFor('12345');
  const otherCookie = await cookieFor('999');
  const first = makePoint('point-0001', '2027-01-02T08:00:00.000Z', hexHash(1), 'fingerprint-1');
  const second = makePoint('point-0002', '2027-01-02T08:05:00.000Z', hexHash(2), 'fingerprint-1');
  const url = (id: string) => `${origin}/api/workspace-points/${id}`;

  assert.equal((await listPoints({ env, request: new Request(`${origin}/api/workspace-points`, { headers: accountHeaders(cookie) }) })).status, 200);
  const unauth = await listPoints({ env, request: new Request(`${origin}/api/workspace-points`) });
  assert.equal(unauth.status, 401);

  const crossOrigin = await putPoint({
    env,
    params: { id: first.meta.id },
    request: new Request(url(first.meta.id), {
      method: 'PUT',
      headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: 'https://elsewhere.example', 'Content-Type': 'application/json' },
      body: JSON.stringify(first),
    }),
  });
  assert.equal(crossOrigin.status, 403);

  const saved = await putPoint({ env, params: { id: first.meta.id }, request: jsonRequest(url(first.meta.id), 'PUT', cookie, first) });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { ok: boolean }).ok, true);
  assert.ok(objects.has('users/12345/workspace-points/index.json'));
  assert.equal([...objects.keys()].filter((key) => key.includes('/payloads/')).length, 1);

  // Same content under another id is deduplicated instead of stored twice.
  const duplicate = await putPoint({ env, params: { id: second.meta.id }, request: jsonRequest(url(second.meta.id), 'PUT', cookie, second) });
  assert.equal(duplicate.status, 200);
  const duplicateBody = await duplicate.json() as { duplicated: boolean; meta: { id: string } };
  assert.equal(duplicateBody.duplicated, true);
  assert.equal(duplicateBody.meta.id, first.meta.id);
  const indexAfterDuplicate = JSON.parse(objects.get('users/12345/workspace-points/index.json')!.body) as { points: Array<{ id: string }> };
  assert.deepEqual(indexAfterDuplicate.points.map((point) => point.id), [first.meta.id]);

  const mismatch = await putPoint({
    env,
    params: { id: 'point-0003' },
    request: jsonRequest(url('point-0003'), 'PUT', cookie, makePoint('point-0004', '2027-01-02T08:10:00.000Z', hexHash(3), 'fingerprint-3')),
  });
  assert.equal(mismatch.status, 400);
  const badId = await putPoint({ env, params: { id: 'bad' }, request: jsonRequest(url('bad'), 'PUT', cookie, makePoint('bad', '2027-01-02T08:10:00.000Z')) });
  assert.equal(badId.status, 400);

  const listed = await listPoints({ env, request: new Request(`${origin}/api/workspace-points`, { headers: accountHeaders(cookie) }) });
  const listedBody = await listed.json() as { points: Array<{ id: string; deviceName: string }> };
  assert.deepEqual(listedBody.points.map((point) => point.id), [first.meta.id]);
  assert.equal(listedBody.points[0]?.deviceName, 'Chrome · Windows');

  const otherList = await listPoints({ env, request: new Request(`${origin}/api/workspace-points`, { headers: accountHeaders(otherCookie) }) });
  assert.deepEqual((await otherList.json() as { points: unknown[] }).points, []);
  const otherGet = await getPoint({ env, params: { id: first.meta.id }, request: new Request(url(first.meta.id), { headers: accountHeaders(otherCookie) }) });
  assert.equal(otherGet.status, 404);

  const loaded = await getPoint({ env, params: { id: first.meta.id }, request: new Request(url(first.meta.id), { headers: accountHeaders(cookie) }) });
  assert.equal(loaded.status, 200);
  const loadedBody = await loaded.json() as { meta: { id: string }; chunks: Record<string, { data: string }> };
  assert.equal(loadedBody.meta.id, first.meta.id);
  assert.equal(loadedBody.chunks[hexHash(1)]?.data, '{"ok":true}');

  const removed = await deletePoint({ env, params: { id: first.meta.id }, request: jsonRequest(url(first.meta.id), 'DELETE', cookie) });
  assert.equal(removed.status, 200);
  const afterDelete = await listPoints({ env, request: new Request(`${origin}/api/workspace-points`, { headers: accountHeaders(cookie) }) });
  assert.deepEqual((await afterDelete.json() as { points: unknown[] }).points, []);
  const retriedAfterDelete = await putPoint({
    env, params: { id: first.meta.id }, request: jsonRequest(url(first.meta.id), 'PUT', cookie, first),
  });
  assert.equal(retriedAfterDelete.status, 410);

  assert.equal([...objects.keys()].filter((key) => key.includes('/payloads/')).length, 0);
});

test('shared recovery point retention keeps the newest three in the same hour', async () => {
  const { bucket, objects } = createFakeBucket();
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: bucket };
  const cookie = await cookieFor('12345');
  const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const ids: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const id = `retain-000${index + 1}`;
    ids.push(id);
    const point = makePoint(
      id,
      new Date(hourStart + (index + 1) * 1000).toISOString(),
      hexHash(index + 10),
      `fingerprint-${index}`,
    );
    const response = await putPoint({
      env,
      params: { id },
      request: jsonRequest(`${origin}/api/workspace-points/${id}`, 'PUT', cookie, point),
    });
    assert.equal(response.status, 200);
  }
  const listed = await listPoints({ env, request: new Request(`${origin}/api/workspace-points`, { headers: accountHeaders(cookie) }) });
  const listedBody = await listed.json() as { points: Array<{ id: string }> };
  // Newest three are checkpoints; the fourth becomes the hourly representative for this hour.
  assert.deepEqual([...listedBody.points.map((point) => point.id)].sort(), [ids[1], ids[2], ids[3], ids[4]].sort());
  const indexBody = JSON.parse(objects.get('users/12345/workspace-points/index.json')!.body) as { points: Array<{ id: string }> };
  assert.equal(indexBody.points.some((point) => point.id === ids[0]), false);
  assert.equal(indexBody.points.some((point) => point.id === ids[4]), true);
});

test('concurrent index writes are retried with the latest index version', async () => {
  const { bucket } = createFakeBucket({ failIndexWriteOnce: true });
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: bucket };
  const cookie = await cookieFor('12345');
  const point = makePoint('retry-0001', '2027-01-02T09:00:00.000Z', hexHash(30), 'fingerprint-retry');
  const response = await putPoint({
    env,
    params: { id: point.meta.id },
    request: jsonRequest(`${origin}/api/workspace-points/${point.meta.id}`, 'PUT', cookie, point),
  });
  assert.equal(response.status, 200);
  const listed = await listPoints({ env, request: new Request(`${origin}/api/workspace-points`, { headers: accountHeaders(cookie) }) });
  assert.deepEqual((await listed.json() as { points: Array<{ id: string }> }).points.map((item) => item.id), [point.meta.id]);
});

test('an old point omitted by retention is never confirmed as recoverable', async () => {
  const { bucket, objects } = createFakeBucket();
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: bucket };
  const cookie = await cookieFor('12345');
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const save = async (i: number) => {
    const id = `retained-audit-${i}`;
    const point = makePoint(id, new Date(hour + i * 1000).toISOString(), hexHash(i), `fingerprint-${i}`);
    return await putPoint({ env, params: { id }, request: jsonRequest(`${origin}/api/workspace-points/${id}`, 'PUT', cookie, point) });
  };
  for (const index of [9, 8, 7, 6]) assert.equal((await save(index)).status, 200);
  assert.equal((await save(5)).status, 422);
  assert.equal([...objects.keys()].filter((key) => key.includes('/payloads/')).length, 4);
});

test('retainWorkspacePoints keeps hourly, daily and monthly representatives', () => {
  const now = Date.parse('2027-01-02T12:00:00.000Z');
  const at = (iso: string, id: string) => ({ id, createdAt: iso });
  const points = [
    at('2027-01-02T11:59:00.000Z', 'newest-1'),
    at('2027-01-02T11:58:00.000Z', 'newest-2'),
    at('2027-01-02T11:57:00.000Z', 'newest-3'),
    at('2027-01-02T09:10:00.000Z', 'hour-a'),
    at('2027-01-02T09:40:00.000Z', 'hour-b'),
    at('2026-12-28T08:00:00.000Z', 'day-a'),
    at('2026-12-28T16:00:00.000Z', 'day-b'),
    at('2026-11-03T08:00:00.000Z', 'month-a'),
    at('2026-11-20T08:00:00.000Z', 'month-b'),
  ];
  const kept = retainWorkspacePoints(points, now).map((point) => point.id);
  assert.deepEqual(kept, ['newest-1', 'newest-2', 'newest-3', 'hour-b', 'day-b', 'month-b']);
});

test('workspace point metadata rejects malformed payloads', () => {
  const valid = makePoint('point-0001', '2027-01-02T08:00:00.000Z').meta;
  assert.ok(parseWorkspacePointMeta(valid));
  assert.equal(parseWorkspacePointMeta({ ...valid, kind: 'other' }), null);
  assert.equal(parseWorkspacePointMeta({ ...valid, sections: { timeline: 'not-a-hash' } }), null);
  assert.equal(parseWorkspacePointMeta({ ...valid, createdAt: 'not-a-date' }), null);
  assert.equal(parseWorkspacePointMeta({ ...valid, id: 'x' }), null);
});

test('workspace settings share the auto snapshot interval per account', async () => {
  const { bucket } = createFakeBucket();
  const env: StorageEnv = { ...sessionEnv, SMARTLINE_R2: bucket };
  const cookie = await cookieFor('12345');
  const otherCookie = await cookieFor('999');
  const settingsUrl = `${origin}/api/workspace-settings`;

  assert.equal((await getSettings({ env, request: new Request(settingsUrl) })).status, 401);
  const missing = await getSettings({ env, request: new Request(settingsUrl, { headers: accountHeaders(cookie) }) });
  assert.deepEqual(await missing.json(), { autoSnapshotIntervalMinutes: null });

  const crossOrigin = await putSettings({
    env,
    request: new Request(settingsUrl, {
      method: 'PUT',
      headers: { Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: 'https://elsewhere.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoSnapshotIntervalMinutes: 30 }),
    }),
  });
  assert.equal(crossOrigin.status, 403);

  for (const invalid of [1, 20_000, '30', null]) {
    const response = await putSettings({
      env,
      request: new Request(settingsUrl, {
        method: 'PUT',
        headers: { ...accountHeaders(cookie), Origin: origin, 'Content-Type': 'application/json', 'If-None-Match': '*' },
        body: JSON.stringify({ autoSnapshotIntervalMinutes: invalid }),
      }),
    });
    assert.equal(response.status, 400);
  }

  const saved = await putSettings({
    env,
    request: new Request(settingsUrl, {
      method: 'PUT',
      headers: { ...accountHeaders(cookie), Origin: origin, 'Content-Type': 'application/json', 'If-None-Match': '*' },
      body: JSON.stringify({ autoSnapshotIntervalMinutes: 30 }),
    }),
  });
  assert.equal(saved.status, 200);
  const loaded = await getSettings({ env, request: new Request(settingsUrl, { headers: accountHeaders(cookie) }) });
  assert.deepEqual(await loaded.json(), { autoSnapshotIntervalMinutes: 30 });
  const update = (minutes: number) => putSettings({
    env,
    request: new Request(settingsUrl, {
      method: 'PUT',
      headers: { ...accountHeaders(cookie), Origin: origin, 'If-Match': loaded.headers.get('ETag')! },
      body: JSON.stringify({ autoSnapshotIntervalMinutes: minutes }),
    }),
  });
  assert.equal((await update(60)).status, 200);
  assert.equal((await update(15)).status, 412);
  const otherLoaded = await getSettings({ env, request: new Request(settingsUrl, { headers: accountHeaders(otherCookie) }) });
  assert.deepEqual(await otherLoaded.json(), { autoSnapshotIntervalMinutes: null });
});
