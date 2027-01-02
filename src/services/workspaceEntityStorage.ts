import type { WorkspaceStorageField } from './workspaceSyncQueueCore';
import { workspaceValuesEqual } from './workspaceSyncCore';

export const WORKSPACE_ENTITY_STORAGE_VERSION = 1;
export const WORKSPACE_WRITER_PROTOCOL_VERSION = 1;

const ARRAY_FIELDS = new Set<WorkspaceStorageField>([
  'tasks', 'groups', 'notes', 'milestones', 'lifeStages',
  'lifeMapAreas', 'lifeMapPlanGroups', 'lifeMapStages', 'lifeMapThemes', 'lifeMapGoals',
  'lifeMapSystems', 'lifeMapSystemCheckIns', 'lifeMapEvents', 'lifeMapFocuses', 'lifeMapNotes', 'lifeMapReviews',
  'reviewTasks', 'inboxItems', 'outlineNodes', 'nodes',
]);
const MAP_FIELDS = new Set<WorkspaceStorageField>(['schedules']);
const ENTITY_KEY_PREFIX = 'workspace-entity:';

interface WorkspaceEntityRecord {
  version: 1;
  field: WorkspaceStorageField;
  id: string;
  value?: unknown;
  order?: number;
  deletedAt?: string;
  writeId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function jsonValue(value: unknown): unknown {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? null : JSON.parse(serialized);
}

function isEntityField(field: string): field is WorkspaceStorageField {
  return ARRAY_FIELDS.has(field as WorkspaceStorageField) || MAP_FIELDS.has(field as WorkspaceStorageField);
}

function hashId(id: string): string {
  let hash = 14695981039346656037n;
  for (const byte of new TextEncoder().encode(id)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function workspaceEntityKey(field: WorkspaceStorageField, id: string): string {
  return `${ENTITY_KEY_PREFIX}${field}:${hashId(id)}`;
}

function collectionEntries(
  field: WorkspaceStorageField,
  value: unknown,
): Array<{ id: string; value: unknown; order?: number }> {
  if (ARRAY_FIELDS.has(field)) {
    if (!Array.isArray(value)) return [];
    return value.flatMap((item, order) => (
      isRecord(item) && typeof item.id === 'string' && item.id
        ? [{ id: item.id, value: item, order }]
        : []
    ));
  }
  if (MAP_FIELDS.has(field) && isRecord(value)) {
    return Object.entries(value).map(([id, item]) => ({ id, value: item }));
  }
  return [];
}

/**
 * Storage projection for `groups[].children`.
 *
 * Every child that also exists in `tasks` is the same task object stored a
 * second time inside its group (the group UI only relies on the compatibility
 * projection). Because both the top-level `groups` field and every
 * `workspace-entity:groups:*` record are capped by the 2 MB LiveObject budget,
 * those copies consumed roughly a quarter of the root on their own. They are
 * stored as `{ id }` references instead and rehydrated from `tasks` on read.
 *
 * Extraction never drops data: a child whose id is not present in `tasks`
 * keeps its full object.
 */
export function encodeWorkspaceGroupsForStorage(groups: unknown, tasks?: unknown): unknown {
  if (!Array.isArray(groups)) return groups;
  const taskIds = Array.isArray(tasks)
    ? new Set(tasks.flatMap((task) => (
      isRecord(task) && typeof task.id === 'string' && task.id ? [task.id] : []
    )))
    : null;
  let changed = false;
  const encoded = groups.map((group) => {
    if (!isRecord(group) || !Array.isArray(group.children)) return group;
    let childrenChanged = false;
    const children = group.children.map((child) => {
      if (!isRecord(child) || typeof child.id !== 'string' || !child.id) return child;
      if (taskIds && !taskIds.has(child.id)) return child;
      if (Object.keys(child).length === 1) return child;
      childrenChanged = true;
      return { id: child.id };
    });
    if (!childrenChanged) return group;
    changed = true;
    return { ...group, children };
  });
  return changed ? encoded : groups;
}

function isGroupChildReference(value: unknown): value is { id: string } {
  return isRecord(value)
    && typeof value.id === 'string'
    && value.id.length > 0
    && Object.keys(value).length === 1;
}

/**
 * Inverse of {@link encodeWorkspaceGroupsForStorage}: rebuilds the full task
 * copies inside `groups[].children` from the canonical `tasks` collection.
 * Full (legacy) child objects are left untouched so a room written before the
 * reference format still materializes correctly.
 */
export function decodeWorkspaceGroupsFromStorage(groups: unknown, tasks?: unknown): unknown {
  if (!Array.isArray(groups)) return groups;
  const taskById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(tasks)) {
    for (const task of tasks) {
      if (isRecord(task) && typeof task.id === 'string' && task.id) taskById.set(task.id, task);
    }
  }
  if (taskById.size === 0) return groups;
  let changed = false;
  const decoded = groups.map((group) => {
    if (!isRecord(group) || !Array.isArray(group.children)) return group;
    let childrenChanged = false;
    const children = group.children.map((child) => {
      if (!isGroupChildReference(child)) return child;
      const task = taskById.get(child.id);
      if (!task) return child;
      childrenChanged = true;
      // Mirror reconcileTimelineTaskCopies' projection so the rehydrated child
      // is exactly what the store keeps in groups[].children.
      return task.groupId === group.id ? task : { ...task, groupId: group.id };
    });
    if (!childrenChanged) return group;
    changed = true;
    return { ...group, children };
  });
  return changed ? decoded : groups;
}

/**
 * Encodes the `groups` field of a logical workspace-field object for storage
 * in the root LiveObject / entity sidecar. Returns `fields` unchanged when it
 * has no `groups` field (or no child could be slimmed).
 */
export function encodeWorkspaceStorageFields(
  fields: Record<string, unknown>,
  fallbackTasks?: unknown,
): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(fields, 'groups')) return fields;
  const tasks = Object.prototype.hasOwnProperty.call(fields, 'tasks') ? fields.tasks : fallbackTasks;
  const groups = encodeWorkspaceGroupsForStorage(fields.groups, tasks);
  if (groups === fields.groups) return fields;
  return { ...fields, groups };
}

/**
 * Logical view of one raw field, used when a raw root snapshot has to be
 * compared with a materialized (logical) workspace value.
 */
export function workspaceRawFieldForComparison(
  rawRoot: Record<string, unknown>,
  field: string,
  logicalTasks?: unknown,
): unknown {
  if (field !== 'groups') return rawRoot[field];
  const tasks = logicalTasks !== undefined ? logicalTasks : rawRoot.tasks;
  return decodeWorkspaceGroupsFromStorage(rawRoot.groups, tasks);
}

function parseEntityRecord(value: unknown): WorkspaceEntityRecord | null {
  if (!isRecord(value)
    || value.version !== 1
    || typeof value.field !== 'string'
    || !isEntityField(value.field)
    || typeof value.id !== 'string'
    || !value.id
    || typeof value.writeId !== 'string') return null;
  if (value.deletedAt !== undefined && typeof value.deletedAt !== 'string') return null;
  return value as unknown as WorkspaceEntityRecord;
}

function entityRecords(root: Record<string, unknown>): Map<WorkspaceStorageField, Map<string, WorkspaceEntityRecord>> {
  const records = new Map<WorkspaceStorageField, Map<string, WorkspaceEntityRecord>>();
  for (const [key, value] of Object.entries(root)) {
    if (!key.startsWith(ENTITY_KEY_PREFIX)) continue;
    const record = parseEntityRecord(value);
    if (!record || workspaceEntityKey(record.field, record.id) !== key) continue;
    const fieldRecords = records.get(record.field) ?? new Map<string, WorkspaceEntityRecord>();
    fieldRecords.set(record.id, record);
    records.set(record.field, fieldRecords);
  }
  return records;
}

export function materializeWorkspaceEntityRoot(root: Record<string, unknown>): Record<string, unknown> {
  const metadata = isRecord(root.metadata) ? root.metadata : {};
  if (metadata.entityStorageVersion !== WORKSPACE_ENTITY_STORAGE_VERSION) {
    // Even without the entity layer, decode child references defensively so a
    // partially migrated room never surfaces `{ id }` stubs to the store.
    const groups = decodeWorkspaceGroupsFromStorage(root.groups, root.tasks);
    return groups === root.groups ? root : { ...root, groups };
  }
  const result = { ...root };
  for (const [field, records] of entityRecords(root)) {
    const live = [...records.values()].filter((record) => !record.deletedAt && record.value !== undefined);
    if (ARRAY_FIELDS.has(field)) {
      result[field] = live
        .sort((left, right) => (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER)
          // Code-unit order (not localeCompare): the projection order must be
          // identical on every device, matching canonicalize's key ordering.
          || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        .map((record) => record.value);
    } else {
      result[field] = Object.fromEntries(live.map((record) => [record.id, record.value]));
    }
  }
  // `groups` children are stored as `{ id }` references; rebuild them from the
  // (already projected) `tasks` collection after every field is materialized.
  if (Object.prototype.hasOwnProperty.call(result, 'groups')) {
    result.groups = decodeWorkspaceGroupsFromStorage(result.groups, result.tasks);
  }
  return result;
}

export function extractWorkspaceEntitySidecar(root: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(root).filter(([key]) => key.startsWith(ENTITY_KEY_PREFIX)));
}

/** Both schema-8 projections must contain the submitted value before dequeue. */
export function workspaceFieldsMatchEntityProjection(
  rawRoot: Record<string, unknown>,
  fields: Partial<Record<WorkspaceStorageField, unknown>>,
): boolean {
  const materialized = materializeWorkspaceEntityRoot(rawRoot);
  const logicalTasks = Object.prototype.hasOwnProperty.call(fields, 'tasks')
    ? fields.tasks
    : materialized.tasks;
  return Object.entries(fields).every(([field, value]) => (
    workspaceValuesEqual(workspaceRawFieldForComparison(rawRoot, field, logicalTasks), value)
    && workspaceValuesEqual(materialized[field], value)
  ));
}

export function buildWorkspaceEntityWrites(
  before: Record<string, unknown>,
  fields: Record<string, unknown>,
  writeId: string,
  writtenAt = new Date().toISOString(),
): Record<string, WorkspaceEntityRecord> {
  const writes: Record<string, WorkspaceEntityRecord> = {};
  // Pure field name -> storage form mapping; diffs still compare logical values
  // so a slimmer storage projection never looks like a changed entity.
  const storedFields = encodeWorkspaceStorageFields(fields, before.tasks);
  for (const [fieldName, nextValue] of Object.entries(fields)) {
    if (!isEntityField(fieldName)) continue;
    const storedFieldValue = storedFields[fieldName];
    const beforeEntries = new Map(collectionEntries(fieldName, before[fieldName]).map((entry) => [entry.id, entry]));
    const nextEntries = new Map(collectionEntries(fieldName, nextValue).map((entry) => [entry.id, entry]));
    const storedEntries = new Map(collectionEntries(fieldName, storedFieldValue).map((entry) => [entry.id, entry]));
    for (const entry of nextEntries.values()) {
      const previous = beforeEntries.get(entry.id);
      if (previous && previous.order === entry.order && workspaceValuesEqual(previous.value, entry.value)) continue;
      // The stored value may be encoded (groups children -> `{ id }` refs).
      const storedValue = storedEntries.get(entry.id)?.value ?? entry.value;
      writes[workspaceEntityKey(fieldName, entry.id)] = {
        version: 1,
        field: fieldName,
        id: entry.id,
        value: jsonValue(storedValue),
        ...(entry.order === undefined ? {} : { order: entry.order }),
        writeId,
      };
    }
    for (const entry of beforeEntries.values()) {
      if (nextEntries.has(entry.id)) continue;
      writes[workspaceEntityKey(fieldName, entry.id)] = {
        version: 1,
        field: fieldName,
        id: entry.id,
        deletedAt: writtenAt,
        writeId,
      };
    }
  }
  return writes;
}

export const WORKSPACE_ENTITY_TOMBSTONE_VERSION = 1;

/**
 * Deletion tombstones are only needed while an offline device may still hold
 * the deleted entity. A device that reconnects later converges through the
 * three-way merge (remote deletion vs. unchanged local base), so tombstones
 * older than this window can be removed from the room.
 */
export const WORKSPACE_ENTITY_TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Upper bound of tombstones garbage-collected in one flush batch. */
export const WORKSPACE_ENTITY_TOMBSTONE_GC_LIMIT = 500;

export function collectStaleWorkspaceEntityTombstones(
  root: Record<string, unknown>,
  olderThanIso: string,
  limit = WORKSPACE_ENTITY_TOMBSTONE_GC_LIMIT,
): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(root)) {
    if (keys.length >= limit) break;
    if (!key.startsWith(ENTITY_KEY_PREFIX)) continue;
    const record = parseEntityRecord(value);
    if (!record?.deletedAt) continue;
    if (record.deletedAt < olderThanIso) keys.push(key);
  }
  return keys;
}

/** Number of entity tombstones still present in the root (diagnostics only). */
export function countWorkspaceEntityTombstones(root: Record<string, unknown>): number {
  let count = 0;
  for (const [key, value] of Object.entries(root)) {
    if (!key.startsWith(ENTITY_KEY_PREFIX)) continue;
    if (parseEntityRecord(value)?.deletedAt) count += 1;
  }
  return count;
}

/**
 * Approximate serialized size of the root LiveObject (keys + JSON leaves).
 * Liveblocks caps one LiveObject at 2 MB including keys and values, and the
 * root storage object holds every workspace field plus every entity record,
 * so this is the actual capacity budget of the room.
 */
export function estimateWorkspaceRootBytes(root: Record<string, unknown>): number {
  const encoder = new TextEncoder();
  // Counts the exact UTF-8 byte size of the JSON encoding of the root
  // (`{}` + `"key":value` pairs + commas). Chinese content is 3 bytes per
  // character, so measuring string length would under-report the Liveblocks
  // 2 MB LiveObject budget by up to 3x.
  let bytes = 2;
  let entries = 0;
  for (const [key, value] of Object.entries(root)) {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      // Non-serializable values are not valid storage leaves anyway.
      continue;
    }
    if (serialized === undefined) continue;
    if (entries > 0) bytes += 1;
    bytes += encoder.encode(JSON.stringify(key)).length + 1 + encoder.encode(serialized).length;
    entries += 1;
  }
  return bytes;
}

export function buildWorkspaceEntityInitializationWrites(
  fields: Record<string, unknown>,
  writeId: string,
): Record<string, WorkspaceEntityRecord> {
  return buildWorkspaceEntityWrites({}, fields, writeId);
}

export function hasCompleteWorkspaceEntitySidecar(
  root: Record<string, unknown>,
  fields: Record<string, unknown>,
): boolean {
  return Object.keys(buildWorkspaceEntityInitializationWrites(fields, 'coverage-check'))
    .every((key) => Object.prototype.hasOwnProperty.call(root, key));
}
