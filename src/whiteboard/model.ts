export interface BoardElement {
  id: string;
  type: string;
  index?: string | null;
  fileId?: string | null;
  isDeleted?: boolean;
  [key: string]: unknown;
}

export interface BoardImage {
  id: string;
  mimeType: string;
  dataURL: string;
  created: number;
}

export interface BoardContent<File = BoardImage> {
  id: string;
  title: string;
  updatedAt: number;
  elements: BoardElement[];
  settings: Record<string, unknown>;
  files: Record<string, File>;
}

export type CloudBoard = BoardContent<string>;
export const BOARD_BYTES = 8 * 1024 * 1024;
export const IMAGE_BYTES = 16 * 1024 * 1024;

export const boardIdIsValid = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(id);
const elementIdIsValid = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);
export const imageKeyIsValid = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const owns = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

export function imageIsValid(value: unknown): value is BoardImage {
  return record(value) && elementIdIsValid(value.id) && typeof value.created === 'number'
    && Number.isFinite(value.created) && typeof value.mimeType === 'string'
    && /^image\/(png|jpeg|gif|webp|svg\+xml|bmp|avif|x-icon)$/.test(value.mimeType)
    && typeof value.dataURL === 'string' && value.dataURL.startsWith(`data:${value.mimeType};base64,`)
    && /^[a-zA-Z0-9+/]+={0,2}$/.test(value.dataURL.slice(value.dataURL.indexOf(',') + 1));
}

export function parseBoard<File>(value: unknown, validFile: (value: unknown) => value is File): BoardContent<File> | null {
  if (!record(value) || !boardIdIsValid(value.id) || typeof value.title !== 'string' || value.title.length > 120
    || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)
    || !Array.isArray(value.elements) || !record(value.settings) || !record(value.files)) return null;
  const ids = new Set<string>();
  for (const element of value.elements) {
    if (!record(element) || !elementIdIsValid(element.id) || typeof element.type !== 'string'
      || ids.has(element.id) || (element.fileId != null && !elementIdIsValid(element.fileId))) return null;
    ids.add(element.id);
  }
  for (const [id, file] of Object.entries(value.files)) {
    if (!elementIdIsValid(id) || !validFile(file)) return null;
  }
  return { id: value.id, title: value.title, updatedAt: value.updatedAt,
    elements: value.elements as BoardElement[], settings: value.settings, files: value.files as Record<string, File> };
}

export function boardContentIsEqual<File>(first: BoardContent<File>, second: BoardContent<File>): boolean {
  return equal(first.title, second.title) && equal(first.elements, second.elements)
    && equal(first.settings, second.settings) && equal(first.files, second.files);
}

function equal(first: unknown, second: unknown): boolean {
  return first === second || (
    Array.isArray(first) && Array.isArray(second)
      ? first.length === second.length && first.every((item, index) => equal(item, second[index]))
      : record(first) && record(second)
        && Object.keys(first).length === Object.keys(second).length
        && Object.keys(first).every((key) => owns(second, key) && equal(first[key], second[key]))
  );
}

export function mergeBoardContent<File>(
  base: BoardContent<File>,
  local: BoardContent<File>,
  remote: BoardContent<File>,
): { board: BoardContent<File>; conflict: boolean } {
  let conflict = false;
  const mergeValue = <T,>(before: T, ours: T, theirs: T): T => {
    if (equal(ours, theirs) || equal(before, theirs)) return ours;
    if (!equal(before, ours)) conflict = true;
    return theirs;
  };
  const mergeEntries = <T,>(before: Record<string, T>, ours: Record<string, T>, theirs: Record<string, T>) => {
    return Object.fromEntries([...new Set([...Object.keys(theirs), ...Object.keys(ours)])].flatMap((key) => {
      const value = mergeValue(owns(before, key) ? before[key] : undefined,
        owns(ours, key) ? ours[key] : undefined, owns(theirs, key) ? theirs[key] : undefined);
      return value === undefined ? [] : [[key, value]];
    }));
  };
  const byId = (elements: BoardElement[]) => Object.fromEntries(elements.map((element) => [element.id, element]));
  const elements = Object.values(mergeEntries(byId(base.elements), byId(local.elements), byId(remote.elements)));
  if (elements.every((element) => typeof element.index === 'string')) {
    elements.sort((a, b) => a.index! < b.index! ? -1 : a.index! > b.index! ? 1 : 0);
  }
  const board = {
    ...remote,
    title: mergeValue(base.title, local.title, remote.title),
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    elements,
    settings: mergeEntries(base.settings, local.settings, remote.settings),
    files: mergeEntries(base.files, local.files, remote.files),
  };
  return { board, conflict };
}

export async function imageContentKey(image: BoardImage): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify(image));
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
