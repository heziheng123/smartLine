import { mergeDailyReviews, type DailyReview } from './model';
import {
  loadReviewOutbox,
  loadReviewSyncStates,
  mutateReviewSync,
  updateDailyReviews,
  type ReviewOutboxJob,
  type ReviewSyncState,
} from './repository';

type SyncStates = Record<string, ReviewSyncState>;
type RemoteReview = { review: DailyReview; serverRevision: number };
let activeFlush: Promise<SyncStates> | null = null;
let followUpFlush: Promise<SyncStates> | null = null;

function makeJob(review: DailyReview, baseRevision: number | null): ReviewOutboxJob {
  return {
    operationId: `review-${crypto.randomUUID()}`,
    review,
    baseRevision,
    attempts: 0,
    createdAt: new Date().toISOString(),
  };
}

export function enqueueReviewSync(review: DailyReview): Promise<SyncStates> {
  return mutateReviewSync((jobs, states) => {
    const current = states[review.id];
    if (current?.status === 'conflict' && current.remoteReview) return { result: states };
    const serverRevision = current?.serverRevision ?? null;
    const next = { ...states, [review.id]: { serverRevision, status: 'sync_pending' as const } };
    return {
      result: next,
      states: next,
      jobs: [...jobs.filter((job) => job.review.id !== review.id), makeJob(review, serverRevision)],
    };
  });
}

export function resolveReviewConflict(review: DailyReview): Promise<{ states: SyncStates; review: DailyReview }> {
  return mutateReviewSync((jobs, states) => {
    const current = states[review.id];
    if (!current?.remoteReview || current.serverRevision === null) return { result: { states, review } };
    const merged = mergeDailyReviews(review, current.remoteReview);
    const next = { ...states, [review.id]: { serverRevision: current.serverRevision, status: 'sync_pending' as const } };
    return {
      result: { states: next, review: merged },
      states: next,
      jobs: [...jobs.filter((job) => job.review.id !== review.id), makeJob(merged, current.serverRevision)],
    };
  });
}

export async function fetchRemoteReview(reviewDate: string): Promise<RemoteReview | null> {
  const response = await fetch(`/api/reviews/${encodeURIComponent(reviewDate)}`, { headers: { Accept: 'application/json' } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('无法读取云端复盘。');
  return response.json() as Promise<RemoteReview>;
}

export function recordReviewServerRevision(reviewId: string, serverRevision: number): Promise<SyncStates> {
  return mutateReviewSync((jobs, states) => {
    const current = states[reviewId];
    if ((current?.serverRevision ?? -1) >= serverRevision || current?.status === 'conflict') return { result: states };
    const next: SyncStates = {
      ...states,
      [reviewId]: { serverRevision, status: jobs.some((job) => job.review.id === reviewId) ? 'sync_pending' : 'synced' },
    };
    return {
      result: next,
      states: next,
      jobs: jobs.map((job) => job.review.id === reviewId ? { ...job, baseRevision: serverRevision } : job),
    };
  });
}

export function recordReviewRemoteConflict(reviewId: string, remote: RemoteReview): Promise<SyncStates> {
  return mutateReviewSync((_jobs, states) => {
    if ((states[reviewId]?.serverRevision ?? -1) >= remote.serverRevision) return { result: states };
    const next: SyncStates = {
      ...states,
      [reviewId]: {
        serverRevision: remote.serverRevision, status: 'conflict',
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
    const current = states[id];
    const pending = jobs.find((candidate) => candidate.review.id === id);
    if (!pending || pending.baseRevision !== job.baseRevision || current?.status === 'conflict') {
      return { result: false };
    }
    const acknowledge = jobs.filter((item) => item.operationId !== job.operationId);
    if (outcome.kind === 'accepted') {
      const nextJobs = acknowledge.map((item) => item.review.id === id
        ? { ...item, baseRevision: outcome.serverRevision } : item);
      return {
        result: true,
        jobs: nextJobs,
        states: { ...states, [id]: {
          serverRevision: outcome.serverRevision,
          status: nextJobs.some((item) => item.review.id === id) ? 'sync_pending' : 'synced',
        } },
      };
    }
    if (outcome.kind === 'conflict') {
      return {
        result: false,
        jobs: acknowledge,
        states: { ...states, [id]: {
          serverRevision: outcome.remote?.serverRevision ?? current?.serverRevision ?? null,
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
        serverRevision: current?.serverRevision ?? null, status: 'sync_error', error: outcome.message,
      } },
    };
  });
}

async function uploadReview(job: ReviewOutboxJob): Promise<UploadOutcome> {
  try {
    const response = await fetch(`/api/reviews/${encodeURIComponent(job.review.reviewDate)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review: job.review, baseRevision: job.baseRevision, operationId: job.operationId }),
    });
    if (response.status === 409) {
      const remote = await fetchRemoteReview(job.review.reviewDate);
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

async function flush(): Promise<SyncStates> {
  const jobs = await loadReviewOutbox();
  for (const initial of jobs) {
    const job = await mutateReviewSync((currentJobs, states) => ({
      result: states[initial.review.id]?.status === 'conflict'
        ? undefined : currentJobs.find((item) => item.operationId === initial.operationId),
    }));
    if (!job) continue;
    const outcome = await uploadReview(job);
    const applied = await applyUploadOutcome(job, outcome);
    if (outcome.kind === 'retry') break;
    if (applied && outcome.kind === 'accepted' && outcome.review) {
      const accepted = outcome.review;
      const submitted = job.review;
      await updateDailyReviews((local) => local.map((item) => {
        if (item.id !== submitted.id || item.revision !== submitted.revision || item.updatedAt !== submitted.updatedAt) return item;
        return JSON.stringify(item) === JSON.stringify(submitted) ? accepted : item;
      }));
    }
  }
  return loadReviewSyncStates();
}

export function flushReviewOutbox(): Promise<SyncStates> {
  if (activeFlush) {
    return followUpFlush ??= activeFlush.catch(() => undefined).then(() => {
      followUpFlush = null;
      return flushReviewOutbox();
    });
  }
  activeFlush = flush().finally(() => { activeFlush = null; });
  return activeFlush;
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
