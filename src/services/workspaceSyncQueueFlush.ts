import {
  readPendingWorkspaceSync,
  WORKSPACE_QUEUE_EVENT,
  WORKSPACE_QUEUE_ERROR_EVENT,
  type WorkspaceQueueErrorDetail,
  type WorkspaceQueueErrorKind,
} from './workspaceSyncQueueCore';
import { recordWorkspaceSyncFailure, recordWorkspaceSyncRetry, clearWorkspaceSyncRetry } from './workspaceSyncDiagnostics';
import { setWorkspaceSyncRuntimeOutcome, beginWorkspaceSyncActivity } from './workspaceSyncRuntime';
import { isCurrentTabSyncLeader } from './workspaceTabCoordinator';
import { syncBackoffDelay } from './syncBackoff';

export interface WorkspaceSyncSettingsReader {
  (): { architecture: 'legacy' | 'unified' };
}

export interface WorkspaceQueueFlushResult {
  applied: number;
  conflict: boolean;
  /**
   * True when no connected room was available, so nothing was uploaded. The
   * durable queue is untouched and must not be reported as cloud-confirmed.
   */
  skipped?: boolean;
}

export interface WorkspaceQueueFlushRuntime {
  /** The single in-flight flush promise, shared by every caller. */
  getInFlight: () => Promise<WorkspaceQueueFlushResult> | null;
  setInFlight: (value: Promise<WorkspaceQueueFlushResult> | null) => void;
  /** The connection-level activity, when a connection is already running. */
  isConnecting: () => boolean;
  /** Starts the real flush. */
  flushInternal: () => Promise<WorkspaceQueueFlushResult>;
  /** Reconnects the configured workspace before retrying, if necessary. */
  resumeWorkspace: () => Promise<unknown>;
  /** Reads the architecture so a legacy workspace ignores queue events. */
  readArchitecture: () => 'legacy' | 'unified';
}

export const QUEUE_FLUSH_LEADING_MS = 75;
export const QUEUE_FLUSH_TRAILING_MS = 250;
export const QUEUE_FLUSH_MAX_WAIT_MS = 1_000;
/** Exponential backoff (with jitter) for transport/confirmation failures. */
const QUEUE_RETRY_BASE_MS = 1_000;
const QUEUE_RETRY_MAX_MS = 30_000;

let queueListenerStarted = false;
let queueFlushTimer: number | null = null;
let queueFlushTimerMode: 'leading' | 'trailing' | null = null;
let queueFlushMaxWaitAt: number | null = null;
let queueFlushLastChangeAt: number | null = null;
let queueFlushFollowUpPending = false;
let queueRetryTimer: number | null = null;
let queueRetryAttempt = 0;

let runtime: WorkspaceQueueFlushRuntime | null = null;

export function configureWorkspaceQueueFlush(next: WorkspaceQueueFlushRuntime): void {
  runtime = next;
}

function requireRuntime(): WorkspaceQueueFlushRuntime {
  if (!runtime) throw new Error('workspace queue flush runtime 尚未配置。');
  return runtime;
}

export function classifyQueueFlushFailure(error: unknown): WorkspaceQueueErrorKind {
  if (error instanceof Error) {
    const named = (error as Error & { workspaceQueueErrorKind?: WorkspaceQueueErrorKind }).workspaceQueueErrorKind;
    if (named) return named;
    if (error.message.includes('本机同步队列持续变化')) return 'flush_restart_exhausted';
    if (error.message.includes('云端工作区持续变化')) return 'cloud_drift_exhausted';
  }
  return 'flush_failed';
}

export function reportQueueFlushFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : '待同步数据补传失败，请保持页面开启并重试。';
  const detail: WorkspaceQueueErrorDetail = { kind: classifyQueueFlushFailure(error), message };
  recordWorkspaceSyncFailure(message);
  if (detail.kind === 'flush_failed') {
    const retryScheduled = scheduleWorkspaceQueueRetry();
    setWorkspaceSyncRuntimeOutcome(
      'idle',
      retryScheduled ? '云端确认暂时失败，正在自动重试。' : '云端确认暂时失败，本机修改仍安全保留。',
      message,
    );
  } else {
    setWorkspaceSyncRuntimeOutcome('error', message, message);
  }
  window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_ERROR_EVENT, { detail }));
}

/** Exponential backoff with ±20 % jitter, capped at 30 s. */
export function workspaceQueueRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  return syncBackoffDelay(attempt, { baseMs: QUEUE_RETRY_BASE_MS, maxMs: QUEUE_RETRY_MAX_MS }, random);
}

function clearScheduledWorkspaceQueueFlush(): void {
  if (queueFlushTimer) window.clearTimeout(queueFlushTimer);
  queueFlushTimer = null;
  queueFlushTimerMode = null;
}

/** Clear a cancelled connection's entire scheduler generation, not just its timer. */
export function resetWorkspaceQueueFlushSchedule(resetRetry = true): void {
  clearScheduledWorkspaceQueueFlush();
  queueFlushMaxWaitAt = null;
  queueFlushLastChangeAt = null;
  queueFlushFollowUpPending = false;
  if (resetRetry) resetWorkspaceQueueRetry();
}

export function resetWorkspaceQueueRetry(): void {
  if (queueRetryTimer) window.clearTimeout(queueRetryTimer);
  queueRetryTimer = null;
  queueRetryAttempt = 0;
  clearWorkspaceSyncRetry();
}

export function scheduleWorkspaceQueueRetry(): boolean {
  if (queueRetryTimer || (typeof navigator !== 'undefined' && !navigator.onLine)) return false;
  // Upload failures are transport failures, not edit failures. Keep the
  // durable outbox draining in the background with exponential backoff and
  // jitter so retries never pile up into a storm against a slow connection.
  const delayMs = workspaceQueueRetryDelayMs(queueRetryAttempt);
  const attempt = ++queueRetryAttempt;
  recordWorkspaceSyncRetry(attempt, delayMs);
  queueRetryTimer = window.setTimeout(() => {
    queueRetryTimer = null;
    // Only the sync leader owns the room connection; a tab that lost
    // leadership must not reconnect on its own retry.
    if (!isCurrentTabSyncLeader()) {
      resetWorkspaceQueueRetry();
      return;
    }
    void (async () => {
      if (!await readPendingWorkspaceSync()) {
        resetWorkspaceQueueRetry();
        return;
      }
      try {
        await requireRuntime().resumeWorkspace();
        await flushWorkspaceQueue();
        if (await readPendingWorkspaceSync()) scheduleWorkspaceQueueRetry();
        else resetWorkspaceQueueRetry();
      } catch (error) {
        reportQueueFlushFailure(error);
      }
    })();
  }, delayMs);
  return true;
}

function runScheduledWorkspaceQueueFlush(): void {
  queueFlushTimer = null;
  queueFlushTimerMode = null;
  // This deadline belongs to the batch about to leave the browser. Changes
  // observed while it is in flight receive their own trailing/max-wait window.
  queueFlushMaxWaitAt = null;
  void flushWorkspaceQueue().catch(reportQueueFlushFailure);
}

function armWorkspaceQueueFlush(delayMs: number, mode: 'leading' | 'trailing'): void {
  clearScheduledWorkspaceQueueFlush();
  queueFlushTimerMode = mode;
  queueFlushTimer = window.setTimeout(runScheduledWorkspaceQueueFlush, Math.max(0, delayMs));
}

/**
 * Leading/trailing scheduler for the single durable workspace queue.
 * The first change is not repeatedly pushed back, while continued edits during
 * an upload are folded into one later batch instead of recursively flushing.
 */
export function scheduleWorkspaceQueueFlush(mode: 'leading' | 'trailing'): void {
  const now = Date.now();
  queueFlushLastChangeAt = now;
  if (requireRuntime().getInFlight()) {
    queueFlushFollowUpPending = true;
    queueFlushMaxWaitAt ??= now + QUEUE_FLUSH_MAX_WAIT_MS;
    return;
  }

  if (mode === 'leading' && !queueFlushTimer) {
    queueFlushMaxWaitAt = now + QUEUE_FLUSH_MAX_WAIT_MS;
    armWorkspaceQueueFlush(QUEUE_FLUSH_LEADING_MS, 'leading');
    return;
  }

  // Do not postpone the first fast upload merely because another click landed.
  if (queueFlushTimerMode === 'leading') return;

  queueFlushMaxWaitAt ??= now + QUEUE_FLUSH_MAX_WAIT_MS;
  const dueAt = Math.min(now + QUEUE_FLUSH_TRAILING_MS, queueFlushMaxWaitAt);
  armWorkspaceQueueFlush(dueAt - now, 'trailing');
}

export function scheduleWorkspaceQueueFollowUp(): void {
  if (!queueFlushFollowUpPending) return;
  queueFlushFollowUpPending = false;
  const now = Date.now();
  const lastChangeAt = queueFlushLastChangeAt ?? now;
  const maxWaitAt = queueFlushMaxWaitAt ?? now + QUEUE_FLUSH_MAX_WAIT_MS;
  const dueAt = Math.min(lastChangeAt + QUEUE_FLUSH_TRAILING_MS, maxWaitAt);
  armWorkspaceQueueFlush(dueAt - now, 'trailing');
}

export function deferWorkspaceQueueFlush(): void {
  queueFlushFollowUpPending = true;
  queueFlushLastChangeAt = Date.now();
  queueFlushMaxWaitAt ??= queueFlushLastChangeAt + QUEUE_FLUSH_MAX_WAIT_MS;
}

export function ensureQueueListener(): void {
  if (queueListenerStarted || typeof window === 'undefined') return;
  queueListenerStarted = true;
  window.addEventListener(WORKSPACE_QUEUE_EVENT, () => {
    if (requireRuntime().readArchitecture() !== 'unified') return;
    resetWorkspaceQueueRetry();
    scheduleWorkspaceQueueFlush('leading');
  });
}

export function flushWorkspaceQueue(): Promise<WorkspaceQueueFlushResult> {
  const active = requireRuntime();
  const inFlight = active.getInFlight();
  if (inFlight) return inFlight;
  const runtimeActivity = active.isConnecting()
    ? null
    : beginWorkspaceSyncActivity('flushing', '正在补传本机待同步修改…');
  const operation = active.flushInternal();
  active.setInFlight(operation);
  operation.then(
    (result) => {
      if (active.getInFlight() === operation) active.setInFlight(null);
      if (result.skipped) {
        // Nothing was uploaded. Never report this as a confirmed cloud write:
        // the durable queue stays intact and a backoff retry will reconnect.
        runtimeActivity?.finish('idle', '云端暂未连接，本机修改已安全保存，稍后自动补传。');
        if (isCurrentTabSyncLeader()) scheduleWorkspaceQueueRetry();
      } else {
        runtimeActivity?.finish(
          result.conflict ? 'conflict' : 'connected',
          result.conflict
            ? '安全字段已同步，修复或自动归档门禁未通过的字段保持暂停。'
            : '本机待同步修改已由云端确认。',
        );
        if (!result.conflict) resetWorkspaceQueueRetry();
      }
      scheduleWorkspaceQueueFollowUp();
    },
    (error) => {
      if (active.getInFlight() === operation) active.setInFlight(null);
      runtimeActivity?.fail(error);
    },
  );
  return operation;
}

/** Retries the latest durable revision; no stale batch is ever replayed. */
export async function retryWorkspaceSyncNow(): Promise<WorkspaceQueueFlushResult> {
  resetWorkspaceQueueRetry();
  if (!await readPendingWorkspaceSync()) return { applied: 0, conflict: false };
  try {
    await requireRuntime().resumeWorkspace();
    const result = await flushWorkspaceQueue();
    if (await readPendingWorkspaceSync()) scheduleWorkspaceQueueRetry();
    return result;
  } catch (error) {
    reportQueueFlushFailure(error);
    throw error;
  }
}
