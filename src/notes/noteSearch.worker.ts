export type NoteSearchHit = { id: string; position: number; snippet: string };
export type NoteExcerpt = { id: string; preview: string; tasks: number; done: number; hasMath: boolean };
type Update = { type: 'index'; id: string; markdown: string };
type Query = { type: 'search'; query: string; ids: string[]; request: number };
type ExcerptQuery = { type: 'excerpts'; ids: string[]; request: number };

const notes = new Map<string, { original: string; folded: string; excerpt: NoteExcerpt }>();

function excerptOf(id: string, markdown: string): NoteExcerpt {
  let tasks = 0;
  let done = 0;
  for (const line of markdown.split('\n')) {
    const task = /^\s*[-*+]\s+\[([ xX])\]\s+/.exec(line);
    if (!task) continue;
    tasks++;
    if (task[1] !== ' ') done++;
  }
  const text = markdown
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]|\n]*)\|([^\]\n]*)\]\]/g, '$2')
    .replace(/\[\[([^\]\n]*)\]\]/g, '$1')
    .replace(/\[([^\]\n]*)\]\([^)]*\)/g, '$1')
    .replace(/\$\$([^$]*?)\$\$/g, '$1')
    .replace(/\$([^$\n]+?)\$/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_~>#|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const preview = text.length > 84 ? text.slice(0, 84).trimEnd() + '…' : text;
  return { id, preview, tasks, done, hasMath: /\$[^$\n]+\$|\$\$[\s\S]+?\$\$/.test(markdown) };
}

self.onmessage = ({ data }: MessageEvent<Update | Query | ExcerptQuery>) => {
  if (data.type === 'index') {
    notes.set(data.id, {
      original: data.markdown,
      folded: data.markdown.toLowerCase(),
      excerpt: excerptOf(data.id, data.markdown),
    });
    return;
  }
  if (data.type === 'excerpts') {
    const items: NoteExcerpt[] = [];
    for (const id of data.ids) {
      const entry = notes.get(id);
      if (entry) items.push(entry.excerpt);
    }
    self.postMessage({ type: 'excerpts', request: data.request, items });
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
