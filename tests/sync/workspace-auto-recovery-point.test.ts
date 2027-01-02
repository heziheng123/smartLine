import assert from 'node:assert/strict';
import test from 'node:test';
import {
  sameSnapshotContent,
  workspaceSnapshotFingerprint,
  workspaceSnapshotKind,
} from '../../src/services/workspaceBackup.ts';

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

test('snapshot fingerprints ignore section order and empty hashes', () => {
  const left = workspaceSnapshotFingerprint({ timeline: 'b', ebb: 'a' });
  const right = workspaceSnapshotFingerprint({ ebb: 'a', timeline: 'b' });
  assert.equal(left, right);
  assert.notEqual(left, workspaceSnapshotFingerprint({ timeline: 'b', ebb: 'c' }));
  assert.equal(workspaceSnapshotFingerprint({ timeline: '', ebb: 'a' }), workspaceSnapshotFingerprint({ ebb: 'a' }));
  assert.equal(workspaceSnapshotFingerprint(undefined), '');
});

test('snapshot reasons map to manual, auto and pre-restore kinds', () => {
  assert.equal(workspaceSnapshotKind('手动恢复点'), 'manual');
  assert.equal(workspaceSnapshotKind('自动恢复点'), 'auto');
  assert.equal(workspaceSnapshotKind('恢复完整工作区前'), 'pre-restore');
  assert.equal(workspaceSnapshotKind('首次连接统一工作区前'), 'pre-restore');
});

test('volatile header differences do not count as content changes', () => {
  const chunks = { header: 'header-hash-1', timeline: 'hash-t', ebb: 'hash-e' };
  assert.equal(sameSnapshotContent({ chunks }, { ...chunks, header: 'header-hash-2' }), true);
  assert.equal(sameSnapshotContent({ chunks }, { header: 'header-hash-2', timeline: 'hash-t', ebb: 'changed' }), false);
});
