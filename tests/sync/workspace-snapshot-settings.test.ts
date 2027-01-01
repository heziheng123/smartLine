import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTO_SNAPSHOT_INTERVAL_KEY,
  DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES,
  MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES,
  MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES,
  describeAutoSnapshotInterval,
  isValidAutoSnapshotIntervalMinutes,
  normalizeAutoSnapshotIntervalMinutes,
  readAutoSnapshotIntervalMinutes,
  readAutoSnapshotIntervalMs,
  saveAutoSnapshotIntervalMinutes,
} from '../../src/services/workspaceSnapshotSettings.ts';

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
  removeItem(key: string) { this.map.delete(key); }
  clear() { this.map.clear(); }
}

function withStorage<T>(run: (storage: MemoryStorage) => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  try {
    return run(storage);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test('missing or invalid stored intervals fall back to the 6 hour default', () => {
  withStorage((storage) => {
    assert.equal(readAutoSnapshotIntervalMinutes(), DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES);
    assert.equal(readAutoSnapshotIntervalMs(), 6 * 60 * 60 * 1000);

    for (const raw of ['', 'abc', '0', '-30', '4', String(MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES + 1), '1.5']) {
      storage.setItem(AUTO_SNAPSHOT_INTERVAL_KEY, raw);
      assert.equal(readAutoSnapshotIntervalMinutes(), DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES, `raw=${raw}`);
    }
  });
});

test('valid stored intervals are read back in minutes and milliseconds', () => {
  withStorage((storage) => {
    storage.setItem(AUTO_SNAPSHOT_INTERVAL_KEY, '30');
    assert.equal(readAutoSnapshotIntervalMinutes(), 30);
    assert.equal(readAutoSnapshotIntervalMs(), 30 * 60 * 1000);

    for (const minutes of [MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES, MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES]) {
      storage.setItem(AUTO_SNAPSHOT_INTERVAL_KEY, String(minutes));
      assert.equal(readAutoSnapshotIntervalMinutes(), minutes);
    }
  });
});

test('saving validates the allowed range and persists valid values', () => {
  withStorage((storage) => {
    assert.ok(saveAutoSnapshotIntervalMinutes(0));
    assert.ok(saveAutoSnapshotIntervalMinutes(MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES - 1));
    assert.ok(saveAutoSnapshotIntervalMinutes(MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES + 1));
    assert.ok(saveAutoSnapshotIntervalMinutes(12.5));
    assert.equal(storage.getItem(AUTO_SNAPSHOT_INTERVAL_KEY), null);

    assert.equal(saveAutoSnapshotIntervalMinutes(15), null);
    assert.equal(storage.getItem(AUTO_SNAPSHOT_INTERVAL_KEY), '15');
    assert.equal(readAutoSnapshotIntervalMinutes(), 15);

    assert.equal(saveAutoSnapshotIntervalMinutes(MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES), null);
    assert.equal(readAutoSnapshotIntervalMinutes(), MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES);
  });
});

test('interval validity and descriptions handle the supported boundaries', () => {
  assert.equal(isValidAutoSnapshotIntervalMinutes(MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES), true);
  assert.equal(isValidAutoSnapshotIntervalMinutes(MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES), true);
  assert.equal(isValidAutoSnapshotIntervalMinutes(MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES - 1), false);
  assert.equal(normalizeAutoSnapshotIntervalMinutes('45'), 45);
  assert.equal(normalizeAutoSnapshotIntervalMinutes('oops'), DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES);

  assert.equal(describeAutoSnapshotInterval(360), '6 小时');
  assert.equal(describeAutoSnapshotInterval(1440), '1 天');
  assert.equal(describeAutoSnapshotInterval(45), '45 分钟');
  assert.equal(describeAutoSnapshotInterval(Number.NaN), '6 小时');
});
