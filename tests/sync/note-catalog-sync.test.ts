import assert from 'node:assert/strict';
import test from 'node:test';
import * as Y from 'yjs';
import { openNoteCatalog, type NoteInfo } from '../../src/notes/noteStore.ts';

test('renaming and moving one note in different catalogs preserves both changes', () => {
  const first = new Y.Doc();
  const second = new Y.Doc();
  try {
    const original: NoteInfo = { id: 'note', title: 'Original', createdAt: 1, folder: 'Before' };
    first.getMap('notes').set(original.id, original);
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    const left = openNoteCatalog(first);
    const right = openNoteCatalog(second);
    left.update(original, { ...original, title: 'Renamed' });
    right.update(original, { ...original, folder: 'Moved' });
    const leftUpdate = Y.encodeStateAsUpdate(first);
    const rightUpdate = Y.encodeStateAsUpdate(second);
    Y.applyUpdate(first, rightUpdate);
    Y.applyUpdate(second, leftUpdate);
    const expected = { ...original, title: 'Renamed', folder: 'Moved' };
    assert.deepEqual(left.get(original.id), expected);
    assert.deepEqual(right.get(original.id), expected);
  } finally {
    first.destroy();
    second.destroy();
  }
});
