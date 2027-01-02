import { createScopedStorage } from '@/utils/persistence';
import {
  hashWorkspaceValue,
  isWorkspaceRevisionSuperseded,
  mergeWorkspaceFieldChanges,
  parseWorkspaceConflictPath,
  readWorkspacePathValue,
  withWorkspacePathValue,
  workspaceValuesEqual,
} from './workspaceSyncCore';
import {
  canWorkspaceMutationEnqueue,
  type WorkspaceMutationOrigin,
} from './workspaceMutationOrigin';
import { recordWorkspaceLocalSaved } from './workspaceSyncDiagnostics';
import { markWorkspaceSyncDirty } from './workspaceSyncDirty';
import {
  clearPendingStorage,
  estimateQueueJsonBytes,
  isPendingMetaV2,
  isQueueEntityArray,
  readPendingStorage,
  writePendingStorage,
  WORKSPACE_QUEUE_META_KEY,
  type ComposedPendingStorage,
} from './workspaceQueueStorageV2';

export type WorkspaceStorageField =
  | 'tasks' | 'groups' | 'notes' | 'milestones' | 'lifeStages'
  | 'lifeMapAreas' | 'lifeMapPlanGroups' | 'lifeMapStages' | 'lifeMapThemes' | 'lifeMapGoals'
  | 'lifeMapSystems' | 'lifeMapSystemCheckIns' | 'lifeMapEvents' | 'lifeMapFocuses' | 'lifeMapNotes' | 'lifeMapReviews'
  | 'reviewTasks' | 'inboxItems' | 'outlineNodes' | 'ebbSettings'
  | 'schedules' | 'nodes';

export interface PendingWorkspaceSync {
  version: 1;
  /** Monotonic per-browser revision used to reject stale cross-tab snapshots. */
  generation?: number;
  /** Unique token for this exact queue revision (older records may omit it). */
  writeId?: string;
  deviceId: string;
  createdAt: string;
  updatedAt: string;
  fields: Partial<Record<WorkspaceStorageField, unknown>>;
  /** Hash of each field before the first queued local write. */
  baseHashes?: Partial<Record<WorkspaceStorageField, string>>;
  /** Baseline snapshots used for entity/property-level three-way merging. */
  baseFields?: Partial<Record<WorkspaceStorageField, unknown>>;
  /** Fields the user explicitly confirmed should replace the cloud version. */
  forceFields?: WorkspaceStorageField[];
  /** Explicit source of the queue-producing mutation. */
  origin?: 'user' | 'restore';
}

export interface WorkspaceConflictRecord {
  id: string;
  detectedAt: string;
  remoteUpdatedAt: string;
  /** Missing on legacy records; listWorkspaceConflicts normalizes it to active. */
  status?: 'active' | 'resolved' | 'discarded';
  resolvedAt?: string;
  resolution?: 'current' | 'manual';
  pending: PendingWorkspaceSync;
  remoteFields?: Partial<Record<WorkspaceStorageField, unknown>>;
  conflictingFields?: WorkspaceStorageField[];
  /**
   * Leaf-level conflict paths that were not auto-merged, e.g.
   * `tasks[one].title` or `tasks[one].blocks[block-1].header.date`.
   * Absent on legacy records, which are field-level only.
   */
  conflictPaths?: string[];
  /**
   * Fingerprint of `pending.fields` captured when the record was written.
   * Recomputing it on every list/upsert serialized every stored copy, which
   * made conflict listing O(records × workspace size). Legacy records without
   * it still fall back to computing on demand.
   */
  fingerprint?: string;
  /**
   * Fields omitted because the copy exceeded the per-record byte budget.
   * The rest of the conflict is still recoverable.
   */
  truncatedFields?: WorkspaceStorageField[];
}

/** Active conflicts beyond this many are demoted to the recovery archive. */
export const MAX_ACTIVE_WORKSPACE_CONFLICTS = 5;
/** Hard budget for one conflict copy's serialized payload (fields + baseline + remote). */
export const MAX_WORKSPACE_CONFLICT_RECORD_BYTES = 256 * 1024;
const CONFLICT_PAYLOAD_PREFIX = 'conflict-payload-v1:';

function conflictPayloadKey(id: string): string {
  return `${CONFLICT_PAYLOAD_PREFIX}${id}`;
}

interface StoredConflictMeta extends Omit<WorkspaceConflictRecord, 'pending' | 'remoteFields'> {
  /** Legacy inline payload, migrated to its own record on the next write. */
  pending?: PendingWorkspaceSync;
  remoteFields?: Partial<Record<WorkspaceStorageField, unknown>>;
}

interface StoredConflictPayload {
  pending: PendingWorkspaceSync;
  remoteFields?: Partial<Record<WorkspaceStorageField, unknown>>;
}

/**
 * Reads conflict records whose payloads live in per-record keys. Legacy
 * records that still inline `pending`/`remoteFields` keep working as-is.
 */
async function readStoredConflicts(): Promise<WorkspaceConflictRecord[]> {
  const stored = await queueStorage.getItem<StoredConflictMeta[]>(CONFLICTS_KEY) ?? [];
  const resolved = await Promise.all(stored.map(async (meta): Promise<WorkspaceConflictRecord | null> => {
    if (!meta || typeof meta !== 'object') return null;
    if (meta.pending && typeof meta.pending === 'object') {
      return meta as WorkspaceConflictRecord;
    }
    const payload = await queueStorage.getItem<StoredConflictPayload>(conflictPayloadKey(meta.id));
    if (!payload?.pending) return null;
    const record: WorkspaceConflictRecord = { ...meta, pending: payload.pending };
    if (payload.remoteFields !== undefined) record.remoteFields = payload.remoteFields;
    return record;
  }));
  return resolved.filter((record): record is WorkspaceConflictRecord => record !== null);
}

/**
 * Writes conflict metadata first in memory and commits payloads separately:
 * unchanged payloads are not rewritten when only a status changes. Records
 * are ordered so payload records exist before the metadata that references
 * them; orphaned payloads are garbage-collected afterwards.
 */
async function writeStoredConflicts(
  records: WorkspaceConflictRecord[],
  payloadIds: 'all' | ReadonlySet<string>,
): Promise<void> {
  const previousMetas = await queueStorage.getItem<StoredConflictMeta[]>(CONFLICTS_KEY) ?? [];
  const payloadBacked = new Set(previousMetas
    .filter((meta) => meta && typeof meta === 'object' && !Object.prototype.hasOwnProperty.call(meta, 'pending'))
    .map((meta) => meta.id));
  const livePayloadKeys = new Set<string>();
  const metas: StoredConflictMeta[] = [];
  for (const record of records) {
    const key = conflictPayloadKey(record.id);
    const needsPayload = payloadIds === 'all' || payloadIds.has(record.id) || !payloadBacked.has(record.id);
    if (needsPayload) {
      const payload: StoredConflictPayload = {
        pending: record.pending,
        ...(record.remoteFields !== undefined ? { remoteFields: record.remoteFields } : {}),
      };
      await queueStorage.setItem(key, payload);
    }
    livePayloadKeys.add(key);
    const meta: StoredConflictMeta = { ...record };
    delete meta.pending;
    delete meta.remoteFields;
    metas.push(meta);
  }
  await queueStorage.setItem(CONFLICTS_KEY, metas);
  try {
    const keys = await queueStorage.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith(CONFLICT_PAYLOAD_PREFIX) && !livePayloadKeys.has(key))
      .map((key) => queueStorage.removeItem(key).catch(() => undefined)));
  } catch {
    // Orphaned payloads are harmless; they are retried on the next write.
  }
}

function conflictPayloadIdsChanged(
  before: readonly WorkspaceConflictRecord[],
  after: readonly WorkspaceConflictRecord[],
): Set<string> {
  const changed = new Set<string>();
  for (const record of after) {
    const previous = before.find((item) => item.id === record.id);
    if (!previous || previous.pending !== record.pending || previous.remoteFields !== record.remoteFields) {
      changed.add(record.id);
    }
  }
  return changed;
}

function normalizedConflict(record: WorkspaceConflictRecord): WorkspaceConflictRecord {
  return {
    ...record,
    status: record.status === 'resolved' || record.status === 'discarded'
      ? record.status
      : 'active',
  };
}

/**
 * Conflict copies that still require a user decision. `resolved` and
 * `discarded` (overflow beyond the active cap) are recovery archive entries.
 */
export function isActiveWorkspaceConflict(record: Pick<WorkspaceConflictRecord, 'status'>): boolean {
  return record.status === undefined || record.status === 'active';
}

/** Resolved recovery copies retained per workspace queue (newest first). */
export const MAX_RESOLVED_WORKSPACE_CONFLICTS = 20;
/** Resolved copies older than this many days are flagged for cleanup in the UI. */
export const RESOLVED_CONFLICT_RETENTION_DAYS = 30;

/** Canonical JSON serialization: key order independent and deterministic, so
 * equal field content always produces the same fingerprint. */
function canonicalWorkspaceJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalWorkspaceJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalWorkspaceJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function conflictContentFingerprint(record: WorkspaceConflictRecord): string {
  return canonicalWorkspaceJson(record.pending?.fields ?? {});
}

/** Uses the stored fingerprint when present; computes once for legacy records. */
function conflictRecordFingerprint(record: WorkspaceConflictRecord): string {
  return typeof record.fingerprint === 'string' ? record.fingerprint : conflictContentFingerprint(record);
}

/** Returns a copy whose fingerprint matches its current `pending.fields`. */
function withFreshConflictFingerprint(record: WorkspaceConflictRecord): WorkspaceConflictRecord {
  return { ...record, fingerprint: conflictContentFingerprint(record) };
}

/**
 * Generation-side dedupe for conflict copies: identical content never creates a
 * second record. An existing active record with the same content is refreshed
 * (newest pending snapshot, current timestamp); identical content that was
 * already resolved stays resolved and no new record is created.
 */
export function upsertWorkspaceConflictRecord(
  records: WorkspaceConflictRecord[],
  incoming: WorkspaceConflictRecord,
): { records: WorkspaceConflictRecord[]; deduped: boolean } {
  const fingerprint = conflictContentFingerprint(incoming);
  const match = records.find((record) => conflictRecordFingerprint(record) === fingerprint);
  if (!match) {
    const stored = incoming.fingerprint === fingerprint ? incoming : { ...incoming, fingerprint };
    return { records: retainWorkspaceConflictRecords([stored, ...records]), deduped: false };
  }
  if (normalizedConflict(match).status !== 'active') {
    return { records, deduped: true };
  }
  return {
    records: retainWorkspaceConflictRecords(records.map((record) => (
      record.id === match.id
        ? withFreshConflictFingerprint({
          ...record,
          detectedAt: incoming.detectedAt,
          remoteUpdatedAt: incoming.remoteUpdatedAt,
          pending: incoming.pending,
        })
        : record
    ))),
    deduped: true,
  };
}

export function retainWorkspaceConflictRecords(records: WorkspaceConflictRecord[]): WorkspaceConflictRecord[] {
  const normalized = records.map(normalizedConflict);
  const active = normalized.filter((record) => record.status === 'active');
  // Active conflicts stay capped; the newest ones keep asking for a decision
  // while overflow copies move into the recovery archive instead of blocking
  // the queue or growing storage without bound.
  let keptActive = active;
  let overflow: WorkspaceConflictRecord[] = [];
  if (active.length > MAX_ACTIVE_WORKSPACE_CONFLICTS) {
    const keepIds = new Set([...active]
      .sort((left, right) => right.detectedAt.localeCompare(left.detectedAt))
      .slice(0, MAX_ACTIVE_WORKSPACE_CONFLICTS)
      .map((record) => record.id));
    keptActive = active.filter((record) => keepIds.has(record.id));
    overflow = active
      .filter((record) => !keepIds.has(record.id))
      .map((record) => ({
        ...record,
        status: 'discarded' as const,
        resolvedAt: record.resolvedAt ?? record.detectedAt,
        resolution: record.resolution ?? 'current' as const,
      }));
  }
  const history = [...overflow, ...normalized.filter((record) => record.status !== 'active')]
    .sort((left, right) => (right.resolvedAt ?? right.detectedAt).localeCompare(left.resolvedAt ?? left.detectedAt));
  // Resolved copies are recovery data: dedupe identical content (keep newest)
  // and keep only the newest slice under the retention cap.
  const seen = new Set<string>();
  const deduped = history.filter((record) => {
    const fingerprint = conflictRecordFingerprint(record);
    if (seen.has(fingerprint)) return false;
    seen.add(fingerprint);
    return true;
  });
  return [...keptActive, ...deduped.slice(0, MAX_RESOLVED_WORKSPACE_CONFLICTS)];
}

/** Drops resolved-record fields that are identical to the confirmed current
 * values, so a resolved copy only stores what is actually recoverable. */
export function slimResolvedWorkspaceConflictRecord(
  record: WorkspaceConflictRecord,
  currentFields: Partial<Record<WorkspaceStorageField, unknown>>,
): WorkspaceConflictRecord {
  const keptKeys = new Set(Object.entries(record.pending.fields)
    .filter(([key, value]) => (
      !Object.prototype.hasOwnProperty.call(currentFields, key)
      || !workspaceValuesEqual(value, currentFields[key as WorkspaceStorageField])
    ))
    .map(([key]) => key));
  const fields = Object.fromEntries(Object.entries(record.pending.fields).filter(([key]) => keptKeys.has(key)));
  const baseFields = Object.fromEntries(Object.entries(record.pending.baseFields ?? {}).filter(([key]) => keptKeys.has(key)));
  const baseHashes = Object.fromEntries(Object.entries(record.pending.baseHashes ?? {}).filter(([key]) => keptKeys.has(key)));
  return withFreshConflictFingerprint({
    ...record,
    pending: {
      ...record.pending,
      fields,
      baseFields,
      baseHashes,
      forceFields: record.pending.forceFields?.filter((field) => keptKeys.has(field)),
    },
  });
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeEntityArrays(current: unknown[], copy: unknown[], propertyOverrides?: Map<string, Record<string, unknown>>): unknown[] {
  const copyHasIds = copy.every((entity) => isPlainObjectRecord(entity) && typeof entity.id === 'string');
  if (!copyHasIds) return copy;
  const currentHasIds = current.some((entity) => isPlainObjectRecord(entity) && typeof entity.id === 'string');
  if (!currentHasIds) return copy;
  const copyById = new Map(copy.map((entity) => [(entity as Record<string, unknown>).id as string, entity]));
  const currentIds = new Set<string>();
  const mergedCurrent = current.map((entity) => {
    const id = isPlainObjectRecord(entity) && typeof entity.id === 'string' ? entity.id : null;
    if (id) currentIds.add(id);
    // Property-level recovery (conflictPaths) only replaces the conflicting
    // property/sub-tree of an entity, keeping every other current property.
    if (id && propertyOverrides?.has(id) && isPlainObjectRecord(entity)) {
      const copyEntity = copyById.get(id);
      if (isPlainObjectRecord(copyEntity)) {
        return applyPropertyOverrides(entity as Record<string, unknown>, propertyOverrides.get(id)!);
      }
    }
    return id && copyById.has(id) ? copyById.get(id) : entity;
  });
  const appended = copy.filter((entity) => !currentIds.has((entity as Record<string, unknown>).id as string));
  return [...mergedCurrent, ...appended];
}

/** Deep-sets dotted/indexed property paths (e.g. `blocks[block-1].header.date`) from copy onto current. */
function applyPropertyOverrides(
  current: Record<string, unknown>,
  propertyPaths: Record<string, unknown>,
): Record<string, unknown> {
  let result: Record<string, unknown> = { ...current };
  for (const [propertyPath, copyValue] of Object.entries(propertyPaths)) {
    result = withWorkspacePathValue(result, propertyPath, copyValue) as Record<string, unknown>;
  }
  return result;
}

/**
 * Entity/property-level merge between a conflict copy and the current workspace:
 * entity arrays merge by `id` (copy entities override same-id ones, missing
 * ones are appended back), schedule days merge per date, everything else
 * (settings objects etc.) replaces wholesale. When `conflictPaths` are given,
 * only the conflicting properties of each entity are taken from the copy and
 * the rest of the current entity is preserved. Current entities absent from the
 * copy are never deleted.
 */
export function mergeConflictCopyIntoCurrent(
  picked: Partial<Record<WorkspaceStorageField, unknown>>,
  current: Partial<Record<WorkspaceStorageField, unknown>>,
  conflictPaths?: readonly string[],
): Partial<Record<WorkspaceStorageField, unknown>> {
  const merged: Partial<Record<WorkspaceStorageField, unknown>> = {};
  for (const [fieldKey, copyValue] of Object.entries(picked)) {
    const field = fieldKey as WorkspaceStorageField;
    const currentValue = current[field];
    if (Array.isArray(copyValue) && Array.isArray(currentValue)) {
      const fieldOverrides = new Map<string, Record<string, unknown>>();
      for (const path of conflictPaths ?? []) {
        const parsed = parseWorkspaceConflictPath(path);
        if (parsed.field !== field || !parsed.entityId || !parsed.property || parsed.isOrder) continue;
        const copyEntity = copyValue.find((item) => isPlainObjectRecord(item) && item.id === parsed.entityId);
        if (!isPlainObjectRecord(copyEntity)) continue;
        const copyAtPath = readWorkspacePathValue(copyEntity, parsed.property);
        if (copyAtPath === undefined) continue;
        const overrides = fieldOverrides.get(parsed.entityId) ?? {};
        overrides[parsed.property] = copyAtPath;
        fieldOverrides.set(parsed.entityId, overrides);
      }
      merged[field] = fieldOverrides.size > 0
        ? mergeEntityArrays(currentValue, copyValue, fieldOverrides)
        : mergeEntityArrays(currentValue, copyValue);
    } else if (field === 'schedules' && isPlainObjectRecord(copyValue) && isPlainObjectRecord(currentValue)) {
      merged[field] = { ...currentValue, ...copyValue };
    } else {
      merged[field] = copyValue;
    }
  }
  return merged;
}

export interface QueueWorkspaceFieldOptions {
  origin: WorkspaceMutationOrigin;
  /**
   * Local user actions must still be journaled while remote hydration is
   * suppressing subscription-based tracking.
   */
  bypassSuppression?: boolean;
  /**
   * Subscription tracking is a fallback for direct store writes and remote
   * normalization. It may fill missing fields but must not replace an
   * explicit local action that is already pending.
   */
  preservePendingFields?: boolean;
  /** Bypasses conflict comparison only for explicitly confirmed fields. */
  forceFields?: WorkspaceStorageField[];
}

const queueStorage = createScopedStorage('workspace_sync_queue');
const QUEUE_KEY = 'pending-v1';
/**
 * Baseline snapshots used for three-way merging live in their own record.
 * They only change when a field is queued for the first time or after a
 * rebase, so separating them keeps every edit from re-serializing two full
 * copies of the workspace into IndexedDB.
 */
const QUEUE_BASE_KEY = 'pending-base-v1';
const CONFLICTS_KEY = 'conflicts-v1';
const DEVICE_KEY = 'smart-line-device-id';
const QUEUE_GENERATION_KEY = 'smart-line-workspace-sync-generation-v1';
const EMERGENCY_QUEUE_KEY = 'smart-line-workspace-sync-emergency-v1';
const QUEUE_LOCK_NAME = 'smart-line-workspace-sync-queue-v1';
const QUEUE_FALLBACK_LOCK_KEY = 'smart-line-workspace-sync-queue-lock-v1';
const QUEUE_FALLBACK_LEASE_MS = 15_000;
const QUEUE_FALLBACK_SETTLE_MS = 32;
export type WorkspaceQueueErrorKind =
  /** IndexedDB 写入失败，已降级到 emergency 存储，数据未丢失但需要页面保持开启。 */
  | 'storage_write_failed'
  /** A non-user mutation attempted to enter the user outbox and was rejected. */
  | 'system_origin_blocked'
  /** 待同步数据补传失败（flush 异常），巡检机制会自动重试。 */
  | 'flush_failed'
  /** 同步队列持续变化（多源写入竞争），暂停并需要用户等待。 */
  | 'flush_restart_exhausted'
  /** 云端工作区持续变化（多人/多设备写入竞争），暂停并等待对端完成。 */
  | 'cloud_drift_exhausted';

export interface WorkspaceQueueErrorDetail {
  kind: WorkspaceQueueErrorKind;
  message: string;
}

export const WORKSPACE_QUEUE_EVENT = 'smartline:workspace-queue';
export const WORKSPACE_QUEUE_ERROR_EVENT = 'smartline:workspace-queue-error';
export const workspaceQueueTabId = crypto.randomUUID();
const isBrowserRuntime = typeof window !== 'undefined'
  && typeof document !== 'undefined'
  && !(typeof process !== 'undefined' && process.versions?.node);
export const workspaceQueueChannel = !isBrowserRuntime
  || typeof BroadcastChannel === 'undefined'
  ? null
  : new BroadcastChannel('smartline-workspace-v1');

let writeChain = Promise.resolve();
let trackingSuppressionDepth = 0;
let systemMutationSuppressionDepth = 0;
let connectionMutationCaptureDepth = 0;
let volatilePending: PendingWorkspaceSync | null = null;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

interface QueueFallbackLease {
  token: string;
  expiresAt: number;
}

function readFallbackLease(): QueueFallbackLease | null {
  try {
    const value = JSON.parse(localStorage.getItem(QUEUE_FALLBACK_LOCK_KEY) ?? 'null') as QueueFallbackLease | null;
    return value && typeof value.token === 'string' && typeof value.expiresAt === 'number' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Safari versions without the Web Locks API still need one shared critical
 * section for the read-merge-write queue transaction. A short localStorage
 * lease is used only as that compatibility mutex; the queue itself remains
 * durably stored in IndexedDB.
 */
async function withFallbackQueueStorageLock<T>(operation: () => Promise<T>): Promise<T> {
  const token = crypto.randomUUID();
  const deadline = Date.now() + QUEUE_FALLBACK_LEASE_MS;

  while (Date.now() < deadline) {
    const lease = readFallbackLease();
    if (!lease || lease.expiresAt <= Date.now()) {
      try {
        localStorage.setItem(QUEUE_FALLBACK_LOCK_KEY, JSON.stringify({
          token,
          expiresAt: Date.now() + QUEUE_FALLBACK_LEASE_MS,
        } satisfies QueueFallbackLease));
      } catch {
        // Private/restricted browser modes can deny localStorage entirely. The
        // queue's existing emergency journal still protects local edits, but
        // the cross-tab serialization guarantee cannot be provided there.
        return await operation();
      }

      // localStorage has no compare-and-set. Let simultaneous contenders write
      // their claims, then only the last lease owner may enter the transaction.
      await delay(QUEUE_FALLBACK_SETTLE_MS);
      if (readFallbackLease()?.token === token) {
        const renewal = window.setInterval(() => {
          try {
            if (readFallbackLease()?.token === token) {
              localStorage.setItem(QUEUE_FALLBACK_LOCK_KEY, JSON.stringify({
                token,
                expiresAt: Date.now() + QUEUE_FALLBACK_LEASE_MS,
              } satisfies QueueFallbackLease));
            }
          } catch { /* compatibility lock only */ }
        }, Math.floor(QUEUE_FALLBACK_LEASE_MS / 3));
        try {
          // Re-verify the lease immediately before the operation. This closes the
          // race window where Tab B writes its token between our settle-check
          // (line 124) and the actual operation start, which would otherwise allow
          // both tabs to enter the critical section.
          if (readFallbackLease()?.token !== token) {
            throw new Error('同步队列锁已被其他标签页接管，本次写入被中止以避免冲突。请稍后重试。');
          }
          return await operation();
        } finally {
          window.clearInterval(renewal);
          try {
            if (readFallbackLease()?.token === token) localStorage.removeItem(QUEUE_FALLBACK_LOCK_KEY);
          } catch { /* compatibility lock only */ }
        }
      }
    }
    await delay(QUEUE_FALLBACK_SETTLE_MS);
  }

  throw new Error('等待其他标签页完成同步队列写入超时，请保持页面开启后重试。');
}

async function withQueueStorageLock<T>(operation: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request) return await withFallbackQueueStorageLock(operation);
  return locks.request(QUEUE_LOCK_NAME, { mode: 'exclusive' }, operation);
}

function readEmergencyPending(): PendingWorkspaceSync | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(EMERGENCY_QUEUE_KEY) ?? 'null') as PendingWorkspaceSync | null;
    return parsed?.version === 1 && parsed.fields && typeof parsed.fields === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function preserveEmergencyPending(pending: PendingWorkspaceSync): void {
  volatilePending = pending;
  try {
    localStorage.setItem(EMERGENCY_QUEUE_KEY, JSON.stringify(pending));
  } catch {
    // The in-memory copy remains available until the page is closed.
  }
  window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_ERROR_EVENT, {
    detail: {
      kind: 'storage_write_failed',
      message: '离线变更尚未安全写入同步队列，请勿关闭页面并尽快重试。',
    } satisfies WorkspaceQueueErrorDetail,
  }));
}

function clearEmergencyPending(
  expected?: Pick<PendingWorkspaceSync, 'writeId' | 'updatedAt' | 'deviceId'>,
  superseded?: Pick<PendingWorkspaceSync, 'writeId' | 'updatedAt' | 'deviceId'>,
): void {
  const emergency = volatilePending ?? readEmergencyPending();
  if (emergency && expected && !isWorkspaceRevisionSuperseded(
    getPendingWorkspaceSyncToken(emergency),
    getPendingWorkspaceSyncToken(expected),
    superseded ? getPendingWorkspaceSyncToken(superseded) : undefined,
  )) return;
  volatilePending = null;
  try { localStorage.removeItem(EMERGENCY_QUEUE_KEY); } catch { /* optional emergency storage */ }
}

export function setWorkspaceQueueSuppressed(value: boolean): void {
  trackingSuppressionDepth = value
    ? trackingSuppressionDepth + 1
    : Math.max(0, trackingSuppressionDepth - 1);
}

export function isWorkspaceQueueSuppressed(): boolean {
  return trackingSuppressionDepth > 0;
}

export function setWorkspaceSystemMutationSuppressed(value: boolean): void {
  systemMutationSuppressionDepth = value
    ? systemMutationSuppressionDepth + 1
    : Math.max(0, systemMutationSuppressionDepth - 1);
}

export function isWorkspaceSystemMutationSuppressed(): boolean {
  return systemMutationSuppressionDepth > 0;
}

/**
 * First-time room discovery can take several network round trips. Keep local
 * edits made during that window in the durable workspace queue even before a
 * unified-room setting has been committed, so later hydration cannot replace
 * an edit that happened after the safety snapshot.
 */
export function setWorkspaceConnectionMutationCapture(value: boolean): void {
  connectionMutationCaptureDepth = value
    ? connectionMutationCaptureDepth + 1
    : Math.max(0, connectionMutationCaptureDepth - 1);
}

export function isWorkspaceConnectionMutationCaptureActive(): boolean {
  return connectionMutationCaptureDepth > 0;
}

function deviceId(): string {
  const existing = localStorage.getItem(DEVICE_KEY);
  if (existing) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem(DEVICE_KEY, created);
  return created;
}

/** Must run inside the shared queue lock so every tab observes one ordering. */
function nextWorkspaceQueueGeneration(): number {
  try {
    const current = Number(localStorage.getItem(QUEUE_GENERATION_KEY));
    const next = Number.isSafeInteger(current) && current >= 0 ? current + 1 : 1;
    localStorage.setItem(QUEUE_GENERATION_KEY, String(next));
    return next;
  } catch {
    // BroadcastChannel is only an optimization. A timestamp still lets the
    // receiving tab reject the common stale-message case when storage is denied.
    return Date.now();
  }
}

interface DurablePendingState {
  pending: PendingWorkspaceSync | null;
  /** Composed v2 storage state backing `pending`; null for legacy/empty queues. */
  storage: ComposedPendingStorage | null;
}

const EMPTY_DURABLE_STATE: DurablePendingState = {
  pending: null,
  storage: null,
};

/**
 * In-memory mirror of the v2 storage state this tab wrote last. It is only
 * trusted when `pending-v2` still carries the same `writeId`, so a write from
 * another tab (or a reload) always falls back to reading and composing the
 * durable records. On a cache hit the queue fields keep their original object
 * references, which lets a new edit be diffed against the previous value with
 * reference equality instead of re-serializing the whole field.
 */
let cachedPendingStorage: ComposedPendingStorage | null = null;

function pendingFromStorage(storage: ComposedPendingStorage): PendingWorkspaceSync {
  const meta = storage.meta;
  return {
    version: 1,
    generation: meta.generation,
    writeId: meta.writeId,
    deviceId: meta.deviceId,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    fields: { ...storage.fields } as Partial<Record<WorkspaceStorageField, unknown>>,
    baseHashes: meta.baseHashes as Partial<Record<WorkspaceStorageField, string>> | undefined,
    baseFields: storage.baseFields
      ? { ...storage.baseFields } as Partial<Record<WorkspaceStorageField, unknown>>
      : undefined,
    forceFields: meta.forceFields as WorkspaceStorageField[] | undefined,
    origin: meta.origin,
  };
}

/**
 * Reads the durable pending revision. The v2 layout (per-field records with
 * entity deltas) is preferred; a legacy `pending-v1` record is still readable
 * as-is and is migrated to v2 by the next write.
 */
async function readDurablePendingState(): Promise<DurablePendingState> {
  // IndexedDB errors propagate to callers, which already fall back to the
  // emergency copy or report a retryable failure.
  const meta = await queueStorage.getItem<unknown>(WORKSPACE_QUEUE_META_KEY);
  if (isPendingMetaV2(meta)) {
    const cached = cachedPendingStorage;
    if (cached && cached.meta.writeId === meta.writeId && cached.meta.deviceId === meta.deviceId) {
      return { pending: pendingFromStorage(cached), storage: cached };
    }
    const storage = await readPendingStorage(queueStorage, meta);
    if (!storage) return EMPTY_DURABLE_STATE;
    cachedPendingStorage = storage;
    return { pending: pendingFromStorage(storage), storage };
  }
  cachedPendingStorage = null;

  const raw = await queueStorage.getItem<PendingWorkspaceSync>(QUEUE_KEY);
  if (!raw) return EMPTY_DURABLE_STATE;
  if (Object.prototype.hasOwnProperty.call(raw, 'baseFields')) {
    return { pending: raw, storage: null };
  }
  const base = await queueStorage.getItem<Partial<Record<WorkspaceStorageField, unknown>>>(QUEUE_BASE_KEY);
  return {
    pending: base ? { ...raw, baseFields: base } : raw,
    storage: null,
  };
}

/**
 * Persists a pending revision. Entity-array fields are written as small
 * append-only deltas over their baseline; the metadata record is the commit
 * point and superseded records are removed afterwards.
 */
async function writeDurablePending(
  next: PendingWorkspaceSync,
  previous: DurablePendingState,
): Promise<void> {
  const writeId = next.writeId ?? crypto.randomUUID();
  const pending = writeId === next.writeId ? next : { ...next, writeId };
  const composed = await writePendingStorage(queueStorage, {
    generation: pending.generation,
    writeId,
    deviceId: pending.deviceId,
    createdAt: pending.createdAt,
    updatedAt: pending.updatedAt,
    fields: pending.fields as Record<string, unknown>,
    baseFields: pending.baseFields as Record<string, unknown> | undefined,
    forceFields: pending.forceFields,
    origin: pending.origin,
    baseHashes: pending.baseHashes as Record<string, string> | undefined,
  }, previous.storage);
  cachedPendingStorage = composed;
  if (previous.storage === null) {
    // The v1 records were migrated into v2 by this write.
    try { await queueStorage.removeItem(QUEUE_KEY); } catch { /* migrated */ }
    try { await queueStorage.removeItem(QUEUE_BASE_KEY); } catch { /* migrated */ }
  }
}

async function removeDurablePending(): Promise<void> {
  cachedPendingStorage = null;
  await clearPendingStorage(queueStorage);
  try {
    await queueStorage.removeItem(QUEUE_KEY);
  } catch {
    // No legacy pending record to clean up.
  }
  try {
    await queueStorage.removeItem(QUEUE_BASE_KEY);
  } catch {
    // The base record is only consulted while a pending record exists.
  }
}

export function queueWorkspaceFields(
  fields: Partial<Record<WorkspaceStorageField, unknown>>,
  baseFields: Partial<Record<WorkspaceStorageField, unknown>> = {},
  options: QueueWorkspaceFieldOptions,
): Promise<void> {
  if (!canWorkspaceMutationEnqueue(options.origin)) {
    const message = 'System mutation origin "' + options.origin + '" was blocked from the user sync queue.';
    const isDevelopment = import.meta.env?.DEV === true
      || (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production');
    if (isDevelopment) return Promise.reject(new Error(message));
    console.warn('[workspace-queue]', message);
    window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_ERROR_EVENT, {
      detail: { kind: 'system_origin_blocked', message } satisfies WorkspaceQueueErrorDetail,
    }));
    return Promise.resolve();
  }
  const queueOrigin = options.origin;
  if (isWorkspaceQueueSuppressed() && !options.bypassSuppression) return Promise.resolve();
  if (Object.keys(fields).length === 0) return Promise.resolve();

  const localSaveStartedAt = Date.now();
  let attemptedPending: PendingWorkspaceSync | null = null;
  const operation = writeChain.then(() => withQueueStorageLock(async () => {
    let durableState: DurablePendingState = EMPTY_DURABLE_STATE;
    try {
      durableState = await readDurablePendingState();
    } catch {
      // Continue from the emergency copy so a temporary IndexedDB failure does
      // not discard edits made after the first failure.
    }
    const existing = volatilePending ?? readEmergencyPending() ?? durableState.pending;
    const now = new Date().toISOString();
    const baseHashes = { ...(existing?.baseHashes ?? {}) };
    const initialBaseFields = { ...(existing?.baseFields ?? {}) };
    for (const [key, value] of Object.entries(baseFields) as Array<[WorkspaceStorageField, unknown]>) {
      // The full baseline snapshot is what enables entity/property-level
      // three-way merging. Hashing it on every first edit was pure overhead
      // (the hash fallback is only consulted for legacy fields without a
      // baseline), so the hash is no longer computed here.
      if (!Object.prototype.hasOwnProperty.call(initialBaseFields, key)) initialBaseFields[key] = value;
    }
    const incoming: PendingWorkspaceSync = {
      version: 1,
      generation: nextWorkspaceQueueGeneration(),
      writeId: crypto.randomUUID(),
      deviceId: existing?.deviceId || deviceId(),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      fields,
      baseHashes,
      baseFields: initialBaseFields,
      forceFields: [...new Set([
        ...(existing?.forceFields ?? []),
        ...(options.forceFields ?? []),
      ])],
      origin: queueOrigin,
    };
    const nextFields: Record<string, unknown> = options.preservePendingFields
      ? { ...fields, ...(existing?.fields ?? {}) }
      : { ...(existing?.fields ?? {}), ...fields };
    const conflictingPathList: string[] = [];
    if (existing && !options.preservePendingFields) {
      // Merging the whole field against the pending copy costs O(field size).
      // It is only needed when the pending value no longer equals the new
      // baseline (another tab or an ack-rebase touched the same field in
      // between). Identical references merge to the local value by definition.
      for (const [key, localValue] of Object.entries(fields) as Array<[WorkspaceStorageField, unknown]>) {
        if (!Object.prototype.hasOwnProperty.call(existing.fields, key)) continue;
        if (!Object.prototype.hasOwnProperty.call(baseFields, key)) continue;
        if (existing.fields[key] === baseFields[key]) continue;
        const merged = mergeWorkspaceFieldChanges(
          { [key]: localValue },
          { [key]: baseFields[key] },
          { [key]: existing.fields[key] },
        );
        if (Object.prototype.hasOwnProperty.call(merged.fields, key)) nextFields[key] = merged.fields[key];
        conflictingPathList.push(...merged.conflicts);
      }
    }
    const conflictingPaths = [...new Set(conflictingPathList)];
    const conflictingFields = [...new Set(conflictingPaths.map((path) => (
      path.split(/[.[]/, 1)[0] as WorkspaceStorageField
    )))];
    const next: PendingWorkspaceSync = {
      ...incoming,
      fields: nextFields,
    };
    attemptedPending = next;
    await writeDurablePending(next, durableState);
    markWorkspaceSyncDirty();
    recordWorkspaceLocalSaved(Date.now() - localSaveStartedAt);
    if (existing && conflictingFields.length > 0) {
      const conflicts = await readStoredConflicts();
      const conflict = compactWorkspaceConflictRecord({
        id: crypto.randomUUID(),
        detectedAt: now,
        remoteUpdatedAt: existing.updatedAt,
        status: 'active',
        pending: incoming,
        remoteFields: Object.fromEntries(conflictingFields.map((field) => [field, existing.fields[field]])),
        conflictingFields,
        conflictPaths: conflictingPaths,
      }, conflictingFields, conflictingPaths);
      const upsert = upsertWorkspaceConflictRecord(conflicts, conflict);
      await writeStoredConflicts(upsert.records, conflictPayloadIdsChanged(conflicts, upsert.records));
      if (!upsert.deduped) window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_ERROR_EVENT, {
        detail: {
          kind: 'flush_failed',
          message: '检测到两个标签页同时修改同一内容；两个版本均已保留，请在同步设置中处理。',
        } satisfies WorkspaceQueueErrorDetail,
      }));
    }
    // A successfully persisted revision supersedes the emergency snapshot it
    // was built from. Matching only `next` leaves an older volatile revision
    // permanently ahead of IndexedDB after a transient storage failure.
    clearEmergencyPending(next, existing ?? undefined);
    // Other tabs already hold the untouched pending fields; broadcasting only
    // the fields this revision changed keeps every edit from cloning the whole
    // pending payload to every tab.
    const changedBroadcastFields = Object.fromEntries(
      Object.keys(fields)
        .filter((key) => Object.prototype.hasOwnProperty.call(next.fields, key))
        .map((key) => [key, next.fields[key as WorkspaceStorageField]]),
    );
    workspaceQueueChannel?.postMessage({
      version: 1,
      type: 'fields',
      source: workspaceQueueTabId,
      generation: next.generation,
      fields: changedBroadcastFields,
    });
    window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
    workspaceQueueChannel?.postMessage({
      version: 1,
      type: 'queue-ready',
      source: workspaceQueueTabId,
    });
  }));
  writeChain = operation.catch(async (error) => {
    if (attemptedPending) {
      preserveEmergencyPending(attemptedPending);
    } else {
      // A compatibility lock can time out before the durable transaction has
      // started. Keep this user intent in the emergency outbox instead of
      // silently leaving a local-only edit that can never be uploaded.
      let durablePending: PendingWorkspaceSync | null = null;
      try { durablePending = (await readDurablePendingState()).pending; } catch { /* emergency copy still protects */ }
      const existing = volatilePending ?? readEmergencyPending() ?? durablePending;
      const now = new Date().toISOString();
      const baseFieldsForEmergency = { ...(existing?.baseFields ?? {}) };
      for (const [key, value] of Object.entries(baseFields) as Array<[WorkspaceStorageField, unknown]>) {
        if (!Object.prototype.hasOwnProperty.call(baseFieldsForEmergency, key)) {
          baseFieldsForEmergency[key] = value;
        }
      }
      preserveEmergencyPending({
        version: 1,
        generation: existing?.generation ?? Date.now(),
        writeId: crypto.randomUUID(),
        deviceId: existing?.deviceId || deviceId(),
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        fields: { ...(existing?.fields ?? {}), ...fields },
        baseFields: baseFieldsForEmergency,
        baseHashes: existing?.baseHashes,
        forceFields: [...new Set([...(existing?.forceFields ?? []), ...(options.forceFields ?? [])])],
        origin: queueOrigin,
      });
    }
    console.warn('[workspace-queue] 保存待同步变更失败：', error);
  });
  return operation;
}

/** Broadcasts a leader's hydrated cloud changes to tabs that deliberately do
 * not keep their own Liveblocks connection open. */
export function broadcastWorkspaceFields(
  fields: Partial<Record<WorkspaceStorageField, unknown>>,
): void {
  if (Object.keys(fields).length === 0) return;
  void withQueueStorageLock(async () => {
    workspaceQueueChannel?.postMessage({
      version: 1,
      type: 'fields',
      source: workspaceQueueTabId,
      generation: nextWorkspaceQueueGeneration(),
      fields,
    });
  }).catch((error) => console.warn('[workspace-queue] 跨标签页广播失败：', error));
}

export async function readPendingWorkspaceSync(): Promise<PendingWorkspaceSync | null> {
  await writeChain;
  try {
    return volatilePending
      ?? readEmergencyPending()
      ?? (await readDurablePendingState()).pending;
  } catch {
    return volatilePending ?? readEmergencyPending();
  }
}

export function getPendingWorkspaceSyncToken(
  pending: Pick<PendingWorkspaceSync, 'writeId' | 'updatedAt' | 'deviceId'>,
): string {
  return pending.writeId ?? `${pending.deviceId}:${pending.updatedAt}`;
}

export async function clearPendingWorkspaceSync(
  expected?: Pick<PendingWorkspaceSync, 'writeId' | 'updatedAt' | 'deviceId'>,
): Promise<void> {
  const clearOperation = writeChain.then(() => withQueueStorageLock(async () => {
    const emergency = volatilePending ?? readEmergencyPending();
    if (emergency && (!expected || getPendingWorkspaceSyncToken(emergency) === getPendingWorkspaceSyncToken(expected))) {
      clearEmergencyPending(expected);
    }
    try {
      const current = (await readDurablePendingState()).pending;
      if (!current) return;
      if (expected && getPendingWorkspaceSyncToken(current) !== getPendingWorkspaceSyncToken(expected)) return;
      await removeDurablePending();
    } catch (error) {
      if (emergency) return;
      throw error;
    }
  }));
  // Queue clearing participates in the same serialization chain as writes, so
  // a late writer can never be deleted by an older flush.
  writeChain = clearOperation.catch(() => undefined);
  await clearOperation;
}

/**
 * Atomically acknowledges whatever queue revision currently contains the
 * exact values that were written to cloud storage. A revision token may have
 * changed while keeping the same final values; a genuinely newer/different
 * edit is serialized after this operation or fails the value comparison and
 * is therefore never deleted.
 */
export async function acknowledgeAppliedWorkspaceSync(
  appliedFields: Partial<Record<WorkspaceStorageField, unknown>>,
): Promise<boolean> {
  const acknowledgeOperation = writeChain.then(() => withQueueStorageLock(async () => {
    // Deep structural equality is equivalent to the previous SHA-256 compare
    // but does not serialize two multi-megabyte payloads on every ack.
    const emergency = volatilePending ?? readEmergencyPending();
    if (emergency && !workspaceValuesEqual(emergency.fields, appliedFields)) return false;

    const durable = (await readDurablePendingState()).pending;
    if (durable && !workspaceValuesEqual(durable.fields, appliedFields)) return false;

    if (emergency) clearEmergencyPending(emergency);
    if (durable) await removeDurablePending();
    return true;
  }));
  writeChain = acknowledgeOperation.then(() => undefined, () => undefined);
  return acknowledgeOperation;
}

function pickConflictFields(
  source: Partial<Record<WorkspaceStorageField, unknown>> | undefined,
  keep: ReadonlySet<WorkspaceStorageField>,
): Partial<Record<WorkspaceStorageField, unknown>> {
  return Object.fromEntries(Object.entries(source ?? {})
    .filter(([key]) => keep.has(key as WorkspaceStorageField))) as Partial<Record<WorkspaceStorageField, unknown>>;
}

function trimConflictEntityArray(value: unknown, entityIds: ReadonlySet<string>): unknown {
  if (!isQueueEntityArray(value)) return value;
  return value.filter((entity) => entityIds.has(entity.id));
}

/**
 * Conflict copies keep only what recovery needs:
 * - fields not involved in the conflict are dropped;
 * - entity arrays are trimmed to the entities named by `conflictPaths`
 *   (recovery merges those entities back by id and never deletes the others);
 * - a hard per-record byte budget drops the remote comparison copy first,
 *   then baseline copies, then whole fields (recorded in `truncatedFields`),
 *   so a large workspace can never make conflict persistence fail.
 */
export function compactWorkspaceConflictRecord(
  record: WorkspaceConflictRecord,
  conflictingFields?: readonly WorkspaceStorageField[],
  conflictPaths?: readonly string[],
): WorkspaceConflictRecord {
  const keep = new Set<WorkspaceStorageField>(
    conflictingFields && conflictingFields.length > 0
      ? conflictingFields
      : Object.keys(record.pending.fields) as WorkspaceStorageField[],
  );
  const entityIdsByField = new Map<WorkspaceStorageField, Set<string>>();
  for (const path of conflictPaths ?? []) {
    const parsed = parseWorkspaceConflictPath(path);
    if (!parsed.entityId) continue;
    const ids = entityIdsByField.get(parsed.field as WorkspaceStorageField) ?? new Set<string>();
    ids.add(parsed.entityId);
    entityIdsByField.set(parsed.field as WorkspaceStorageField, ids);
  }
  const fields = pickConflictFields(record.pending.fields, keep);
  const baseFields = pickConflictFields(record.pending.baseFields, keep);
  const baseHashes = Object.fromEntries(Object.entries(record.pending.baseHashes ?? {})
    .filter(([key]) => keep.has(key as WorkspaceStorageField)));
  const remoteFields = record.remoteFields ? pickConflictFields(record.remoteFields, keep) : undefined;
  for (const [field, ids] of entityIdsByField) {
    if (Object.prototype.hasOwnProperty.call(fields, field)) fields[field] = trimConflictEntityArray(fields[field], ids);
    if (Object.prototype.hasOwnProperty.call(baseFields, field)) baseFields[field] = trimConflictEntityArray(baseFields[field], ids);
    if (remoteFields && Object.prototype.hasOwnProperty.call(remoteFields, field)) {
      remoteFields[field] = trimConflictEntityArray(remoteFields[field], ids);
    }
  }
  const pending: PendingWorkspaceSync = {
    ...record.pending,
    fields,
    baseFields,
    baseHashes,
    forceFields: record.pending.forceFields?.filter((field) => keep.has(field)),
  };
  const truncatedFields = new Set<WorkspaceStorageField>(record.truncatedFields ?? []);
  const current: WorkspaceConflictRecord = { ...record, pending };
  if (remoteFields && Object.keys(remoteFields).length > 0) current.remoteFields = remoteFields;
  else delete current.remoteFields;
  const overBudget = () => estimateQueueJsonBytes({
    fields: current.pending.fields,
    baseFields: current.pending.baseFields ?? null,
    remoteFields: current.remoteFields ?? null,
  }) > MAX_WORKSPACE_CONFLICT_RECORD_BYTES;
  if (overBudget()) delete current.remoteFields;
  while (overBudget() && pending.baseFields && Object.keys(pending.baseFields).length > 0) {
    const largest = (Object.keys(pending.baseFields) as WorkspaceStorageField[])
      .sort((left, right) => estimateQueueJsonBytes(pending.baseFields![right]) - estimateQueueJsonBytes(pending.baseFields![left]))[0];
    delete pending.baseFields[largest];
    if (pending.baseHashes) delete pending.baseHashes[largest];
  }
  while (overBudget() && Object.keys(pending.fields).length > 0) {
    const largest = (Object.keys(pending.fields) as WorkspaceStorageField[])
      .sort((left, right) => estimateQueueJsonBytes(pending.fields[right]) - estimateQueueJsonBytes(pending.fields[left]))[0];
    delete pending.fields[largest];
    if (pending.baseFields) delete pending.baseFields[largest];
    if (pending.baseHashes) delete pending.baseHashes[largest];
    if (pending.forceFields) pending.forceFields = pending.forceFields.filter((field) => field !== largest);
    truncatedFields.add(largest);
  }
  if (truncatedFields.size > 0) current.truncatedFields = [...truncatedFields];
  current.pending = { ...pending };
  return current;
}

export async function preserveWorkspaceConflict(
  pending: PendingWorkspaceSync,
  remoteUpdatedAt: string,
  remoteFields?: Partial<Record<WorkspaceStorageField, unknown>>,
  conflictingFields?: WorkspaceStorageField[],
  conflictPaths?: string[],
): Promise<void> {
  await withQueueStorageLock(async () => {
    const existing = await readStoredConflicts();
    const upsert = upsertWorkspaceConflictRecord(existing, compactWorkspaceConflictRecord({
      id: crypto.randomUUID(),
      detectedAt: new Date().toISOString(),
      remoteUpdatedAt,
      status: 'active',
      pending,
      remoteFields,
      conflictingFields,
      conflictPaths,
    }, conflictingFields, conflictPaths));
    // Conflict records are recovery data. Keep active and resolved entries;
    // identical content is deduped by upsertWorkspaceConflictRecord.
    await writeStoredConflicts(upsert.records, conflictPayloadIdsChanged(existing, upsert.records));
  });
}

export async function listWorkspaceConflicts(): Promise<WorkspaceConflictRecord[]> {
  return retainWorkspaceConflictRecords(await readStoredConflicts());
}

export function buildPendingWorkspaceSyncRemainder(
  pending: PendingWorkspaceSync,
  acknowledgedFields: WorkspaceStorageField[],
  writeId: string = crypto.randomUUID(),
): PendingWorkspaceSync | null {
  const acknowledged = new Set(acknowledgedFields);
  const fields = Object.fromEntries(Object.entries(pending.fields)
    .filter(([field]) => !acknowledged.has(field as WorkspaceStorageField)));
  if (Object.keys(fields).length === 0) return null;
  const keep = <T>(values: Partial<Record<WorkspaceStorageField, T>> | undefined) =>
    Object.fromEntries(Object.entries(values ?? {})
      .filter(([field]) => !acknowledged.has(field as WorkspaceStorageField)));
  return {
    ...pending,
    writeId,
    fields,
    baseFields: keep(pending.baseFields),
    baseHashes: keep(pending.baseHashes) as Partial<Record<WorkspaceStorageField, string>>,
    forceFields: pending.forceFields?.filter((field) => !acknowledged.has(field)),
  };
}

/** Removes only confirmed fields from the exact queue version that was read for this flush. */
export async function acknowledgeWorkspaceSyncFields(
  expected: PendingWorkspaceSync,
  fields: WorkspaceStorageField[],
): Promise<boolean> {
  const acknowledged = new Set(fields);
  if (acknowledged.size === 0) return true;
  const expectedToken = getPendingWorkspaceSyncToken(expected);
  const operation = writeChain.then(() => withQueueStorageLock(async () => {
    const remainderWriteId = crypto.randomUUID();
    const emergency = volatilePending ?? readEmergencyPending();
    if (emergency && getPendingWorkspaceSyncToken(emergency) !== expectedToken) return false;
    const durableState = await readDurablePendingState();
    const durable = durableState.pending;
    if (durable && getPendingWorkspaceSyncToken(durable) !== expectedToken) return false;

    if (emergency) {
      const remaining = buildPendingWorkspaceSyncRemainder(emergency, [...acknowledged], remainderWriteId);
      volatilePending = remaining;
      try {
        if (remaining) localStorage.setItem(EMERGENCY_QUEUE_KEY, JSON.stringify(remaining));
        else localStorage.removeItem(EMERGENCY_QUEUE_KEY);
      } catch {
        // The in-memory emergency record remains authoritative for this page.
      }
    }
    if (durable) {
      const remaining = buildPendingWorkspaceSyncRemainder(durable, [...acknowledged], remainderWriteId);
      if (remaining) await writeDurablePending(remaining, durableState);
      else await removeDurablePending();
    }
    return true;
  }));
  writeChain = operation.then(() => undefined, () => undefined);
  return await operation;
}

export type WorkspaceSyncFieldAcknowledgement = 'acknowledged' | 'rebased' | 'superseded';

/** Advances only fields that remain pending to a cloud value already confirmed
 * for this device. It deliberately preserves the newer local values. */
export async function rebasePendingWorkspaceSyncFields(
  pending: PendingWorkspaceSync,
  fields: Iterable<WorkspaceStorageField>,
  confirmedFields: Partial<Record<WorkspaceStorageField, unknown>>,
): Promise<PendingWorkspaceSync | null> {
  const fieldsToRebase = [...fields].filter((field) => (
    Object.prototype.hasOwnProperty.call(pending.fields, field)
      && Object.prototype.hasOwnProperty.call(confirmedFields, field)
  ));
  if (fieldsToRebase.length === 0) return null;
  const baseFields = { ...(pending.baseFields ?? {}) };
  const baseHashes = { ...(pending.baseHashes ?? {}) };
  for (const field of fieldsToRebase) {
    const confirmed = confirmedFields[field];
    baseFields[field] = confirmed;
    baseHashes[field] = await hashWorkspaceValue(confirmed);
  }
  return { ...pending, baseFields, baseHashes };
}

/**
 * Confirms the fields that reached the cloud, or advances a newer local
 * revision to that confirmed cloud baseline. The latter is the normal shape
 * of rapid edits: A→B is in flight while the user has already changed B→C.
 * Without the rebase, the next three-way merge compares C with the old A and
 * mistakes our own confirmed B for a competing edit.
 */
export async function acknowledgeOrRebaseWorkspaceSyncFields(
  expected: PendingWorkspaceSync,
  fields: WorkspaceStorageField[],
  confirmedFields: Partial<Record<WorkspaceStorageField, unknown>>,
): Promise<WorkspaceSyncFieldAcknowledgement> {
  const acknowledged = new Set(fields);
  if (acknowledged.size === 0) return 'acknowledged';
  const expectedToken = getPendingWorkspaceSyncToken(expected);
  const operation = writeChain.then(() => withQueueStorageLock(async () => {
    const emergency = volatilePending ?? readEmergencyPending();
    const durableState = await readDurablePendingState();
    const durable = durableState.pending;
    const candidates = [emergency, durable].filter((item): item is PendingWorkspaceSync => Boolean(item));
    if (candidates.length === 0) return 'acknowledged' as const;

    let rebasedAny = false;
    let acknowledgedAny = false;
    const advance = async (pending: PendingWorkspaceSync | null): Promise<PendingWorkspaceSync | null> => {
      if (!pending) return null;
      if (getPendingWorkspaceSyncToken(pending) === expectedToken) return null;
      const rebased = await rebasePendingWorkspaceSyncFields(pending, acknowledged, confirmedFields);
      if (!rebased) return pending;
      rebasedAny = true;
      return {
        ...rebased,
        writeId: crypto.randomUUID(),
        generation: nextWorkspaceQueueGeneration(),
      };
    };
    const acknowledge = (pending: PendingWorkspaceSync): PendingWorkspaceSync | null => {
      acknowledgedAny = true;
      return buildPendingWorkspaceSyncRemainder(pending, [...acknowledged], remainderWriteId);
    };

    const remainderWriteId = crypto.randomUUID();
    const nextEmergency = emergency && getPendingWorkspaceSyncToken(emergency) === expectedToken
      ? acknowledge(emergency)
      : await advance(emergency);
    const nextDurable = durable && getPendingWorkspaceSyncToken(durable) === expectedToken
      ? acknowledge(durable)
      : await advance(durable);
    if (!rebasedAny && !acknowledgedAny) return 'superseded' as const;

    volatilePending = nextEmergency;
    try {
      if (nextEmergency) localStorage.setItem(EMERGENCY_QUEUE_KEY, JSON.stringify(nextEmergency));
      else localStorage.removeItem(EMERGENCY_QUEUE_KEY);
    } catch { /* in-memory copy remains */ }
    if (nextDurable) await writeDurablePending(nextDurable, durableState);
    else if (durable) await removeDurablePending();
    const broadcast = nextDurable ?? nextEmergency;
    if (broadcast) {
      workspaceQueueChannel?.postMessage({
        version: 1,
        type: 'fields',
        source: workspaceQueueTabId,
        generation: broadcast.generation,
        fields: broadcast.fields,
      });
      window.dispatchEvent(new CustomEvent(WORKSPACE_QUEUE_EVENT));
      workspaceQueueChannel?.postMessage({ version: 1, type: 'queue-ready', source: workspaceQueueTabId });
    }
    return rebasedAny ? 'rebased' as const : 'acknowledged' as const;
  }));
  writeChain = operation.then(() => undefined, () => undefined);
  return await operation;
}

export interface WorkspaceQueueSafetySnapshot {
  durablePending: PendingWorkspaceSync | null;
  emergencyPending: PendingWorkspaceSync | null;
  conflicts: WorkspaceConflictRecord[];
}

/** Read-only raw snapshot used by repair manifests; it never reconciles or clears records. */
export async function readWorkspaceQueueSafetySnapshot(): Promise<WorkspaceQueueSafetySnapshot> {
  await writeChain;
  let durablePending: PendingWorkspaceSync | null = null;
  try {
    durablePending = (await readDurablePendingState()).pending;
  } catch {
    // The emergency copy is still returned below.
  }
  return {
    durablePending,
    emergencyPending: volatilePending ?? readEmergencyPending(),
    conflicts: await readStoredConflicts(),
  };
}

export async function markWorkspaceConflictResolved(
  id: string,
  resolution: NonNullable<WorkspaceConflictRecord['resolution']>,
): Promise<void> {
  await withQueueStorageLock(async () => {
    const conflicts = await readStoredConflicts();
    const resolvedAt = new Date().toISOString();
    await writeStoredConflicts(retainWorkspaceConflictRecords(conflicts.map((item) => (
      item.id === id
        ? { ...item, status: 'resolved', resolvedAt, resolution }
        : item
    ))), new Set());
  });
}

export async function removeWorkspaceConflict(id: string): Promise<void> {
  throw new Error('Schema 8 恢复记录处于保留期，已阻止删除：' + id);
}

export async function replaceWorkspaceConflictPending(
  id: string,
  pending: PendingWorkspaceSync | null,
): Promise<void> {
  await withQueueStorageLock(async () => {
    const conflicts = await readStoredConflicts();
    const resolvedAt = new Date().toISOString();
    const next = retainWorkspaceConflictRecords(conflicts.map((item) => item.id !== id
      ? item
      : pending
        ? withFreshConflictFingerprint({ ...item, pending })
        : { ...item, status: 'resolved', resolvedAt, resolution: 'manual' }));
    await writeStoredConflicts(next, conflictPayloadIdsChanged(conflicts, next));
  });
}

/** Deletes one resolved recovery copy. Active conflict records are protected
 * and must be resolved through the normal UI flow first. */
export async function deleteResolvedWorkspaceConflict(id: string): Promise<boolean> {
  return withQueueStorageLock(async () => {
    const conflicts = await readStoredConflicts();
    const target = conflicts.find((item) => item.id === id);
    if (!target || normalizedConflict(target).status === 'active') return false;
    await writeStoredConflicts(
      retainWorkspaceConflictRecords(conflicts.filter((item) => item.id !== id)),
      new Set(),
    );
    return true;
  });
}

/** Deletes every resolved recovery copy. Active conflict records are kept.
 * Returns how many copies were removed. */
export async function clearResolvedWorkspaceConflicts(): Promise<number> {
  return withQueueStorageLock(async () => {
    const conflicts = await readStoredConflicts();
    const remaining = conflicts.filter((item) => normalizedConflict(item).status === 'active');
    const removed = conflicts.length - remaining.length;
    if (removed > 0) await writeStoredConflicts(retainWorkspaceConflictRecords(remaining), new Set());
    return removed;
  });
}

/** After an automatic resolution, strip resolved-copy fields that are identical
 * to the confirmed current values so only recoverable differences remain. */
export async function slimResolvedWorkspaceConflict(
  id: string,
  currentFields: Partial<Record<WorkspaceStorageField, unknown>>,
): Promise<void> {
  await withQueueStorageLock(async () => {
    const conflicts = await readStoredConflicts();
    const next = retainWorkspaceConflictRecords(conflicts.map((item) => (
      item.id === id && normalizedConflict(item).status !== 'active'
        ? slimResolvedWorkspaceConflictRecord(item, currentFields)
        : item
    )));
    await writeStoredConflicts(next, conflictPayloadIdsChanged(conflicts, next));
  });
}
