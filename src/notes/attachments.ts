import localforage from 'localforage';

const storage = localforage.createInstance({ name: 'smartline-note-attachments', driver: localforage.INDEXEDDB });
const assetPattern = /attachments\/([0-9a-f-]{36})--([a-zA-Z0-9_.%-]+)/g;
const imageTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
type Attachment = { blob: Blob; pending: boolean };

export function attachmentPaths(text: string) {
  return [...new Set(Array.from(text.matchAll(assetPattern), match => match[0]))];
}

export function attachmentFromPath(path: string) {
  const match = /^(?:\.\.\/)*attachments\/([0-9a-f-]{36})--([a-zA-Z0-9_.%-]+)$/.exec(path);
  if (!match) return undefined;
  const extension = match[2].split('.').pop()?.toLowerCase() ?? '';
  const type = imageTypes[extension];
  return { id: match[1], path: `attachments/${match[1]}--${match[2]}`, type };
}

function storageKey(owner: string | undefined, id: string) {
  return `${owner ?? 'local'}/${id}`;
}

async function requestAttachment(owner: string, id: string, blob?: Blob) {
  return fetch(`/api/note-attachments/${id}`, {
    method: blob ? 'PUT' : 'GET', headers: { 'X-SmartLine-Account': owner },
    body: blob, signal: AbortSignal.timeout(15000),
  });
}

export async function saveAttachments(owner: string | undefined, files: File[]) {
  if (files.some(file => file.size === 0 || file.size > 20 * 1024 * 1024)) throw new Error('附件必须大于 0 字节且不超过 20 MB。');
  const links = await Promise.all(files.map(async file => {
    const id = crypto.randomUUID();
    const raw = file.name || '截图.png';
    let name = raw.slice(0, 120).replace(/[^\p{L}\p{N}._-]/gu, '_');
    const imageExtension = Object.keys(imageTypes).find(extension => imageTypes[extension] === file.type);
    if (imageExtension && !imageTypes[name.split('.').pop()?.toLowerCase() ?? '']) name += '.' + imageExtension;
    const path = `attachments/${id}--${encodeURIComponent(name)}`;
    await storage.setItem<Attachment>(storageKey(owner, id), { blob: file, pending: !!owner });
    return `${attachmentFromPath(path)?.type ? '!' : ''}[${raw.replace(/[[\]\\\r\n]/g, ' ')}](${path})`;
  }));
  if (owner && links.length) {
    try { localStorage.setItem(`smartline.notes.attachments.pending.${owner}`, '1'); } catch { /* Upload records are still in IndexedDB. */ }
  }
  return links;
}

export async function readAttachment(owner: string | undefined, path: string) {
  const asset = attachmentFromPath(path);
  if (!asset) throw new Error('附件路径无效。');
  const key = storageKey(owner, asset.id);
  let item = await storage.getItem<Attachment>(key);
  if (!item && owner) {
    const response = await requestAttachment(owner, asset.id);
    if (!response.ok) throw new Error('附件尚未同步到此设备。');
    item = { blob: await response.blob(), pending: false };
    await storage.setItem(key, item);
  }
  if (!item) throw new Error('本机没有此附件。');
  return item.blob.slice(0, item.blob.size, asset.type ?? 'application/octet-stream');
}

const uploads = new Map<string, Promise<{ pending: number; failed: number }>>();

export function syncAttachments(owner?: string): Promise<{ pending: number; failed: number }> {
  if (!owner) return Promise.resolve({ pending: 0, failed: 0 });
  const active = uploads.get(owner);
  if (active) return active.then(() => syncAttachments(owner));
  const run = (async () => {
    let pending = 0;
    let failed = 0;
    for (const key of await storage.keys()) {
      if (!key.startsWith(owner + '/')) continue;
      const item = await storage.getItem<Attachment>(key);
      if (!item?.pending) continue;
      if (!navigator.onLine) { pending++; continue; }
      try {
        const response = await requestAttachment(owner, key.slice(owner.length + 1), item.blob);
        if (!response.ok) throw new Error('Upload failed.');
        await storage.setItem<Attachment>(key, { ...item, pending: false });
      } catch { failed++; }
    }
    if (!pending && !failed) {
      try { localStorage.removeItem(`smartline.notes.attachments.pending.${owner}`); } catch { /* Retry remains safe. */ }
    }
    return { pending, failed };
  })().finally(() => uploads.delete(owner));
  uploads.set(owner, run);
  return run;
}
