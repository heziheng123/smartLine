import assert from 'node:assert/strict';
import test from 'node:test';
import { createWhiteboardD1 } from '../fixtures/whiteboard-d1.ts';
import { onRequestGet as listWhiteboards } from '../../functions/api/whiteboards/index.ts';
import { createSessionCookie } from '../../functions/_lib/session.ts';
import type { ReviewEnv } from '../../functions/_lib/reviews.ts';

const secret = 'sync-directory-test-session-secret-value-1234567890';

async function setup() {
  const { db, sqlite } = createWhiteboardD1();
  const env: ReviewEnv = { SMARTLINE_SESSION_SECRET: secret, REVIEW_DB: db };
  const cookie = (await createSessionCookie('12345', 'tester', env)).split(';')[0]!;
  const insert = sqlite.prepare('INSERT INTO whiteboard_objects (user_id, kind, object_id, etag) VALUES (?, ?, ?, ?)');
  const get = (url: string, headers: Record<string, string> = {}) => {
    const request = new Request(`https://smartline.test${url}`, {
      headers: { Cookie: cookie, 'X-SmartLine-Account': 'gh_12345', ...headers },
    });
    return listWhiteboards({ env, request, params: {} });
  };
  return { sqlite, insert, get };
}

test('the whiteboard directory returns a digest ETag and revalidates unchanged directories with 304', async () => {
  const { insert, get, sqlite } = await setup();
  try {
    insert.run('12345', 'board', 'board-a', '"etag-a"');
    insert.run('12345', 'board', 'board-b', '"etag-b"');
    insert.run('12345', 'image', 'image-1', '"etag-image"');
    insert.run('99999', 'board', 'board-other-owner', '"etag-z"');

    const first = await get('/api/whiteboards');
    assert.equal(first.status, 200);
    const etag = first.headers.get('ETag');
    assert.match(etag ?? '', /^"[0-9a-f]{64}"$/);
    assert.deepEqual(await first.json(), {
      entries: [{ id: 'board-a', etag: '"etag-a"' }, { id: 'board-b', etag: '"etag-b"' }],
    });

    const revalidated = await get('/api/whiteboards', { 'If-None-Match': etag! });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.headers.get('ETag'), etag);
    assert.equal(await revalidated.text(), '');

    const weak = await get('/api/whiteboards', { 'If-None-Match': `W/${etag!}` });
    assert.equal(weak.status, 304);
    const list = await get('/api/whiteboards', { 'If-None-Match': `"other", ${etag!}` });
    assert.equal(list.status, 304);
    const mismatch = await get('/api/whiteboards', { 'If-None-Match': '"not-the-digest"' });
    assert.equal(mismatch.status, 200);

    // Other owners' boards and image objects never affect this owner's directory digest.
    insert.run('99999', 'board', 'board-other-owner-2', '"etag-z2"');
    insert.run('12345', 'image', 'image-2', '"etag-image-2"');
    assert.equal((await get('/api/whiteboards', { 'If-None-Match': etag! })).status, 304);

    insert.run('12345', 'board', 'board-c', '"etag-c"');
    const changed = await get('/api/whiteboards', { 'If-None-Match': etag! });
    assert.equal(changed.status, 200);
    const nextEtag = changed.headers.get('ETag');
    assert.ok(nextEtag && nextEtag !== etag);
    assert.deepEqual(await changed.json(), {
      entries: [
        { id: 'board-a', etag: '"etag-a"' },
        { id: 'board-b', etag: '"etag-b"' },
        { id: 'board-c', etag: '"etag-c"' },
      ],
    });

    sqlite.prepare("UPDATE whiteboard_objects SET etag = ? WHERE user_id = ? AND kind = 'board' AND object_id = ?")
      .run('"etag-a2"', '12345', 'board-a');
    const updated = await get('/api/whiteboards', { 'If-None-Match': nextEtag! });
    assert.equal(updated.status, 200);
    assert.notEqual(updated.headers.get('ETag'), nextEtag);
  } finally {
    sqlite.close();
  }
});

test('only the first directory page revalidates and pagination stays unchanged', async () => {
  const { insert, get, sqlite } = await setup();
  try {
    for (let index = 0; index < 101; index += 1) {
      insert.run('12345', 'board', `board-${String(index).padStart(3, '0')}`, `"etag-${index}"`);
    }
    const first = await get('/api/whiteboards');
    assert.equal(first.status, 200);
    const etag = first.headers.get('ETag')!;
    const page1 = await first.json() as { entries: Array<{ id: string }>; cursor?: string };
    assert.equal(page1.entries.length, 100);
    assert.equal(page1.entries[99]?.id, 'board-099');
    assert.equal(page1.cursor, 'board-099');

    assert.equal((await get('/api/whiteboards', { 'If-None-Match': etag })).status, 304);

    const second = await get(`/api/whiteboards?cursor=board-099`, { 'If-None-Match': etag });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { entries: [{ id: 'board-100', etag: '"etag-100"' }] });
  } finally {
    sqlite.close();
  }
});
