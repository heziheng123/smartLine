import assert from 'node:assert/strict';
import test from 'node:test';
import { WHITEBOARD_CHANGED_EVENT, whiteboardRoomId } from '../../src/whiteboard/protocol.ts';
import { notifyWhiteboardChanged } from '../../functions/_lib/whiteboardEvents.ts';
import { subscribeToWhiteboardEvents, syncOriginToken } from '../../src/whiteboard/realtime.ts';

const owner = '12345';
const secret = 'sk_test_secret_value';

function eventContext(headers: Record<string, string> = {}, env: Record<string, unknown> = { LIVEBLOCKS_SECRET_KEY: secret }) {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    context: {
      request: new Request('https://smartline.test/api/whiteboards/board-1234', { method: 'PUT', headers }),
      env,
      waitUntil: (task: Promise<unknown>) => { pending.push(task); },
    },
  };
}

test('the whiteboard room stays inside the prefix the Liveblocks auth endpoint allows', () => {
  const room = whiteboardRoomId(`gh_${owner}`);
  assert.equal(room, 'workspace-gh_12345-whiteboards');
  assert.ok(room.startsWith(`workspace-gh_${owner}-`));
});

test('a successful board write broadcasts a change hint to the account room', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  try {
    const { context, pending } = eventContext({ 'X-SmartLine-Sync-Origin': 'tab-token-1' });
    notifyWhiteboardChanged(context, owner, 'board-1234', '"etag-1"');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://api.liveblocks.io/v2/rooms/${encodeURIComponent('workspace-gh_12345-whiteboards')}/broadcast_event`);
    assert.equal(calls[0]!.init.method, 'POST');
    assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${secret}`);
    const body = JSON.parse(String(calls[0]!.init.body));
    assert.deepEqual(body, { type: WHITEBOARD_CHANGED_EVENT, boardId: 'board-1234', etag: '"etag-1"', origin: 'tab-token-1' });
    await Promise.all(pending);
  } finally {
    globalThis.fetch = original;
  }
});

test('a missing key skips the broadcast and a failed one never rejects the write', async () => {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    calls.push(String(url));
    throw new Error('network down');
  }) as typeof fetch;
  try {
    notifyWhiteboardChanged(eventContext({}, {}).context, owner, 'board-1234', '"etag-1"');
    assert.equal(calls.length, 0);
    const { context, pending } = eventContext();
    notifyWhiteboardChanged(context, owner, 'board-1234', '"etag-1"');
    assert.equal(calls.length, 1);
    // waitUntil receives a promise that swallows the failure.
    await Promise.all(pending);
    assert.equal(pending.length, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('the per-tab origin token is stable and the subscription degrades without Liveblocks config', () => {
  const first = syncOriginToken();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(syncOriginToken(), first);
  // Node tests run without VITE_LIVEBLOCKS_* variables, so realtime is skipped
  // and the polling heartbeat in sync.ts remains the only transport.
  const stop = subscribeToWhiteboardEvents('gh_12345', { onRemoteChange: () => undefined });
  assert.equal(typeof stop, 'function');
  stop();
});
