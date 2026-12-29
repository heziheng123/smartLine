/** Convert the supported visual-editor DOM back to the node's Markdown source. */
import { marked } from 'marked';

type VisualToken = { type: string; raw?: string; depth?: number; text?: string; lang?: string; loose?: boolean; tokens?: VisualToken[]; items?: Array<{ loose?: boolean; tokens?: VisualToken[] }> };

export function markdownHeadings(source: string) {
  let position = 0;
  const headings: Array<{ level: number; title: string; position: number }> = [];
  for (const token of marked.lexer(source) as VisualToken[]) {
    if (token.type === 'heading') headings.push({ level: token.depth ?? 1, title: token.text ?? '', position });
    position += token.raw?.length ?? 0;
  }
  return headings;
}

export function canVisuallyEditMarkdown(source: string, targets: Array<{ text: string }> = []): boolean {
  const tokens = marked.lexer(source) as VisualToken[];
  const unsupported = (tokens: VisualToken[]): boolean => tokens.some((token) => token.type === 'html' || token.type === 'def'
    || (token.type === 'code' && Boolean(token.lang && !/^[\w+-]+$/.test(token.lang)))
    || (token.type === 'list' && Boolean(token.loose || token.items?.some((item) => item.loose
      || item.tokens?.some((part) => part.type === 'text' && part.text?.includes('\n')))))
    || (token.tokens ? unsupported(token.tokens) : false)
    || (token.items?.some((item) => item.tokens && unsupported(item.tokens)) ?? false));
  const names = new Set(targets.map((target) => target.text.trim().toLocaleLowerCase()));
  const unresolvedWikiLink = (parts: VisualToken[]): boolean => parts.some((token) => {
    if (token.type === 'code' || token.type === 'codespan' || token.type === 'link') return false;
    if (token.tokens) return unresolvedWikiLink(token.tokens);
    if (token.items) return token.items.some((item) => item.tokens && unresolvedWikiLink(item.tokens));
    return token.type === 'text' && [...(token.text ?? '').matchAll(/\[\[([^\]\n]{1,200})\]\]/g)]
      .some((match) => !names.has(match[1].trim().toLocaleLowerCase()));
  });
  return !unsupported(tokens) && !unresolvedWikiLink(tokens);
}

const escapeText = (value: string) => value.replace(/([\\`*_{}[\]<>])/g, '\\$1');
const titleSuffix = (node: HTMLElement) => {
  const title = node.getAttribute('title');
  return title ? ` "${title.replace(/[\\"]/g, '\\$&')}"` : '';
};
const children = (node: Node): string => [...node.childNodes].map(inline).join('');

function inline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeText(node.textContent ?? '');
  if (!(node instanceof HTMLElement)) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'br') return '\n';
  if (tag === 'input' && (node as HTMLInputElement).type === 'checkbox') return '';
  if (tag === 'img') return `![${escapeText(node.getAttribute('alt') ?? '')}](${node.getAttribute('src') ?? ''}${titleSuffix(node)})`;
  if (tag === 'code' && node.parentElement?.tagName !== 'PRE') {
    const code = node.textContent ?? '';
    const fence = code.includes('`') ? '``' : '`';
    return `${fence}${code}${fence}`;
  }
  const body = children(node);
  if (tag === 'strong' || tag === 'b') return `**${body}**`;
  if (tag === 'em' || tag === 'i') return `*${body}*`;
  if (tag === 'del' || tag === 's' || tag === 'strike') return `~~${body}~~`;
  if (tag === 'a') {
    const href = node.getAttribute('href') ?? '';
    if (href.startsWith('#mind-map-node:')) return node.hasAttribute('data-wiki-link') ? `[[${node.textContent ?? ''}]]` : `[${body}](${href})`;
    return href ? `[${body}](${href}${titleSuffix(node)})` : body;
  }
  return body;
}

function list(node: HTMLElement, indent = 0): string {
  const numbered = node.tagName === 'OL';
  const lines: string[] = [];
  let number = node.hasAttribute('start') ? Number(node.getAttribute('start')) : 1;
  for (const child of node.children) {
    if (child.tagName !== 'LI') continue;
    const item = child as HTMLElement;
    const checkbox = item.querySelector(':scope > input[type="checkbox"]') as HTMLInputElement | null;
    const content = [...item.childNodes].filter((part) => !(part instanceof HTMLInputElement) && !(part instanceof HTMLElement && /^(UL|OL)$/.test(part.tagName)));
    const body = content.map(inline).join('').trim().replace(/\n+/g, ' ');
    const marker = numbered ? `${number++}. ` : '- ';
    lines.push(`${' '.repeat(indent)}${marker}${checkbox ? `[${checkbox.checked ? 'x' : ' '}] ` : ''}${body}`);
    for (const nested of item.children) if (nested.tagName === 'UL' || nested.tagName === 'OL') lines.push(list(nested as HTMLElement, indent + marker.length));
  }
  return lines.join('\n');
}

function table(node: HTMLElement): string {
  const tableRows = [...node.querySelectorAll('tr')];
  const rows = tableRows.map((row) => [...row.children]
    .filter((cell) => cell.tagName === 'TH' || cell.tagName === 'TD')
    .map((cell) => children(cell).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim()));
  if (!rows.length) return '';
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`;
  const alignment = Array.from({ length: width }, (_, index) => {
    const cell = tableRows[0].children[index] as HTMLElement | undefined;
    const align = cell?.getAttribute('align') ?? cell?.style.textAlign;
    return align === 'left' ? ':---' : align === 'right' ? '---:' : align === 'center' ? ':---:' : '---';
  });
  return [line(rows[0]), line(alignment), ...rows.slice(1).map(line)].join('\n');
}

function block(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeText(node.textContent ?? '').trim();
  if (!(node instanceof HTMLElement)) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'ul' || tag === 'ol') return list(node);
  if (/^h[1-6]$/.test(tag)) return `${'#'.repeat(Number(tag[1]))} ${children(node).trim()}`;
  if (tag === 'pre') {
    const code = node.querySelector('code')?.textContent ?? node.textContent ?? '';
    const language = (node.getAttribute('data-source-language') ?? node.getAttribute('data-language') ?? '').replace(/[^\w+-]/g, '');
    const fence = code.includes('```') ? '````' : '```';
    return `${fence}${language}\n${code}\n${fence}`;
  }
  if (tag === 'blockquote') return [...node.childNodes].map(block).filter(Boolean).join('\n\n').split('\n').map((line) => `> ${line}`).join('\n');
  if (tag === 'hr') return '---';
  if (tag === 'table') return table(node);
  if (tag === 'p' || tag === 'div') return children(node).trim()
    .replace(/^([ \t]{0,3})(#{1,6}|[-+>])(?=\s)/gm, '$1\\$2')
    .replace(/^([ \t]{0,3})(\d+)([.)])(?=\s)/gm, '$1$2\\$3');
  return children(node).trim();
}

export function visualDomToMarkdown(root: HTMLElement): string {
  return [...root.childNodes].map(block).filter(Boolean).join('\n\n').trim();
}
