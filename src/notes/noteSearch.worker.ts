export type NoteSearchHit = { id: string; position: number; snippet: string; };
type Update = { type: 'index'; id: string; markdown: string };
type Query = { type: 'search'; query: string; ids: string[]; request: number };

const notes = new Map<string, { original: string; folded: string }>();

self.onmessage = ({ data }: MessageEvent<Update | Query>) => {
  if (data.type === 'index') {
    notes.set(data.id, { original: data.markdown, folded: data.markdown.toLowerCase() });
    return;
  }
  const hits: NoteSearchHit[] = [];
  const query = data.query.trim().toLowerCase();
  if (query) {
    for (const id of data.ids) {
      const note = notes.get(id);
      if (!note) continue;
      const position = note.folded.indexOf(query);
      if (position === -1) continue;
      const start = Math.max(note.original.lastIndexOf('\n', position - 1) + 1, position - 32);
      const end = note.original.indexOf('\n', position + query.length);
      hits.push({ id, position, snippet: note.original.slice(start, Math.min(end < 0 ? note.original.length : end, position + query.length + 48)) });
      if (hits.length === 60) break;
    }
  }
  self.postMessage({ request: data.request, hits });
};
