import type { WorkspaceBackup } from './workspaceBackup';
import { hashWorkspaceBackup } from './workspaceSyncCore';
import { getWorkspaceSnapshotOwner } from './workspaceSnapshotSettings';

export interface WorkspaceDailyHistory {
  version: 1;
  date: string;
  savedAt: string;
  hash: string;
  backup: WorkspaceBackup;
}

const savedDates = new Set<string>();
const pendingDates = new Map<string, Promise<void>>();

export function currentWorkspaceHistoryDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function assertDate(date: string): void {
  if (!/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(date)) throw new Error('历史日期必须使用 YYYY-MM-DD。');
}

async function requestHistoryPath(path: string, init: RequestInit, owner = getWorkspaceSnapshotOwner()): Promise<Response> {
  if (owner !== getWorkspaceSnapshotOwner()) throw new Error('云端工作区历史所属账号已切换。');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15_000);
  try {
    const headers = new Headers(init.headers);
    if (owner) headers.set('X-SmartLine-Account', owner);
    const response = await fetch(path, {
      ...init,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (owner !== getWorkspaceSnapshotOwner()) throw new Error('云端工作区历史所属账号已切换。');
    return response;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('云端工作区历史请求超时。');
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

async function requestHistory(date: string, init: RequestInit, owner = getWorkspaceSnapshotOwner()): Promise<Response> {
  return await requestHistoryPath(`/api/workspace-history/${date}`, init, owner);
}

export async function saveWorkspaceDailyHistory(
  backup: WorkspaceBackup,
  date = currentWorkspaceHistoryDate(),
  owner = getWorkspaceSnapshotOwner(),
): Promise<void> {
  assertDate(date);
  const current = await requestHistory(date, { method: 'HEAD' }, owner);
  if (current.status !== 404 && !current.ok) {
    throw new Error((await current.json().catch(() => null))?.error || '无法检查云端工作区历史版本。');
  }
  const etag = current.headers.get('ETag');
  if (current.ok && !etag) throw new Error('云端工作区历史缺少版本标识，已停止覆盖。');
  const history: WorkspaceDailyHistory = {
    version: 1,
    date,
    savedAt: new Date().toISOString(),
    hash: await hashWorkspaceBackup(backup),
    backup,
  };
  const response = await requestHistory(date, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
    },
    body: JSON.stringify(history),
  }, owner);
  if (response.status === 409) throw new Error('另一台设备刚刚更新了今天的工作区历史，请重试。');
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '保存云端工作区历史失败。');
}

export async function saveWorkspaceDailyHistoryOnce(backup: WorkspaceBackup, owner = getWorkspaceSnapshotOwner()): Promise<void> {
  const date = currentWorkspaceHistoryDate();
  const key = `${owner ?? ''}:${date}`;
  if (savedDates.has(key)) return;
  let pending = pendingDates.get(key);
  if (!pending) {
    pending = saveWorkspaceDailyHistory(backup, date, owner)
      .then(() => { savedDates.add(key); })
      .finally(() => { pendingDates.delete(key); });
    pendingDates.set(key, pending);
  }
  await pending;
}

export async function loadWorkspaceDailyHistory(date: string): Promise<WorkspaceDailyHistory> {
  assertDate(date);
  const response = await requestHistory(date, {});
  if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || '读取云端工作区历史失败。');
  return await response.json() as WorkspaceDailyHistory;
}

/** Lists the dates (newest first) that have a cloud daily recovery point. */
export async function listWorkspaceDailyHistoryDates(): Promise<string[]> {
  const response = await requestHistoryPath('/api/workspace-history', {});
  if (!response.ok) {
    throw new Error((await response.json().catch(() => null))?.error || '读取云端恢复点列表失败。');
  }
  const data = await response.json() as { dates?: unknown };
  if (!Array.isArray(data.dates)) return [];
  const valid = data.dates.filter((item): item is string => (
    typeof item === 'string' && /^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(item)
  ));
  return [...new Set(valid)].sort().reverse();
}

