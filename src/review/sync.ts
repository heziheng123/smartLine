import { mergeDailyReviews, type DailyReview } from './model';
import {
  loadReviewOutbox,
  loadReviewSyncStates,
  mutateReviewSync,
  updateDailyReviews,
  type ReviewOutboxJob,
  type ReviewSyncState,
} from './repository';
import { syncBackoffDelay } from '@/services/syncBackoff';

type SyncStates = Record<string, ReviewSyncState>;
type RemoteReview = { review: DailyReview; serverRevision: number };
const activeFlushes = new Map<string | undefined, Promise<SyncStates>>();
const followUpFlushes = new Map<string | undefined, Promise<SyncStates>>();
interface OutboxRetryState { attempts: number; nextAt: number; timer?: number }
const outboxRetries = new Map<string | undefined, OutboxRetryState>();
const backgroundOwners = new Map<string | undefined, number>();

function clearOutboxRetry(ownerId?: string): void {
  const state = outboxRetries.get(ownerId);
  if (state?.timer !== undefined) window.clearTimeout(state.timer);
  outboxRetries.delete(ownerId);
}

function outboxRetryDue(ownerId?: string): boolean {
  const state = outboxRetries.get(ownerId);
  return !state || Date.now() >= state.nextAt;
}

/** Background retries back off exponentially instead of hitting the API every tick. */
function scheduleOutboxRetry(ownerId: string | undefined, attempts: number): void {
  if (typeof window === 'undefined') return;
  const state = outboxRetries.get(ownerId) ?? { attempts: 0, nextAt: 0 };
  if (state.timer !== undefined) window.clearTimeout(state.timer);
  const delay = syncBackoffDelay(Math.max(attempts - 1, 0));
  state.attempts = attempts;
  state.nextAt = Date.now() + delay;
  state.timer = window.setTimeout(() => {
    state.timer = undefined;
    if (!backgroundOwners.has(ownerId) || !navigator.onLine || document.visibilityState === 'hidden') return;
    void flushReviewOutbox(ownerId, { background: true })
      .catch((error: unknown) => console.warn('[review] 后台同步重试失败。', error));
  }, delay);
  outboxRetries.set(ownerId, state);
}

function accountHeaders(ownerId?: string): Record<string, string> {
  return ownerId ? { 'X-SmartLine-Account': ownerId } : {};
}

function findState(states: SyncStates, id: string, ownerId?: string) {
  const state = states[id];
  return state?.ownerId === ownerId ? state : undefined;
}

function makeJob(review: DailyReview, baseRevision: number | null, ownerId?: string): ReviewOutboxJob {
  return {
    operationId: `review-${crypto.randomUUID()}`,
    review,
    ownerId,
    baseRevision,
    attempts: 0,
    createdAt: new Date().toISOString(),
  };
}

export function enqueueReviewSync(review: DailyReview, ownerId?: string): Promise<SyncStates> {
  return mutateReviewSync((jobs, states) => {
    const current = findState(states, review.id, ownerId);
    const legacy = states[review.id]?.ownerId === undefined ? states[review.id] : undefined;
    if ((current ?? legacy)?.status === 'conflict' && (current ?? legacy)?.remoteReview) return { result: states };
    const serverRevision = current?.serverRevision ?? null;
    const next = { ...states, [review.id]: { ownerId, serverRevision, status: 'sync_pending' as const } };
    return {
      result: next,
      states: next,
      jobs: [...jobs.filter((job) => job.review.id !== review.id || (job.ownerId && job.ownerId !== ownerId)),
        makeJob(review, serverRevision, ownerId)],
    };
  });
}

export async function resolveReviewConflict(review: DailyReview, ownerId?: string): Promise<{ states: SyncStates; review: DailyReview }> {
  const saved = (await loadReviewSyncStates())[review.id];
  if (ownerId && saved?.status === 'conflict' && !saved.ownerId) {
    const remote = await fetchRemoteReview(review.reviewDate, ownerId);
    if (!remote) throw new Error('暂时无法确认当前账号的云端版本，本机复盘已保留。');
    await recordReviewRemoteConflict(review.id, remote, ownerId);
  }
  return mutateReviewSync((jobs, states) => {
    const current = findState(states, review.id, ownerId);
    if (!current?.remoteReview || current.serverRevision === null) return { result: { states, review } };
    const merged = mergeDailyReviews(review, current.remoteReview);
    const next = { ...states, [review.id]: { ownerId, serverRevision: current.serverRevision, status: 'sync_pending' as const } };
    return {
      result: { states: next, review: merged },
      states: next,
      jobs: [...jobs.filter((job) => job.review.id !== review.id || job.ownerId !== ownerId),
        makeJob(merged, current.serverRevision, ownerId)],
    };
  });
}

export async function fetchRemoteReview(reviewDate: string, ownerId?: string): Promise<RemoteReview | null> {
  const response = await fetch(`/api/reviews/${encodeURIComponent(reviewDate)}`, {
    headers: { Accept: 'application/json', ...accountHeaders(ownerId) }, signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('无法读取云端复盘。');
  return response.json() as Promise<RemoteReview>;
}

export function recordReviewServerRevision(reviewId: string, serverRevision: number, ownerId?: string): Promise<SyncStates> {
  return mutateReviewSync((jobs, states) => {
    const current = findState(states, reviewId, ownerId);
    if ((current?.serverRevision ?? -1) >= serverRevision || current?.status === 'conflict') return { result: states };
    const next: SyncStates = {
      ...states,
      [reviewId]: { ownerId, serverRevision, status: jobs.some((job) => job.review.id === reviewId && job.ownerId === ownerId) ? 'sync_pending' : 'synced' },
    };
    return {
      result: next,
      states: next,
      jobs: jobs.map((job) => job.review.id === reviewId && job.ownerId === ownerId ? { ...job, baseRevision: serverRevision } : job),
    };
  });
}

export function recordReviewRemoteConflict(reviewId: string, remote: RemoteReview, ownerId?: string): Promise<SyncStates> {
  return mutateReviewSync((_jobs, states) => {
    if ((findState(states, reviewId, ownerId)?.serverRevision ?? -1) >= remote.serverRevision) return { result: states };
    const next: SyncStates = {
      ...states,
      [reviewId]: {
        ownerId, serverRevision: remote.serverRevision, status: 'conflict',
        error: '云端已有更新，本机内容已保留。', remoteReview: remote.review,
      },
    };
    return { result: next, states: next };
  });
}

type UploadOutcome =
  | { kind: 'accepted'; serverRevision: number; review?: DailyReview }
  | { kind: 'conflict'; remote: RemoteReview | null }
  | { kind: 'retry'; message: string };

function applyUploadOutcome(job: ReviewOutboxJob, outcome: UploadOutcome): Promise<boolean> {
  const id = job.review.id;
  return mutateReviewSync((jobs, states) => {
    const current = findState(states, id, job.ownerId);
    const pending = jobs.find((candidate) => candidate.review.id === id && candidate.ownerId === job.ownerId);
    if (!pending || pending.baseRevision !== job.baseRevision || current?.status === 'conflict') {
      return { result: false };
    }
    const acknowledge = jobs.filter((item) => item.operationId !== job.operationId);
    if (outcome.kind === 'accepted') {
      const nextJobs = acknowledge.map((item) => item.review.id === id && item.ownerId === job.ownerId
        ? { ...item, baseRevision: outcome.serverRevision } : item);
      return {
        result: true,
        jobs: nextJobs,
        states: { ...states, [id]: {
          ownerId: job.ownerId, serverRevision: outcome.serverRevision,
          status: nextJobs.some((item) => item.review.id === id && item.ownerId === job.ownerId) ? 'sync_pending' : 'synced',
        } },
      };
    }
    if (outcome.kind === 'conflict') {
      return {
        result: false,
        jobs: acknowledge,
        states: { ...states, [id]: {
          ownerId: job.ownerId, serverRevision: outcome.remote?.serverRevision ?? current?.serverRevision ?? null,
          status: 'conflict', error: '云端已有更新，本机内容已保留。',
          ...(outcome.remote ? { remoteReview: outcome.remote.review } : {}),
        } },
      };
    }
    if (pending.operationId !== job.operationId) return { result: false };
    return {
      result: false,
      jobs: jobs.map((item) => item.operationId === job.operationId ? { ...item, attempts: item.attempts + 1 } : item),
      states: { ...states, [id]: {
        ownerId: job.ownerId, serverRevision: current?.serverRevision ?? null, status: 'sync_error', error: outcome.message,
      } },
    };
  });
}

async function uploadReview(job: ReviewOutboxJob): Promise<UploadOutcome> {
  try {
    const response = await fetch(`/api/reviews/${encodeURIComponent(job.review.reviewDate)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...accountHeaders(job.ownerId) },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ review: job.review, baseRevision: job.baseRevision, operationId: job.operationId }),
    });
    if (response.status === 409) {
      const remote = await fetchRemoteReview(job.review.reviewDate, job.ownerId);
      return remote ? { kind: 'conflict', remote } : { kind: 'retry', message: '暂时无法读取冲突的云端版本，本机内容已保留。' };
    }
    if (!response.ok) return { kind: 'retry', message: '同步失败，将在下次联网时重试。' };
    const accepted = await response.json() as { review?: DailyReview; serverRevision: number };
    if (!Number.isSafeInteger(accepted.serverRevision)) return { kind: 'retry', message: '同步回执无效，将在下次联网时重试。' };
    return { kind: 'accepted', ...accepted };
  } catch {
    return { kind: 'retry', message: '网络不可用，本机内容已保留。' };
  }
}

async function flush(ownerId?: string): Promise<{ states: SyncStates; retryAttempt?: number }> {
  const jobs = await loadReviewOutbox();
  for (const initial of jobs) {
    if (initial.ownerId !== ownerId) continue;
    const job = await mutateReviewSync((currentJobs, states) => ({
      result: findState(states, initial.review.id, ownerId)?.status === 'conflict'
        ? undefined : currentJobs.find((item) => item.operationId === initial.operationId),
    }));
    if (!job) continue;
    const outcome = await uploadReview(job);
    const applied = await applyUploadOutcome(job, outcome);
    if (outcome.kind === 'retry') {
      const pendingJob = (await loadReviewOutbox()).find((item) => item.operationId === job.operationId);
      return { states: await loadReviewSyncStates(), retryAttempt: pendingJob?.attempts ?? job.attempts + 1 };
    }
    if (applied && outcome.kind === 'accepted' && outcome.review) {
      const accepted = outcome.review;
      const submitted = job.review;
      await updateDailyReviews((local) => local.map((item) => {
        if (item.id !== submitted.id || item.revision !== submitted.revision || item.updatedAt !== submitted.updatedAt) return item;
        return JSON.stringify(item) === JSON.stringify(submitted) ? accepted : item;
      }));
    }
  }
  return { states: await loadReviewSyncStates() };
}

export function flushReviewOutbox(ownerId?: string, options: { background?: boolean } = {}): Promise<SyncStates> {
  const background = options.background === true;
  if (!background) clearOutboxRetry(ownerId);
  else if (!outboxRetryDue(ownerId)) return loadReviewSyncStates();
  const activeFlush = activeFlushes.get(ownerId);
  if (activeFlush) {
    const queued = followUpFlushes.get(ownerId);
    if (queued) return queued;
    const followUp = activeFlush.catch(() => undefined).then(() => {
      followUpFlushes.delete(ownerId);
      return flushReviewOutbox(ownerId, options);
    });
    followUpFlushes.set(ownerId, followUp);
    return followUp;
  }
  const work = flush(ownerId).then(({ states, retryAttempt }) => {
    if (retryAttempt === undefined) clearOutboxRetry(ownerId);
    else if (background || backgroundOwners.has(ownerId)) scheduleOutboxRetry(ownerId, retryAttempt);
    return states;
  }).finally(() => { activeFlushes.delete(ownerId); });
  activeFlushes.set(ownerId, work);
  return work;
}

export function startReviewBackgroundSync(ownerId: string): () => void {
  backgroundOwners.set(ownerId, (backgroundOwners.get(ownerId) ?? 0) + 1);
  const sync = () => {
    if (!navigator.onLine || document.visibilityState === 'hidden' || activeFlushes.has(ownerId)) return;
    void flushReviewOutbox(ownerId, { background: true }).catch((error: unknown) => console.warn('[review] 后台同步队列读取失败。', error));
  };
  const online = () => {
    clearOutboxRetry(ownerId);
    sync();
  };
  const interval = window.setInterval(sync, 30_000);
  window.addEventListener('online', online);
  document.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    const remaining = (backgroundOwners.get(ownerId) ?? 1) - 1;
    if (remaining > 0) backgroundOwners.set(ownerId, remaining);
    else {
      backgroundOwners.delete(ownerId);
      clearOutboxRetry(ownerId);
    }
    window.clearInterval(interval);
    window.removeEventListener('online', online);
    document.removeEventListener('visibilitychange', sync);
  };
}

async function reviewApiErrorMessage(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
  if (data && typeof data.error === 'string' && data.error.trim()) return data.error;
  if (response.status === 402) return 'DeepSeek 余额不足，整理未执行；充值后重试即可，本地记录不受影响。';
  if (response.status === 401) return '登录已过期或 DeepSeek Key 无效；请重新登录或检查配置后重试。';
  if (response.status === 429) return 'AI 请求太频繁被限流，稍后重试即可，本地记录不受影响。';
  if (response.status === 503) return 'AI 服务尚未配置，请联系管理员；本地记录不受影响。';
  return fallback;
}

export async function structureReview(review: DailyReview): Promise<{ candidates: import('./model').AiReviewItem[]; annotations: import('./model').AiReviewAnnotation[] }> {
  const response = await fetch(`/api/reviews/${encodeURIComponent(review.reviewDate)}/structure`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ review, operationId: `ai-${review.id}-${review.revision}` }),
  });
  if (!response.ok) throw new Error(await reviewApiErrorMessage(response, 'AI 整理暂时不可用，请稍后重试；本地记录不受影响。'));
  const data = await response.json() as { candidates?: import('./model').AiReviewItem[]; annotations?: import('./model').AiReviewAnnotation[] };
  if (!data.candidates || !data.annotations) throw new Error('AI 未返回可用整理结果，请稍后重试；本地记录不受影响。');
  return { candidates: data.candidates, annotations: data.annotations };
}

export interface VoiceTranscriptReceipt { transcript: string; operationId: string; providerLogId?: string; review: DailyReview; serverRevision: number }

export interface PersonalTerm { from: string; to: string }

const FILLER_WORDS = new Set(['嗯', '啊', '呃', '那个', '这个', '然后', '就是', '就是说', '怎么说', '我想一下', '我想想', '这样子', '一下', '对不对', '对吧']);

/** Local-only word processor: folds voice fillers into （） and substitutes personal terms; highlights substituted spans. */
export function sterilizeAsrDraft(text: string, terms: PersonalTerm[] = []): { draft: string; highlights: string[] } {
  const glossary = new Map<string, string>(terms.map((term) => [term.from, term.to]));
  const highlights: string[] = [];
  const chars = Array.from(text);
  const out: string[] = []; let filler: string[] = [];
  const fillerLenAt = (index: number): number => {
    let longest = -1;
    for (const word of FILLER_WORDS) {
      const rest = chars.slice(index, index + word.length).join('');
      if (rest === word) longest = Math.max(longest, word.length);
    }
    return longest;
  };
  let i = 0;
  while (i < chars.length) {
    const len = fillerLenAt(i);
    if (len !== -1) { filler.push(chars.slice(i, i + len).join('')); i += len; continue; }
    let token = '';
    while (i < chars.length && fillerLenAt(i) === -1) { token += chars[i]!; i += 1; }
    const replaced = glossary.get(token) ?? token;
    if (glossary.has(token) && token !== replaced) highlights.push(replaced);
    if (filler.length) { out.push(`（${filler.join('')}）${replaced}`); filler = []; }
    else out.push(replaced);
  }
  if (filler.length) out.push(`（${filler.join('')}）`);
  return { draft: out.join(''), highlights };
}

export async function transcribeVoiceSegment(reviewDate: string, segmentId: string, audio: Blob, force = false, terms: PersonalTerm[] = [], draft = false): Promise<VoiceTranscriptReceipt> {
  const operationId = force ? `transcribe-${segmentId}-${crypto.randomUUID()}` : draft ? `transcribe-${segmentId}-draft` : `transcribe-${segmentId}`;
  const form = new FormData();
  form.set('segmentId', segmentId); form.set('operationId', operationId); form.set('audio', audio, `${segmentId}.wav`);
  form.set('terms', JSON.stringify(terms.slice(0, 30)));
  if (draft) form.set('mode', 'draft');
  const response = await fetch(`/api/reviews/${encodeURIComponent(reviewDate)}/transcribe`, { method: 'POST', body: form });
  const data = await response.json().catch(() => null) as VoiceTranscriptReceipt | { error?: string } | null;
  if (!response.ok || !data || !('transcript' in data) || typeof data.transcript !== 'string' || typeof data.operationId !== 'string') throw new Error(data && 'error' in data && data.error ? data.error : '语音识别暂时不可用。');
  if (draft) return data;
  if (!('review' in data) || !('serverRevision' in data) || typeof data.serverRevision !== 'number') throw new Error('语音识别暂时不可用。');
  return data;
}
