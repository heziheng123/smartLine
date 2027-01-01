import assert from 'node:assert/strict';
import test from 'node:test';
import { sameSnapshotContent } from '../../src/services/workspaceBackup.ts';

test('identical snapshot chunks count as unchanged content', () => {
  const chunks = { timeline: 'hash-t', ebb: 'hash-e', daily: 'hash-d' };
  assert.equal(sameSnapshotContent({ chunks: { ...chunks } }, { ...chunks }), true);
  assert.equal(sameSnapshotContent({ chunks: {} }, {}), true);
});

test('any changed section hash marks the content as changed', () => {
  assert.equal(
    sameSnapshotContent({ chunks: { timeline: 'a', ebb: 'b' } }, { timeline: 'a', ebb: 'c' }),
    false,
  );
  assert.equal(
    sameSnapshotContent({ chunks: { timeline: 'a' } }, { timeline: 'a', daily: 'b' }),
    false,
  );
  assert.equal(
    sameSnapshotContent({ chunks: { timeline: 'a', daily: 'b' } }, { timeline: 'a' }),
    false,
  );
});

test('legacy snapshots without chunks are never treated as unchanged', () => {
  assert.equal(sameSnapshotContent({}, { timeline: 'a' }), false);
  assert.equal(sameSnapshotContent({ chunks: undefined }, {}), false);
});
