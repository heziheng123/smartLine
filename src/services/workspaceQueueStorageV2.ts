import { jsonValuesEqual } from './workspaceHashCore';

/**
 * Durable workspace queue storage (format v2).
 *
 * Every edit used to rewrite the complete `pending.fields` snapshot (often
 * several MB) into IndexedDB. The v2 layout splits the queue per field and
 * stores entity-array fields (tasks, groups, …) as an append-only delta over a
 * base/snapshot record:
 *
 * - `pending-v2` holds only small metadata plus, per field, pointers to the
 *   records that encode its base value and pending value.
 * - Every record key carries the revision's `writeId`, so a new revision writes
 *   new records first and commits by replacing `pending-v2` last. A crash
 *   before the commit leaves the previous revision untouched; unreferenced
 *   records are garbage-collected after the commit.
 * - Entity-array deltas store one entry per changed entity (`{ id, value }` or
 *   `{ id, deleted: true }`). When a delta outgrows its budget it is compacted
 *   into a full snapshot.
 */

export interface QueueStorageAdapter {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<T>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export const WORKSPACE_QUEUE_META_KEY = 'pending-v2';
export const WORKSPACE_QUEUE_RECORD_PREFIX = 'pv2|';

/** A field delta is compacted into a snapshot after this many entries. */
export const WORKSPACE_QUEUE_DELTA_MAX_ENTRIES = 128;
/** Or after the accumulated delta entries exceed this conservative byte budget. */
export const WORKSPACE_QUEUE_DELTA_MAX_BYTES = 40 * 1024;

export type QueueFieldRef =
  | { kind: 'snapshot'; key: string }
  | { kind: 'delta'; key: string; origin: 'base' | 'snapshot'; originKey?: string };

export interface QueueFieldStorageRef {
  /** Record holding the three-way merge baseline for this field. */
  baseKey?: string;
  /** Encoding of the latest pending value. */
  value: QueueFieldRef;
}

export interface PendingWorkspaceMetaV2 {
  version: 2;
  generation?: number;
  writeId: string;
  deviceId: string;
  createdAt: string;
  updatedAt: string;
  fields: Record<string, QueueFieldStorageRef>;
  forceFields?: string[];
  origin?: 'user' | 'restore';
  baseHashes?: Record<string, string>;
}

export interface QueueDeltaEntry {
  id: string;
  deleted?: true;
  value?: unknown;
}

export interface QueueDeltaRecord {
  entries: QueueDeltaEntry[];
  /**
   * Full pending id order. Only present when it cannot be derived from the
   * origin order plus entries (reorders / insertions in the middle).
   */
  order?: string[];
  /** Conservative byte estimate of `entries` only (compaction budget). */
  bytes: number;
}

interface QueueStoredValue {
  v: unknown;
}

export interface ComposedPendingStorage {
  meta: PendingWorkspaceMetaV2;
  /** Composed pending field values (in-memory references when cached). */
  fields: Record<string, unknown>;
  /** Base snapshots per field; undefined when no baseline was recorded. */
  baseFields?: Record<string, unknown>;
  /** Loaded delta records for delta-encoded fields. */
  deltas: Record<string, QueueDeltaRecord>;
  /**
   * True when `fields`/`baseFields` hold the exact objects from the last write
   * of this tab (so reference equality is a valid "unchanged" signal).
   */
  fromCache: boolean;
}

export interface PendingStorageWriteInput {
  generation?: number;
  writeId?: string;
  deviceId: string;
  createdAt: string;
  updatedAt: string;
  fields: Record<string, unknown>;
  baseFields?: Record<string, unknown>;
  forceFields?: string[];
  origin?: 'user' | 'restore';
  baseHashes?: Record<string, string>;
}

export function isPendingMetaV2(value: unknown): value is PendingWorkspaceMetaV2 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const meta = value as Partial<PendingWorkspaceMetaV2>;
  return meta.version === 2
    && typeof meta.writeId === 'string'
    && typeof meta.deviceId === 'string'
    && meta.fields !== null
    && typeof meta.fields === 'object'
    && !Array.isArray(meta.fields);
}

interface EntityRecord {
  id: string;
  [key: string]: unknown;
}

function isEntityRecord(value: unknown): value is EntityRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const id = (value as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0;
}

/** Entity arrays are mergeable by id; duplicates or non-entity items disqualify them. */
export function isQueueEntityArray(value: unknown): value is EntityRecord[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!isEntityRecord(item)) return false;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
  }
  return true;
}

/** Conservative UTF-8 byte estimate without allocating serialized copies. */
export function estimateQueueJsonBytes(value: unknown): number {
  if (value === null || value === undefined) return 5;
  if (typeof value === 'string') return value.length * 3 + 2;
  if (typeof value === 'number') return 8;
  if (typeof value === 'boolean') return 5;
  if (Array.isArray(value)) {
    let bytes = 2;
    for (const item of value) bytes += estimateQueueJsonBytes(item) + 1;
    return bytes;
  }
  if (typeof value === 'object') {
    let bytes = 2;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      bytes += key.length * 3 + 4 + estimateQueueJsonBytes(item);
    }
    return bytes;
  }
  return 8;
}

function queueDeltaEntryBytes(entry: QueueDeltaEntry): number {
  return entry.id.length * 3 + 16 + (entry.deleted === true ? 0 : estimateQueueJsonBytes(entry.value));
}

function queueOrderBytes(order: readonly string[]): number {
  let bytes = 2;
  for (const id of order) bytes += id.length * 3 + 3;
  return bytes;
}

export function queueDeltaRecordBytes(record: QueueDeltaRecord): number {
  return record.bytes + (record.order ? queueOrderBytes(record.order) : 0);
}

function deltaFitsBudget(record: QueueDeltaRecord): boolean {
  return record.entries.length <= WORKSPACE_QUEUE_DELTA_MAX_ENTRIES
    && record.bytes <= WORKSPACE_QUEUE_DELTA_MAX_BYTES;
}

interface EntityArrayDiff {
  entries: QueueDeltaEntry[];
  /** Actual id order of the next value when it cannot be derived. */
  explicitOrder?: string[];
  nextOrder: string[];
  addedOrDeleted: boolean;
  bytes: number;
}

/**
 * Computes the entity-level difference between two values of one field.
 * Comparison is JSON-equivalent (`jsonValuesEqual`) and short-circuits on
 * identical references, so unchanged entities cost almost nothing even when
 * the store recreated the outer array (e.g. `groups.map(group => ({ ...group }))`).
 */
export function diffQueueEntityArrays(previousValue: unknown, nextValue: unknown): EntityArrayDiff | null {
  if (!isQueueEntityArray(nextValue)) return null;
  if (previousValue !== undefined && !isQueueEntityArray(previousValue)) return null;
  const previous = previousValue ?? [];
  const previousById = new Map<string, EntityRecord>();
  for (const item of previous) previousById.set(item.id, item);
  const nextIds = new Set<string>();
  const nextOrder: string[] = [];
  for (const item of nextValue) {
    nextIds.add(item.id);
    nextOrder.push(item.id);
  }

  const entries: QueueDeltaEntry[] = [];
  let addedOrDeleted = false;
  let bytes = 0;
  for (const item of nextValue) {
    const prior = previousById.get(item.id);
    if (!prior) {
      const entry: QueueDeltaEntry = { id: item.id, value: item };
      entries.push(entry);
      bytes += queueDeltaEntryBytes(entry);
      addedOrDeleted = true;
    } else if (prior !== item && !jsonValuesEqual(prior, item)) {
      const entry: QueueDeltaEntry = { id: item.id, value: item };
      entries.push(entry);
      bytes += queueDeltaEntryBytes(entry);
    }
  }
  for (const item of previous) {
    if (!nextIds.has(item.id)) {
      const entry: QueueDeltaEntry = { id: item.id, deleted: true };
      entries.push(entry);
      bytes += queueDeltaEntryBytes(entry);
      addedOrDeleted = true;
    }
  }

  let explicitOrder: string[] | undefined;
  if (previous !== nextValue) {
    const derived: string[] = [];
    for (const item of previous) if (nextIds.has(item.id)) derived.push(item.id);
    for (const item of nextValue) if (!previousById.has(item.id)) derived.push(item.id);
    if (derived.length !== nextOrder.length || derived.some((id, index) => id !== nextOrder[index])) {
      explicitOrder = nextOrder;
    }
  }
  return { entries, explicitOrder, nextOrder, addedOrDeleted, bytes };
}

function appendQueueDelta(existing: QueueDeltaRecord | null, diff: EntityArrayDiff): QueueDeltaRecord {
  const entries = existing ? existing.entries.slice() : [];
  const indexById = new Map<string, number>();
  entries.forEach((entry, index) => indexById.set(entry.id, index));
  let bytes = existing?.bytes ?? 0;
  for (const entry of diff.entries) {
    const index = indexById.get(entry.id);
    if (index === undefined) {
      indexById.set(entry.id, entries.length);
      entries.push(entry);
      bytes += queueDeltaEntryBytes(entry);
    } else {
      bytes += queueDeltaEntryBytes(entry) - queueDeltaEntryBytes(entries[index]);
      entries[index] = entry;
    }
  }
  let order = existing?.order;
  if (diff.explicitOrder) order = diff.explicitOrder;
  else if (order && diff.addedOrDeleted) order = diff.nextOrder;
  return {
    entries,
    ...(order ? { order } : {}),
    bytes: Math.max(0, bytes),
  };
}

/** Applies a delta record over its origin value (an entity array or undefined). */
export function composeQueueDeltaValue(originValue: unknown, record: QueueDeltaRecord): unknown {
  const entriesById = new Map<string, QueueDeltaEntry>();
  for (const entry of record.entries) entriesById.set(entry.id, entry);
  const values = new Map<string, unknown>();
  const derivedOrder: string[] = [];
  const originItems = Array.isArray(originValue) ? originValue : [];
  for (const item of originItems) {
    if (!isEntityRecord(item)) continue;
    const entry = entriesById.get(item.id);
    if (entry) {
      if (entry.deleted === true) continue;
      values.set(item.id, entry.value);
      derivedOrder.push(item.id);
    } else if (!values.has(item.id)) {
      values.set(item.id, item);
      derivedOrder.push(item.id);
    }
  }
  for (const entry of record.entries) {
    if (entry.deleted === true || values.has(entry.id)) continue;
    values.set(entry.id, entry.value);
    derivedOrder.push(entry.id);
  }
  if (!record.order) return derivedOrder.map((id) => values.get(id));
  const ordered: unknown[] = [];
  const seen = new Set<string>();
  for (const id of record.order) {
    if (!values.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(values.get(id));
  }
  // Defensive: never drop entities missing from a stale/corrupt order list.
  for (const id of derivedOrder) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(values.get(id));
  }
  return ordered;
}

/** Reads and composes the v2 pending revision; returns null when none exists. */
export async function readPendingStorage(
  storage: QueueStorageAdapter,
  preloadedMeta?: unknown,
): Promise<ComposedPendingStorage | null> {
  const meta = preloadedMeta !== undefined
    ? preloadedMeta
    : await storage.getItem<PendingWorkspaceMetaV2>(WORKSPACE_QUEUE_META_KEY);
  if (!isPendingMetaV2(meta)) return null;
  const fields: Record<string, unknown> = {};
  const baseFields: Record<string, unknown> = {};
  const deltas: Record<string, QueueDeltaRecord> = {};
  let hasAnyBase = false;

  await Promise.all(Object.entries(meta.fields).map(async ([field, ref]) => {
    let baseValue: unknown;
    if (ref.baseKey) {
      const baseRecord = await storage.getItem<QueueStoredValue>(ref.baseKey);
      if (!baseRecord) throw new Error(`同步队列基线记录缺失：${field}`);
      baseValue = baseRecord.v;
      baseFields[field] = baseValue;
      hasAnyBase = true;
    }
    if (ref.value.kind === 'snapshot') {
      const snapshot = await storage.getItem<QueueStoredValue>(ref.value.key);
      if (!snapshot) throw new Error(`同步队列快照记录缺失：${field}`);
      fields[field] = snapshot.v;
      return;
    }
    const delta = await storage.getItem<QueueDeltaRecord>(ref.value.key);
    if (!delta || !Array.isArray(delta.entries)) {
      throw new Error(`同步队列增量记录缺失：${field}`);
    }
    let originValue = baseValue;
    if (ref.value.origin === 'snapshot') {
      const origin = ref.value.originKey
        ? await storage.getItem<QueueStoredValue>(ref.value.originKey)
        : null;
      if (!origin) throw new Error(`同步队列增量起点缺失：${field}`);
      originValue = origin.v;
    }
    deltas[field] = delta;
    fields[field] = composeQueueDeltaValue(originValue, delta);
  }));

  return {
    meta,
    fields,
    ...(hasAnyBase ? { baseFields } : {}),
    deltas,
    fromCache: false,
  };
}

interface FieldPlan {
  kind: 'reuse' | 'snapshot' | 'delta';
  ref?: QueueFieldRef;
  delta?: QueueDeltaRecord;
  value?: unknown;
  origin?: 'base' | 'snapshot';
  originKey?: string;
}

function planFieldValue(
  value: unknown,
  context: {
    prevRef?: QueueFieldStorageRef;
    prevValue: unknown;
    prevHasValue: boolean;
    prevDelta?: QueueDeltaRecord;
    prevFromCache: boolean;
    baseValue: unknown;
    hasBase: boolean;
    baseChanged: boolean;
  },
): FieldPlan {
  const { prevRef, prevValue, prevHasValue, prevDelta, prevFromCache, baseValue, hasBase, baseChanged } = context;
  // With a cache hit the previous value keeps its original references, so an
  // identical reference is an O(1) "unchanged" signal. Everything else is
  // decided by the entity diff below, which short-circuits on shared
  // references and never serializes the field.
  const sameReference = prevHasValue && prevFromCache && prevValue === value;

  if (prevRef) {
    if (prevRef.value.kind === 'snapshot') {
      if (sameReference || (prevHasValue && !prevFromCache && jsonValuesEqual(prevValue, value))) {
        return { kind: 'reuse', ref: prevRef.value };
      }
      const diff = diffQueueEntityArrays(prevValue, value);
      if (diff) {
        if (diff.entries.length === 0 && !diff.explicitOrder) {
          return { kind: 'reuse', ref: prevRef.value };
        }
        const record = appendQueueDelta(null, diff);
        if (deltaFitsBudget(record)) {
          return { kind: 'delta', origin: 'snapshot', originKey: prevRef.value.key, delta: record };
        }
      }
      return { kind: 'snapshot', value };
    }

    const anchored = prevDelta && !(prevRef.value.origin === 'base' && baseChanged);
    if (anchored && prevDelta) {
      if (sameReference) return { kind: 'reuse', ref: prevRef.value, delta: prevDelta };
      const diff = diffQueueEntityArrays(prevValue, value);
      if (diff) {
        if (diff.entries.length === 0 && !diff.explicitOrder) {
          return { kind: 'reuse', ref: prevRef.value, delta: prevDelta };
        }
        const record = appendQueueDelta(prevDelta, diff);
        if (deltaFitsBudget(record)) {
          return {
            kind: 'delta',
            origin: prevRef.value.origin,
            originKey: prevRef.value.originKey,
            delta: record,
          };
        }
      } else if (prevHasValue && jsonValuesEqual(prevValue, value)) {
        return { kind: 'reuse', ref: prevRef.value, delta: prevDelta };
      }
      return { kind: 'snapshot', value };
    }

    if (prevRef.value.origin === 'base' && baseChanged) {
      const diff = diffQueueEntityArrays(hasBase ? baseValue : undefined, value);
      if (diff && (diff.entries.length > 0 || diff.explicitOrder)) {
        const record = appendQueueDelta(null, diff);
        if (deltaFitsBudget(record)) return { kind: 'delta', origin: 'base', delta: record };
      }
      return { kind: 'snapshot', value };
    }
  }

  // New field (or a delta whose baseline changed and could not be re-anchored).
  if (hasBase && isQueueEntityArray(value) && (baseValue === undefined || isQueueEntityArray(baseValue))) {
    const diff = diffQueueEntityArrays(baseValue, value);
    if (diff && (diff.entries.length > 0 || diff.explicitOrder)) {
      const record = appendQueueDelta(null, diff);
      if (deltaFitsBudget(record)) return { kind: 'delta', origin: 'base', delta: record };
    }
  }
  return { kind: 'snapshot', value };
}

/**
 * Persists one pending revision. New records are written before the metadata
 * record commits the revision; obsolete records are removed afterwards.
 */
export async function writePendingStorage(
  storage: QueueStorageAdapter,
  next: PendingStorageWriteInput,
  previous: ComposedPendingStorage | null,
): Promise<ComposedPendingStorage> {
  const writeId = next.writeId ?? crypto.randomUUID();
  const prefix = `${WORKSPACE_QUEUE_RECORD_PREFIX}${writeId}|`;
  const writes: Array<{ key: string; value: unknown }> = [];
  const referenced = new Set<string>();
  const deltas: Record<string, QueueDeltaRecord> = {};
  const storedBaseFields: Record<string, unknown> = {};
  let hasAnyBase = false;

  const meta: PendingWorkspaceMetaV2 = {
    version: 2,
    writeId,
    deviceId: next.deviceId,
    createdAt: next.createdAt,
    updatedAt: next.updatedAt,
    fields: {},
    ...(next.generation !== undefined ? { generation: next.generation } : {}),
    ...(next.forceFields !== undefined ? { forceFields: next.forceFields } : {}),
    ...(next.origin !== undefined ? { origin: next.origin } : {}),
    ...(next.baseHashes !== undefined ? { baseHashes: next.baseHashes } : {}),
  };

  for (const [field, value] of Object.entries(next.fields)) {
    const prevRef = previous?.meta.fields[field];
    const prevHasValue = previous !== undefined && previous !== null
      && Object.prototype.hasOwnProperty.call(previous.fields, field);
    const prevValue = previous?.fields[field];
    const hasBase = next.baseFields !== undefined
      && Object.prototype.hasOwnProperty.call(next.baseFields, field);
    const baseValue = hasBase ? next.baseFields![field] : undefined;

    let baseKey: string | undefined = prevRef?.baseKey;
    let baseChanged = false;
    if (prevRef?.baseKey) {
      const prevHasBase = previous?.baseFields !== undefined
        && Object.prototype.hasOwnProperty.call(previous.baseFields, field);
      const prevBaseValue = prevHasBase ? previous!.baseFields![field] : undefined;
      const sameBase = prevHasBase === hasBase
        && (prevBaseValue === baseValue || jsonValuesEqual(prevBaseValue, baseValue));
      if (!sameBase) {
        baseKey = undefined;
        baseChanged = true;
      }
    }
    if (hasBase) {
      if (!baseKey) {
        baseKey = `${prefix}${field}|base`;
        writes.push({ key: baseKey, value: { v: baseValue } satisfies QueueStoredValue });
        baseChanged = baseChanged || Boolean(prevRef?.baseKey);
      }
      referenced.add(baseKey);
      storedBaseFields[field] = baseValue;
      hasAnyBase = true;
    } else if (prevRef?.baseKey) {
      baseChanged = true;
      baseKey = undefined;
    }

    const plan = planFieldValue(value, {
      prevRef,
      prevValue,
      prevHasValue,
      prevDelta: previous?.deltas[field],
      prevFromCache: previous?.fromCache === true,
      baseValue,
      hasBase,
      baseChanged,
    });

    let fieldRef: QueueFieldRef;
    if (plan.kind === 'reuse' && plan.ref) {
      fieldRef = plan.ref;
      referenced.add(plan.ref.key);
      if (plan.ref.kind === 'delta') {
        if (plan.ref.origin === 'snapshot' && plan.ref.originKey) referenced.add(plan.ref.originKey);
        if (plan.delta) deltas[field] = plan.delta;
      }
    } else if (plan.kind === 'delta' && plan.delta) {
      const deltaKey = `${prefix}${field}|delta`;
      writes.push({ key: deltaKey, value: plan.delta });
      fieldRef = {
        kind: 'delta',
        key: deltaKey,
        origin: plan.origin ?? 'base',
        ...(plan.originKey ? { originKey: plan.originKey } : {}),
      };
      referenced.add(deltaKey);
      if (plan.originKey) referenced.add(plan.originKey);
      deltas[field] = plan.delta;
    } else {
      const snapshotKey = `${prefix}${field}|snap`;
      writes.push({ key: snapshotKey, value: { v: plan.kind === 'snapshot' ? plan.value : value } satisfies QueueStoredValue });
      fieldRef = { kind: 'snapshot', key: snapshotKey };
      referenced.add(snapshotKey);
    }
    meta.fields[field] = baseKey ? { baseKey, value: fieldRef } : { value: fieldRef };
  }

  // Records first, metadata last: the metadata record is the commit point.
  for (const write of writes) await storage.setItem(write.key, write.value);
  await storage.setItem(WORKSPACE_QUEUE_META_KEY, meta);

  // Garbage-collect superseded records. A steady-state rewrite only needs the
  // previous revision's pointers; after a cold load/migration also scan for
  // leftovers from an interrupted write.
  const obsolete = new Set<string>();
  if (previous) {
    for (const ref of Object.values(previous.meta.fields)) {
      if (ref.baseKey) obsolete.add(ref.baseKey);
      obsolete.add(ref.value.key);
      if (ref.value.kind === 'delta' && ref.value.originKey) obsolete.add(ref.value.originKey);
    }
  }
  for (const key of referenced) obsolete.delete(key);
  if (!previous || !previous.fromCache) {
    // Bound the work defensively: keys() only lists small key strings.
    try {
      const keys = await storage.keys();
      for (const key of keys) {
        if (key.startsWith(WORKSPACE_QUEUE_RECORD_PREFIX) && !referenced.has(key)) obsolete.add(key);
      }
    } catch {
      // Cleanup is best effort; readers only follow metadata pointers.
    }
  }
  await Promise.all([...obsolete].map((key) => storage.removeItem(key).catch(() => undefined)));

  return {
    meta,
    fields: { ...next.fields },
    ...(hasAnyBase ? { baseFields: storedBaseFields } : {}),
    deltas,
    fromCache: true,
  };
}

/** Removes the v2 metadata and every record belonging to the queue. */
export async function clearPendingStorage(storage: QueueStorageAdapter): Promise<void> {
  let keys: string[] = [];
  try {
    keys = await storage.keys();
  } catch {
    keys = [];
  }
  const targets = new Set<string>([WORKSPACE_QUEUE_META_KEY]);
  for (const key of keys) {
    if (key.startsWith(WORKSPACE_QUEUE_RECORD_PREFIX)) targets.add(key);
  }
  await Promise.all([...targets].map((key) => storage.removeItem(key).catch(() => undefined)));
}
