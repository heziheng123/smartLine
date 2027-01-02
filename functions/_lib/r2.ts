import type { AuthEnv } from './session.ts';

export interface R2StoredObject {
  body: ReadableStream<Uint8Array>;
  httpEtag?: string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

export interface SmartLineR2Bucket {
  put(key: string, value: ReadableStream<Uint8Array> | ArrayBuffer | string, options?: {
    httpMetadata?: { contentType?: string };
    customMetadata?: Record<string, string>;
    onlyIf?: Headers | { etagMatches?: string; etagDoesNotMatch?: string };
  }): Promise<unknown>;
  get(key: string): Promise<R2StoredObject | null>;
  delete(key: string): Promise<void>;
  list?(options: { prefix: string; cursor?: string }): Promise<{
    objects: Array<{ key: string; uploaded?: Date }>;
    truncated: boolean;
    cursor?: string;
  }>;
}

export interface StorageEnv extends AuthEnv {
  SMARTLINE_R2?: SmartLineR2Bucket;
}

export function safeObjectId(value: string): string | null {
  return /^[a-zA-Z0-9_-]{8,128}$/.test(value) ? value : null;
}

export function archiveKey(userId: string, period: string): string {
  return `users/${userId}/archives/${period}.json`;
}

export function workspaceHistoryPrefix(userId: string): string {
  return `users/${userId}/workspace-history/`;
}

export function workspaceHistoryKey(userId: string, date: string): string {
  return `${workspaceHistoryPrefix(userId)}${date}.json`;
}

/** Extracts the YYYY-MM-DD date from a workspace history object key, or null
 * when the key is not a valid daily history entry. */
export function workspaceHistoryDateFromKey(prefix: string, key: string): string | null {
  if (!key.startsWith(prefix) || !key.endsWith('.json')) return null;
  const date = key.slice(prefix.length, -'.json'.length);
  return /^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(date) ? date : null;
}

export async function readLimitedBody(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}
