import assert from 'node:assert/strict';
import test from 'node:test';
import { syncBackoffDelay } from '../../src/services/syncBackoff.ts';

test('syncBackoffDelay grows exponentially with jitter and caps at the maximum', () => {
  const mid = () => 0.5;
  assert.equal(syncBackoffDelay(0, {}, mid), 1_000);
  assert.equal(syncBackoffDelay(1, {}, mid), 2_000);
  assert.equal(syncBackoffDelay(2, {}, mid), 4_000);
  assert.equal(syncBackoffDelay(3, {}, mid), 8_000);
  assert.equal(syncBackoffDelay(4, {}, mid), 16_000);
  assert.equal(syncBackoffDelay(5, {}, mid), 30_000);
  assert.equal(syncBackoffDelay(10, {}, mid), 30_000);
  assert.equal(syncBackoffDelay(0, {}, () => 0), 800);
  assert.equal(syncBackoffDelay(0, {}, () => 1), 1_200);
  assert.ok(syncBackoffDelay(10, {}, () => 1) <= 30_000);
  assert.equal(syncBackoffDelay(-3, {}, mid), 1_000);
  assert.equal(syncBackoffDelay(2.9, {}, mid), 4_000);
});

test('syncBackoffDelay accepts per-module pacing options', () => {
  const mid = () => 0.5;
  assert.equal(syncBackoffDelay(0, { baseMs: 1_500, maxMs: 60_000 }, mid), 1_500);
  assert.equal(syncBackoffDelay(1, { baseMs: 1_500, maxMs: 60_000 }, mid), 3_000);
  assert.equal(syncBackoffDelay(10, { baseMs: 1_500, maxMs: 60_000 }, mid), 48_000);
  assert.equal(syncBackoffDelay(0, { baseMs: 100, maxMs: 200, minMs: 150, jitterRatio: 0 }, mid), 150);
  assert.equal(syncBackoffDelay(3, { baseMs: 100, maxMs: 400, jitterRatio: 0 }, mid), 400);
});
