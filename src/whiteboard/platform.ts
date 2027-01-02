/**
 * Platform capabilities the whiteboard sync pipeline must not assume exist.
 *
 * Desktop Chrome on localhost/HTTPS has `AbortSignal.timeout`, `crypto.randomUUID`,
 * `crypto.subtle` and `navigator.locks`. Older iPadOS Safari, non-secure contexts
 * (http://192.168.x.x), private windows or suspended tabs may lack any of them.
 * Every helper here degrades instead of throwing, so the same sync code works on
 * both ends.
 */

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let index = 0; index < bytes.length; index += 1) hex += HEX[bytes[index]!];
  return hex;
}

type CryptoLike = {
  randomUUID?: () => string;
  getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
  subtle?: { digest?: (algorithm: string, data: BufferSource) => Promise<ArrayBuffer> };
};

function browserCrypto(): CryptoLike | undefined {
  try {
    return typeof globalThis !== 'undefined' && 'crypto' in globalThis ? globalThis.crypto as unknown as CryptoLike : undefined;
  } catch {
    return undefined;
  }
}

function mathRandomBytes(bytes: Uint8Array): void {
  // Last resort only: uniqueness, not cryptographic strength, is what callers need.
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
}

export function randomUUID(): string {
  const source = browserCrypto();
  if (typeof source?.randomUUID === 'function') {
    try {
      return source.randomUUID();
    } catch {
      // Some engines expose the method but reject it outside a secure context.
    }
  }
  const bytes = new Uint8Array(16);
  if (typeof source?.getRandomValues === 'function') {
    try {
      source.getRandomValues(bytes);
    } catch {
      mathRandomBytes(bytes);
    }
  } else {
    mathRandomBytes(bytes);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = toHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotateRight = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

/** Pure JS SHA-256 for browsers without `crypto.subtle` (non-secure contexts, old engines). */
export function sha256HexPure(data: Uint8Array): string {
  const length = data.length;
  const paddedLength = Math.ceil((length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLength = length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index += 1) {
      const w15 = w[index - 15]!;
      const w2 = w[index - 2]!;
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3);
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10);
      w[index] = (w[index - 16]! + s0 + w[index - 7]! + s1) >>> 0;
    }
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[index]! + w[index]!) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e;
      e = (d + t1) >>> 0;
      d = c; c = b; b = a;
      a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0]! + a) >>> 0;
    state[1] = (state[1]! + b) >>> 0;
    state[2] = (state[2]! + c) >>> 0;
    state[3] = (state[3]! + d) >>> 0;
    state[4] = (state[4]! + e) >>> 0;
    state[5] = (state[5]! + f) >>> 0;
    state[6] = (state[6]! + g) >>> 0;
    state[7] = (state[7]! + h) >>> 0;
  }
  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  for (let index = 0; index < 8; index += 1) digestView.setUint32(index * 4, state[index]!);
  return toHex(digest);
}

/**
 * Hex SHA-256 digest used as the image content key. Must match the server and
 * every other device, so the subtle fallback computes the exact same hash.
 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const subtle = browserCrypto()?.subtle;
  if (typeof subtle?.digest === 'function') {
    try {
      return toHex(new Uint8Array(await subtle.digest('SHA-256', data as unknown as BufferSource)));
    } catch {
      // Fall through to the pure JS implementation below.
    }
  }
  return sha256HexPure(data);
}

/** `fetch` with a deadline that does not depend on `AbortSignal.timeout` (Safari < 16). */
export async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit, timeoutMs: number): Promise<Response> {
  if (typeof AbortController !== 'function') return fetch(input, init);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒无响应）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const LOCK_WAIT_MS = 8_000;

/**
 * Serialize writes across tabs with `navigator.locks` when available, but never
 * let a missing, throwing or hung lock layer stop the whiteboard from saving.
 */
export async function withBrowserLock<T>(name: string, operation: () => Promise<T>, timeoutMs = LOCK_WAIT_MS): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (!locks || typeof locks.request !== 'function') return operation();
  let started = false;
  let abandoned = false;
  const guarded = () => {
    if (abandoned) return undefined as T;
    started = true;
    return operation();
  };
  const request = locks.request(name, guarded) as Promise<T>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    request.then((value) => ({ kind: 'done' as const, value }), (error: unknown) => ({ kind: 'error' as const, error })),
    new Promise<{ kind: 'timeout' }>((resolve) => { timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome.kind === 'done') return outcome.value;
  if (outcome.kind === 'error') {
    // The lock manager itself refused (sandboxed frame, opaque origin, ...).
    if (!started) return operation();
    throw outcome.error;
  }
  if (started) return request;
  abandoned = true;
  console.warn(`[白板存储] 等待写入锁 ${name} 超时，改为直接写入。`);
  return operation();
}
