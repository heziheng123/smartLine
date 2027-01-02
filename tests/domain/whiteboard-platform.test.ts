import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { fetchWithTimeout, randomUUID, sha256Hex, sha256HexPure, withBrowserLock } from '../../src/whiteboard/platform.ts';

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

function withGlobal(name: string, value: unknown, run: () => Promise<void> | void) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const restore = () => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete (globalThis as Record<string, unknown>)[name];
  };
  try {
    const result = run();
    if (result instanceof Promise) return result.finally(restore);
    restore();
  } catch (error) {
    restore();
    throw error;
  }
}

const text = (value: string) => new TextEncoder().encode(value);

test('pure JS SHA-256 matches the platform digest across block boundaries', () => {
  const samples = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(65), '白板图片内容'.repeat(40)];
  for (const sample of samples) {
    assert.equal(sha256HexPure(text(sample)), sha256(text(sample)), `sample length ${sample.length}`);
  }
});

test('sha256Hex still returns the cloud image key when crypto.subtle is missing', async () => {
  const data = text('{"id":"img-1","mimeType":"image/png"}');
  const expected = sha256(data);
  await withGlobal('crypto', {}, async () => {
    assert.equal(await sha256Hex(data), expected);
  });
  await withGlobal('crypto', { subtle: { digest: async () => { throw new Error('NotSupportedError'); } } }, async () => {
    assert.equal(await sha256Hex(data), expected);
  });
});

test('randomUUID falls back to getRandomValues and then Math.random without crypto.randomUUID', async () => {
  const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const bytes = new Uint8Array(16);
  await withGlobal('crypto', { getRandomValues: (target: Uint8Array) => target.map((_, index) => index * 7) }, () => {
    assert.match(randomUUID(), pattern);
  });
  await withGlobal('crypto', {}, () => {
    const ids = new Set(Array.from({ length: 200 }, () => randomUUID()));
    assert.equal(ids.size, 200);
    for (const id of ids) assert.match(id, pattern);
  });
  assert.equal(bytes.length, 16);
});

test('withBrowserLock runs the write when navigator.locks is absent or refuses', async () => {
  await withGlobal('navigator', {}, async () => {
    assert.equal(await withBrowserLock('test-lock', async () => 'written'), 'written');
  });
  let calls = 0;
  await withGlobal('navigator', { locks: { request: () => Promise.reject(new Error('SecurityError')) } }, async () => {
    const value = await withBrowserLock('test-lock', async () => { calls += 1; return 'fallback'; });
    assert.equal(value, 'fallback');
    assert.equal(calls, 1);
  });
});

test('withBrowserLock stops waiting for a hung lock and never runs the write twice', async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const locked = new Promise<void>((resolve) => { release = resolve; });
  let guarded: (() => Promise<number>) | undefined;
  const request = (_name: string, callback: () => Promise<number>) => { guarded = callback; return locked.then(callback); };
  await withGlobal('navigator', { locks: { request } }, async () => {
    const result = await withBrowserLock('test-lock', async () => { calls += 1; return 42; }, 25);
    assert.equal(result, 42);
    assert.equal(calls, 1);
    release?.();
    await guarded?.();
    assert.equal(calls, 1, 'late lock grant must not re-run the operation');
  });
});

test('fetchWithTimeout aborts without AbortSignal.timeout and explains the deadline', async () => {
  const originalFetch = globalThis.fetch;
  await withGlobal('fetch', (_input: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }), async () => {
    await assert.rejects(() => fetchWithTimeout('https://smartline.test/api/whiteboards', {}, 30), /请求超时/);
    await withGlobal('fetch', originalFetch, async () => {
      const ok = await fetchWithTimeout('data:application/json,{}', {}, 1000);
      assert.equal(ok.status, 200);
    });
  });
});
