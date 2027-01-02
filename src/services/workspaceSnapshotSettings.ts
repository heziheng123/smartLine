/**
 * Settings shared by the auto recovery point scheduler and the time-point panel.
 *
 * The interval is stored as minutes in localStorage so it is shared across tabs
 * and survives reloads. Reads fall back to the default for missing or invalid
 * values so a corrupted entry can never disable automatic recovery points.
 */

export const AUTO_SNAPSHOT_INTERVAL_KEY = 'smart-line-auto-snapshot-interval-minutes';
export const LAST_AUTO_SNAPSHOT_KEY = 'smart-line-last-auto-snapshot-at';
export const AUTO_SNAPSHOT_SETTINGS_EVENT = 'smart-line-auto-snapshot-settings-changed';

let snapshotOwner: string | undefined;

export function setWorkspaceSnapshotOwner(owner?: string): void {
  snapshotOwner = owner;
}

export function getWorkspaceSnapshotOwner(): string | undefined {
  return snapshotOwner;
}

export function workspaceSnapshotStorageKey(key: string): string {
  return snapshotOwner ? `${key}:${snapshotOwner}` : key;
}

export const DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES = 6 * 60;
export const MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES = 5;
export const MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES = 7 * 24 * 60;

export function isValidAutoSnapshotIntervalMinutes(value: number): boolean {
  return Number.isInteger(value)
    && value >= MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES
    && value <= MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES;
}

export function normalizeAutoSnapshotIntervalMinutes(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return isValidAutoSnapshotIntervalMinutes(parsed) ? parsed : DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES;
}

export function readAutoSnapshotIntervalMinutes(): number {
  try {
    return normalizeAutoSnapshotIntervalMinutes(localStorage.getItem(workspaceSnapshotStorageKey(AUTO_SNAPSHOT_INTERVAL_KEY)));
  } catch {
    return DEFAULT_AUTO_SNAPSHOT_INTERVAL_MINUTES;
  }
}

export function readAutoSnapshotIntervalMs(): number {
  return readAutoSnapshotIntervalMinutes() * 60_000;
}

/** Saves the interval in minutes. Returns a user-facing error message when the
 * value is invalid, or null when the setting was stored. */
export function saveAutoSnapshotIntervalMinutes(minutes: number): string | null {
  if (!Number.isFinite(minutes) || !Number.isInteger(minutes)) return '请输入整数。';
  if (minutes < MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES) {
    return `间隔最短为 ${MIN_AUTO_SNAPSHOT_INTERVAL_MINUTES} 分钟。`;
  }
  if (minutes > MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES) {
    return `间隔最长为 ${MAX_AUTO_SNAPSHOT_INTERVAL_MINUTES / 1440} 天。`;
  }
  try {
    localStorage.setItem(workspaceSnapshotStorageKey(AUTO_SNAPSHOT_INTERVAL_KEY), String(minutes));
  } catch {
    return '无法保存设置，请检查浏览器是否禁用了本地存储。';
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTO_SNAPSHOT_SETTINGS_EVENT));
  }
  return null;
}

export function describeAutoSnapshotInterval(minutes: number): string {
  const safe = normalizeAutoSnapshotIntervalMinutes(minutes);
  if (safe % 1440 === 0) return `${safe / 1440} 天`;
  if (safe % 60 === 0) return `${safe / 60} 小时`;
  return `${safe} 分钟`;
}
