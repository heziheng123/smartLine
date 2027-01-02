export interface SyncBackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitterRatio?: number;
  minMs?: number;
  maxExponent?: number;
}

const DEFAULT_SYNC_BACKOFF: Required<SyncBackoffOptions> = {
  baseMs: 1_000,
  maxMs: 30_000,
  jitterRatio: 0.2,
  minMs: 500,
  maxExponent: 5,
};

/**
 * Exponential backoff with bounded jitter shared by background sync loops
 * (workspace queue, review outbox, whiteboard directory, note room reconnect)
 * so a failing endpoint is retried with the same pacing everywhere.
 */
export function syncBackoffDelay(attempt: number, options: SyncBackoffOptions = {}, random: () => number = Math.random): number {
  const { baseMs, maxMs, jitterRatio, minMs, maxExponent } = { ...DEFAULT_SYNC_BACKOFF, ...options };
  const exponent = Math.min(Math.max(Math.trunc(attempt) || 0, 0), maxExponent);
  const exponential = Math.min(maxMs, baseMs * (2 ** exponent));
  const jitter = Math.round(exponential * jitterRatio * (random() * 2 - 1));
  return Math.max(Math.min(minMs, maxMs), Math.min(maxMs, exponential + jitter));
}
