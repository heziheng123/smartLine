import type { Json } from '@liveblocks/client';
import { workspaceValuesEqual } from './workspaceSyncCore';

interface Revision {
  revision: number;
  root: Record<string, unknown>;
}

let account: string | undefined;
let accountRequests = new AbortController();

export function setWorkspaceServerAccount(owner?: string): void {
  if (account === owner) return;
  accountRequests.abort();
  accountRequests = new AbortController();
  account = owner;
}

export function canProbeWorkspaceServer(room: string, pinned: boolean): boolean {
  return Boolean(account && room.startsWith(`workspace-${account}-`)
    && (pinned || import.meta.env.VITE_WORKSPACE_SERVER_SYNC === 'true'));
}

export class WorkspaceServerRoom {
  private state: Revision | null = null;
  private commit: Promise<void> | null = null;
  private staged: Record<string, unknown> | null = null;

  private readonly root = {
    toJSON: () => this.state?.root ?? {},
    set: (key: string, value: Json) => { this.writableRoot()[key] = value; },
    delete: (key: string) => { delete this.writableRoot()[key]; },
  };

  constructor(readonly id: string, private readonly owner: string, private readonly session: AbortSignal) {}

  getStatus() {
    return this.session.aborted ? 'disconnected' : 'connected';
  }

  getRevision(): number | undefined {
    return this.state?.revision;
  }

  private writableRoot() {
    if (!this.staged) throw new Error('云端工作区只能在提交批次中修改。');
    return this.staged;
  }

  private request(init: RequestInit): Promise<Response> {
    return fetch(`/api/workspace-sync/${encodeURIComponent(this.id)}`, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
      headers: { ...init.headers, 'Content-Type': 'application/json', 'X-SmartLine-Account': this.owner },
      signal: AbortSignal.any([this.session, AbortSignal.timeout(15_000)]),
    });
  }

  async refresh(): Promise<boolean> {
    const response = await this.request({
      method: 'GET',
      headers: this.state ? { 'If-None-Match': `"workspace-${this.state.revision}"` } : {},
    });
    if (response.status === 304 && this.state) return true;
    if (response.status === 404 && response.headers.get('X-SmartLine-Workspace-Sync') === '1') return false;
    if (!response.ok) throw new Error(`读取工作区服务端版本失败（${response.status}）。本机修改仍保留。`);
    const next = await response.json() as Partial<Revision>;
    if (this.session.aborted || typeof next.revision !== 'number' || !Number.isSafeInteger(next.revision)
      || !next.root || typeof next.root !== 'object' || Array.isArray(next.root)) {
      throw new Error('工作区服务端回执无效或账号已切换。');
    }
    if (!this.state || next.revision >= this.state.revision) this.state = next as Revision;
    return true;
  }

  async getStorage() {
    await this.waitForStorageCommit();
    if (!await this.refresh()) throw new Error('此工作区的服务端同步已暂停。');
    return { root: this.root };
  }

  batch(mutate: () => void): void {
    if (!this.state || this.commit) throw new Error('云端工作区尚未就绪或已有写入进行中。');
    const state = this.state;
    const next = { ...state.root };
    this.staged = next;
    try { mutate(); } finally { this.staged = null; }
    const set = Object.fromEntries(Object.entries(next).filter(([key, value]) => !workspaceValuesEqual(state.root[key], value)));
    const remove = Object.keys(state.root).filter((key) => !Object.prototype.hasOwnProperty.call(next, key));
    if (!Object.keys(set).length && !remove.length) return;
    const body = JSON.stringify({ revision: state.revision, operationId: crypto.randomUUID(), set, remove });
    this.commit = this.write(body, state.revision, next);
    void this.commit.catch(() => undefined);
  }

  private async write(body: string, baseRevision: number, root: Record<string, unknown>): Promise<void> {
    let response: Response;
    try {
      response = await this.request({ method: 'PUT', body });
    } catch (error) {
      if (this.session.aborted) throw error;
      // The write may have committed before the connection failed. Retry the
      // exact operation ID so the server can return its durable receipt.
      response = await this.request({ method: 'PUT', body });
    }
    if (response.status === 409) throw new Error('另一台设备已更新工作区，将重新读取并合并本机修改。');
    if (!response.ok) throw new Error(`工作区服务端确认失败（${response.status}）。本机修改仍保留。`);
    const receipt = await response.json() as { revision?: unknown };
    if (receipt.revision !== baseRevision + 1 || this.session.aborted) {
      throw new Error('工作区回执与本次提交不匹配，本机修改仍保留。');
    }
    this.state = { revision: receipt.revision, root };
  }

  async waitForStorageCommit(): Promise<void> {
    const commit = this.commit;
    if (!commit) return;
    try { await commit; } finally { if (this.commit === commit) this.commit = null; }
  }
}

export async function openWorkspaceServerRoom(id: string, pinned = false): Promise<WorkspaceServerRoom | null> {
  if (!account || !canProbeWorkspaceServer(id, pinned)) {
    if (pinned) throw new Error('请使用原账号登录，恢复工作区服务端同步。');
    return null;
  }
  const room = new WorkspaceServerRoom(id, account, accountRequests.signal);
  if (await room.refresh()) return room;
  if (pinned) throw new Error('服务端工作区暂不可用，已保留待同步修改。');
  return null;
}
