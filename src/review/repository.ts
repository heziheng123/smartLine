import { createDedicatedStorage } from '@/utils/persistence';
import { createDailyReview, createInputTextVersion, type DailyReview, type InputTextVersion, type ReviewAnnotation, type ReviewVersion } from './model';
import { buildReviewTextBlocks, reviewContentHash, type ReviewTextBlock } from './textBlocks';
import { normalizeReview } from '../../functions/_lib/reviews';

const storage = createDedicatedStorage('smart-line-review', 'reviews');
const REVIEWS_KEY = 'daily-reviews-v1';
const TEXT_DRAFTS_KEY = 'daily-review-text-drafts-v1';
const OUTBOX_KEY = 'daily-review-outbox-v1';
const SYNC_STATES_KEY = 'daily-review-sync-states-v1';
let writes = Promise.resolve();
export const REVIEW_SYNC_CHANGED = 'smartline:review-sync-changed';

function announceReviewChange() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(REVIEW_SYNC_CHANGED));
}

export interface ReviewSyncState {
  ownerId?: string;
  serverRevision: number | null;
  status: 'local_only' | 'sync_pending' | 'synced' | 'sync_error' | 'conflict';
  error?: string;
  remoteReview?: DailyReview;
}

export interface ReviewOutboxJob {
  ownerId?: string;
  operationId: string;
  review: DailyReview;
  baseRevision: number | null;
  attempts: number;
  createdAt: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export interface ReviewBackupBundle {
  version: 1;
  reviews: DailyReview[];
  textDrafts: Record<string, string>;
}

export function parseReviewBackupBundle(value: unknown): ReviewBackupBundle | null {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.reviews) || !isRecord(value.textDrafts)) return null;
  const reviews = value.reviews.map((review) => isRecord(review) && typeof review.reviewDate === 'string'
    ? normalizeReview(review, review.reviewDate, false) : null);
  if (reviews.some((review) => !review)
    || new Set(reviews.map((review) => review?.id)).size !== reviews.length
    || new Set(reviews.map((review) => review?.reviewDate)).size !== reviews.length
    || Object.entries(value.textDrafts).some(([date, text]) => !/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof text !== 'string')) return null;
  return { version: 1, reviews: reviews as DailyReview[], textDrafts: value.textDrafts as Record<string, string> };
}

export async function exportReviewBackup(): Promise<ReviewBackupBundle> {
  await writes;
  const [reviews, textDrafts] = await Promise.all([loadDailyReviews(), loadReviewTextDrafts()]);
  return { version: 1, reviews, textDrafts };
}

export async function restoreReviewBackup(bundle: ReviewBackupBundle): Promise<() => Promise<void>> {
  const writes = [
    { key: REVIEWS_KEY, value: bundle.reviews },
    { key: TEXT_DRAFTS_KEY, value: bundle.textDrafts },
    { key: OUTBOX_KEY, value: [] },
    { key: SYNC_STATES_KEY, value: {} },
  ];
  const keys = writes.map(({ key }) => key);
  let previous: unknown[] = [];
  await queueWrite(() => storage.mutateItems(keys, (values) => {
    previous = values;
    return { result: undefined, writes };
  }));
  return () => queueWrite(() => storage.mutateItems(keys, () => ({
    result: undefined,
    writes: keys.map((key, index) => ({
      key, value: previous[index] ?? (key === REVIEWS_KEY || key === OUTBOX_KEY ? [] : {}),
    })),
  })));
}

function normalizeVersion(value: unknown, fallback: ReviewVersion): ReviewVersion {
  if (!isRecord(value)) return fallback;
  return { ...fallback, ...value, items: Array.isArray(value.items) ? value.items : [] } as ReviewVersion;
}

/** Older local and cloud records may predate a newly added optional review field. */
export function normalizeDailyReview(value: unknown): DailyReview | null {
  if (!isRecord(value) || typeof value.reviewDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.reviewDate)) return null;
  const fallback = createDailyReview(value.reviewDate);
  const workingDraft = normalizeVersion(value.workingDraft, fallback.workingDraft);
  const completedVersions = Array.isArray(value.completedVersions)
    ? value.completedVersions.map((version) => normalizeVersion(version, fallback.workingDraft))
    : [];
  const inputSegments = Array.isArray(value.inputSegments) ? value.inputSegments as DailyReview['inputSegments'] : [];
  const legacyTextVersion = createInputTextVersion(inputSegments, typeof value.updatedAt === 'string' ? value.updatedAt : fallback.updatedAt);
  const textVersions = Array.isArray(value.textVersions)
    ? value.textVersions.filter((version): version is InputTextVersion => isRecord(version) && typeof version.id === 'string' && typeof version.text === 'string' && typeof version.createdAt === 'string' && Array.isArray(version.sourceRanges)).map((version) => {
      const sourceRanges = version.sourceRanges.map((range) => ({ ...range, contentHash: range.contentHash ?? reviewContentHash(version.text.slice(range.start, range.end)) }));
      const derived = buildReviewTextBlocks(sourceRanges.map((range) => ({ id: range.segmentId, text: version.text.slice(range.start, range.end), startInDocument: range.start })), version.id);
      const existing = Array.isArray(version.blocks) ? version.blocks as ReviewTextBlock[] : [];
      const blocks = derived.map((block) => {
        const saved = existing.find((item) => item.blockId === block.blockId || item.sourceSegmentId === block.sourceSegmentId && item.ordinal === block.ordinal && item.text === block.text);
        return saved ? { ...block, ...saved, textVersionId: version.id, text: block.text, startInDocument: block.startInDocument, endInDocument: block.endInDocument, contentHash: block.contentHash } : block;
      });
      return { ...version, sourceRanges, blocks };
    })
    : [];
  const usableTextVersions = textVersions.length ? textVersions : [legacyTextVersion];
  const activeTextVersionId = typeof value.activeTextVersionId === 'string' && usableTextVersions.some((version) => version.id === value.activeTextVersionId)
    ? value.activeTextVersionId
    : usableTextVersions.at(-1)!.id;
  const annotations = Array.isArray(value.annotations)
    ? value.annotations.filter((annotation): annotation is ReviewAnnotation => isRecord(annotation) && typeof annotation.id === 'string' && typeof annotation.textVersionId === 'string' && typeof annotation.start === 'number' && typeof annotation.end === 'number' && typeof annotation.quotedText === 'string')
    : [];
  return {
    ...fallback,
    ...value,
    reviewStatus: value.reviewStatus === 'completed' ? 'completed' : 'draft',
    inputSegments,
    activeTextVersionId,
    textVersions: usableTextVersions,
    annotations,
    workingDraft,
    completedVersions,
    conflictSnapshots: Array.isArray(value.conflictSnapshots) ? value.conflictSnapshots : [],
  } as DailyReview;
}

function decodeReviews(value: unknown): DailyReview[] {
  return Array.isArray(value) ? value.map(normalizeDailyReview).filter((review): review is DailyReview => Boolean(review)) : [];
}

export async function loadDailyReviews(): Promise<DailyReview[]> {
  return decodeReviews(await storage.getItem(REVIEWS_KEY));
}

export function updateDailyReviews(update: (reviews: DailyReview[]) => DailyReview[]): Promise<void> {
  return queueWrite(() => storage.mutateItems([REVIEWS_KEY], ([value]) => ({
    result: undefined,
    writes: [{ key: REVIEWS_KEY, value: update(decodeReviews(value)) }],
  })));
}

export function saveDailyReview(review: DailyReview): Promise<void> {
  return updateDailyReviews((reviews) => [...reviews.filter((item) => item.id !== review.id), review]
    .sort((left, right) => right.reviewDate.localeCompare(left.reviewDate)));
}

export async function loadReviewTextDrafts(): Promise<Record<string, string>> {
  const value = await storage.getItem<unknown>(TEXT_DRAFTS_KEY);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([date, text]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && typeof text === 'string'));
}

export function saveReviewTextDrafts(drafts: Record<string, string>): Promise<void> {
  return queueWrite(() => storage.setItem(TEXT_DRAFTS_KEY, drafts));
}

export async function loadReviewOutbox(): Promise<ReviewOutboxJob[]> {
  return decodeOutbox(await storage.getItem(OUTBOX_KEY));
}

function decodeOutbox(value: unknown): ReviewOutboxJob[] {
  return Array.isArray(value) ? value as ReviewOutboxJob[] : [];
}

export async function loadReviewSyncStates(): Promise<Record<string, ReviewSyncState>> {
  return decodeSyncStates(await storage.getItem(SYNC_STATES_KEY));
}

function decodeSyncStates(value: unknown): Record<string, ReviewSyncState> {
  return isRecord(value) ? value as Record<string, ReviewSyncState> : {};
}

export function mutateReviewSync<T>(mutate: (
  jobs: ReviewOutboxJob[], states: Record<string, ReviewSyncState>,
) => { result: T; jobs?: ReviewOutboxJob[]; states?: Record<string, ReviewSyncState> }): Promise<T> {
  return storage.mutateItems([OUTBOX_KEY, SYNC_STATES_KEY], ([outbox, syncStates]) => {
    const next = mutate(decodeOutbox(outbox), decodeSyncStates(syncStates));
    const writes = [];
    if (next.jobs) writes.push({ key: OUTBOX_KEY, value: next.jobs });
    if (next.states) writes.push({ key: SYNC_STATES_KEY, value: next.states });
    return { result: next.result, writes };
  }).then((result) => { announceReviewChange(); return result; });
}

function queueWrite(operation: () => Promise<unknown>): Promise<void> {
  const next = writes.catch(() => undefined).then(operation).then(announceReviewChange);
  writes = next;
  return next;
}
