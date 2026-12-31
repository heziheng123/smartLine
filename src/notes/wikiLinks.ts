import { parser } from '@lezer/markdown';
import type { NoteInfo } from './noteStore';

export const wikiLinks = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g;

export function headingOffset(markdown: string, fragment: string) {
  const target = fragment.trim().toLowerCase();
  let found: number | undefined;
  parser.parse(markdown).iterate({
    enter(node) {
      if (found !== undefined || !/^(?:ATX|Setext)Heading/.test(node.name)) return;
      const text = markdown.slice(node.from, node.to).split('\n')[0].replace(/^#+\s*/, '').replace(/\s+#+$/, '').trim().toLowerCase();
      if (text === target || text.replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-') === target) found = node.from;
    },
  });
  return found;
}

function pathKey(path: string) {
  const components: string[] = [];
  for (const component of path.split('/')) {
    if (component === '..') components.pop();
    else if (component && component !== '.') components.push(component);
  }
  return components.join('/');
}

export const notePath = (note: NoteInfo) => note.folder ? `${note.folder}/${note.title}` : note.title;

export function collectWikiTargets(markdown: string): string[] {
  if (!markdown.includes('[[')) return [];
  const ignored: { from: number; to: number }[] = [];
  parser.parse(markdown).iterate({
    enter(node) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'InlineCode') {
        ignored.push({ from: node.from, to: node.to });
        return false;
      }
    },
  });
  const targets = new Set<string>();
  let range = 0;
  for (const match of markdown.matchAll(wikiLinks)) {
    while (range < ignored.length && ignored[range].to <= match.index) range++;
    if (ignored[range] && ignored[range].from <= match.index) continue;
    if (match.index > 0 && markdown[match.index - 1] === '\\') continue;
    const target = match[1].trim();
    if (target && target.length <= 240) targets.add(target);
    if (targets.size === 400) break;
  }
  return Array.from(targets);
}

export function wikiMatches(title: string, notes: NoteInfo[], source?: NoteInfo): NoteInfo[] {
  const target = title.split('#', 1)[0].trim().replace(/\.md$/i, '').replace(/\\/g, '/');
  const key = pathKey(target).toLocaleLowerCase();
  if (!key) return source ? [source] : [];
  const sourceFolder = source?.folder?.toLocaleLowerCase();
  const sameFolder = pathKey(sourceFolder ? `${sourceFolder}/${target.toLocaleLowerCase()}` : target.toLocaleLowerCase());
  const pathOf = (note: NoteInfo) => notePath(note).toLocaleLowerCase();
  const matches = target.includes('/')
    ? notes.filter(note => pathOf(note) === sameFolder || (!target.startsWith('.') && pathOf(note) === key))
    : notes.filter(note => note.title.toLocaleLowerCase() === key);
  const nearest = matches.filter(note => (note.folder ?? '').toLocaleLowerCase() === (sourceFolder ?? ''));
  return nearest.length === 1 ? nearest : matches;
}

export function linkChanges(markdown: string, source: NoteInfo, notes: NoteInfo[], updated: NoteInfo) {
  const replacements: { from: number; to: number; insert: string }[] = [];
  const blocked: { from: number; to: number }[] = [];
  const nextSource = source.id === updated.id ? updated : source;
  const candidate = (destination: string) => {
    const hash = destination.indexOf('#');
    return { matches: wikiMatches(destination, notes, source), fragment: hash < 0 ? '' : destination.slice(hash) };
  };
  parser.parse(markdown).iterate({ enter(node) {
    if (/^(?:FencedCode|CodeBlock|InlineCode)$/.test(node.name)) { blocked.push({ from: node.from, to: node.to }); return false; }
    if (node.name !== 'Link') return;
    const url = node.node.getChild('URL');
    if (!url) return;
    const raw = markdown.slice(url.from, url.to);
    if (!/\.md(?:#|$)/i.test(raw) || /^(?:[a-z]+:|\/\/)/i.test(raw)) return;
    let decoded: string;
    try { decoded = decodeURIComponent(raw); } catch { return; }
    const { matches, fragment } = candidate(decoded);
    if (matches.length !== 1 || matches[0].id !== updated.id && nextSource.folder === source.folder) return;
    const target = matches[0].id === updated.id ? updated : matches[0];
    const path = notePath(target).split('/');
    const origin = (nextSource.folder ?? '').split('/').filter(Boolean);
    while (origin.length && path[0] === origin[0]) { origin.shift(); path.shift(); }
    const relative = '../'.repeat(origin.length) + path.map(encodeURIComponent).join('/') + '.md';
    replacements.push({ from: url.from, to: url.to, insert: relative + (fragment ? '#' + encodeURIComponent(fragment.slice(1)) : '') });
  } });
  let range = 0;
  const original = notes.find(note => note.id === updated.id);
  for (const match of markdown.matchAll(wikiLinks)) {
    while (range < blocked.length && blocked[range].to <= match.index) range++;
    if (blocked[range] && blocked[range].from <= match.index || markdown[match.index - 1] === '\\') continue;
    const { matches, fragment } = candidate(match[1]);
    if (matches.length !== 1 || !match[1].split('#')[0].trim()) continue;
    const target = matches[0];
    if (target.id !== updated.id && source.folder === nextSource.folder) continue;
    const path = notePath(target.id === updated.id ? updated : target).replace(/[\]|#]/g, '');
    replacements.push({ from: match.index + 2, to: match.index + 2 + match[1].length, insert: path + fragment });
  }
  return original ? replacements.sort((left, right) => right.from - left.from) : [];
}
