import type * as Y from 'yjs';

export interface NoteVersion { id: string; at: number; markdown: string }

export function saveVersion(value: Y.Text) {
  const versions = value.doc?.getMap<NoteVersion>('versions');
  if (!versions) return false;
  const markdown = value.toString();
  const previous = Array.from(versions.values()).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  if (previous[0]?.markdown === markdown || markdown.length > 512_000) return false;
  const id = crypto.randomUUID();
  value.doc?.transact(() => {
    versions.set(id, { id, at: Date.now(), markdown });
    let total = markdown.length;
    for (const [index, entry] of previous.entries()) {
      total += entry.markdown.length;
      if (index >= 19 || total > 1_250_000) versions.delete(entry.id);
    }
  });
  return true;
}

export function restoreVersion(value: Y.Text, version: NoteVersion) {
  if (!value.doc || value.length > 512_000) return false;
  saveVersion(value);
  value.doc.transact(() => {
    value.delete(0, value.length);
    value.insert(0, version.markdown);
  });
  return true;
}
