import type { WorkspaceBackup } from './workspaceBackup.ts';
import { createEmptyLifeMapData } from '../lifeMap/data.ts';
import { hashWorkspaceValueDirect, jsonValuesEqual } from './workspaceHashCore.ts';

export interface WorkspaceStoreReadiness {
  syncEnabled?: boolean;
  isHydrated?: boolean;
  liveblocks?: {
    room?: { getStatus: () => string } | null;
    status?: string;
    isStorageLoading?: boolean;
  };
}

export interface WorkspaceFieldChangeSet {
  fields: Record<string, unknown>;
  baseFields: Record<string, unknown>;
}

export interface WorkspaceContentCounts {
  tasks: number;
  groups: number;
  lifeStages: number;
  lifeMapItems: number;
  reviewTasks: number;
  dailyDays: number;
  graphNodes: number;
}

export interface WorkspaceQueueDrainState {
  pendingFieldCount: number;
  conflictDetected: boolean;
}

export interface WorkspaceQueueCommitActions {
  apply: () => void | Promise<void>;
  confirm: () => Promise<void>;
  clear: () => Promise<void>;
}

export type UnifiedActivationDecision = 'new' | 'matching' | 'cloud' | 'conflict';
export type LegacyDiscoveryDecision = 'unified' | 'new' | 'legacy-matching' | 'legacy-cloud' | 'conflict';

export function assertWorkspaceSchemaSupported(
  root: Record<string, unknown>,
  supportedVersion: number,
): void {
  const metadata = root.metadata && typeof root.metadata === 'object'
    ? root.metadata as Record<string, unknown>
    : {};
  const schemaVersion = Math.max(
    typeof metadata.schemaVersion === 'number' ? metadata.schemaVersion : 0,
    typeof metadata.minimumWriterSchemaVersion === 'number' ? metadata.minimumWriterSchemaVersion : 0,
  );
  if (schemaVersion > supportedVersion) {
    throw new Error(`云端工作区由更新版本的应用创建（数据版本 ${schemaVersion}），当前版本仅支持到 ${supportedVersion}。请先更新应用，已阻止连接以避免覆盖数据。`);
  }
}

export function workspaceHasUserContent(summary: WorkspaceContentCounts): boolean {
  return summary.tasks > 0
    || summary.groups > 0
    || summary.lifeStages > 0
    || summary.lifeMapItems > 0
    || summary.reviewTasks > 0
    || summary.dailyDays > 0
    || summary.graphNodes > 0;
}

export function decideUnifiedWorkspaceActivation(
  hasRemoteStorage: boolean,
  localHash: string,
  remoteHash: string,
  localSummary: WorkspaceContentCounts,
  remoteSummary: WorkspaceContentCounts,
): UnifiedActivationDecision {
  if (!hasRemoteStorage) return 'new';
  if (localHash === remoteHash) return 'matching';
  if (!workspaceHasUserContent(localSummary)) return 'cloud';
  if (!workspaceHasUserContent(remoteSummary)) return 'new';
  return 'conflict';
}

export function decideLegacyWorkspaceDiscovery(
  hasUnifiedStorage: boolean,
  legacyHasUserContent: boolean,
  localHash: string,
  legacyHash: string,
  localSummary: WorkspaceContentCounts,
): LegacyDiscoveryDecision {
  if (hasUnifiedStorage) return 'unified';
  if (!legacyHasUserContent) return 'new';
  if (localHash === legacyHash) return 'legacy-matching';
  if (!workspaceHasUserContent(localSummary)) return 'legacy-cloud';
  return 'conflict';
}

export function isWorkspaceStoreStorageReady(state: WorkspaceStoreReadiness): boolean {
  return state.syncEnabled === true
    && state.liveblocks?.room?.getStatus() === 'connected'
    && state.liveblocks?.status === 'connected'
    && !state.liveblocks?.isStorageLoading;
}

/**
 * A fresh browser starts with the product's sample timeline. It must not be
 * treated as user content when that browser joins an existing workspace on a
 * second device.
 */
export function isBundledDemoWorkspace(backup: WorkspaceBackup): boolean {
  const hasOnlyDemoIds = (items: unknown[]): boolean => items.every((item) => {
    if (!item || typeof item !== 'object') return false;
    const record = item as { id?: unknown; children?: unknown; blocks?: unknown };
    if (typeof record.id !== 'string' || !record.id.startsWith('demo-')) return false;
    // A task added to a sample group or a task block added to a sample task is
    // genuine user content even though the containing sample still has a
    // demo-prefixed id. Never replace that state during first connection.
    if (Array.isArray(record.blocks) && record.blocks.length > 0) return false;
    return !Array.isArray(record.children) || hasOnlyDemoIds(record.children);
  });
  const isEmpty = (items: unknown[]) => items.length === 0;
  const hasOnlyDefaultLifeMap = Object.values(backup.lifeMap).every((value) => Array.isArray(value) && value.length === 0)
    || workspaceValuesEqual(backup.lifeMap, createEmptyLifeMapData());
  return hasOnlyDemoIds(backup.timeline.tasks)
    && hasOnlyDemoIds(backup.timeline.groups)
    && hasOnlyDemoIds(backup.timeline.notes)
    && hasOnlyDemoIds(backup.timeline.milestones)
    && isEmpty(backup.timeline.lifeStages)
    && isEmpty(backup.ebb.reviewTasks)
    && isEmpty(backup.ebb.inboxItems)
    && isEmpty(backup.ebb.outlineNodes)
    && isEmpty(Object.keys(backup.daily.schedules))
    && isEmpty(backup.graph.nodes)
    && hasOnlyDefaultLifeMap;
}

export function assertWorkspaceQueueDrained(state: WorkspaceQueueDrainState): void {
  if (state.conflictDetected) {
    throw new Error('修复或自动归档门禁未通过，本机修改和可恢复历史已保留。请保持页面开启后重试。');
  }
  if (state.pendingFieldCount > 0) {
    throw new Error(`云端已连接，但仍有 ${state.pendingFieldCount} 个数据字段等待补传。请保持页面开启并重试。`);
  }
}

export async function commitWorkspaceQueueRevisionSafely(actions: WorkspaceQueueCommitActions): Promise<void> {
  await actions.apply();
  await actions.confirm();
  await actions.clear();
}

export function shouldBackfillLegacyLifeMapSync(
  hasExistingWorkspaceSync: boolean,
  lifeMapSyncEnabled: boolean,
): boolean {
  return hasExistingWorkspaceSync && !lifeMapSyncEnabled;
}

export function collectWorkspaceFieldChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fieldNames: readonly string[],
): WorkspaceFieldChangeSet {
  const fields: Record<string, unknown> = {};
  const baseFields: Record<string, unknown> = {};
  for (const fieldName of fieldNames) {
    if (before[fieldName] === after[fieldName]) continue;
    fields[fieldName] = after[fieldName];
    baseFields[fieldName] = before[fieldName];
  }
  return { fields, baseFields };
}

function sanitizeRoomPart(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

export function buildUnifiedRoomId(roomCode: string, identity = 'owner'): string {
  const safeIdentity = sanitizeRoomPart(identity) || 'owner';
  const safeCode = sanitizeRoomPart(roomCode);
  if (!safeCode) throw new Error('工作区房间号不能为空。');
  return `workspace-${safeIdentity}-${safeCode}`;
}

export function buildWorkspaceBindingRoomId(identity: string): string {
  return buildUnifiedRoomId('__account_binding_v1__', identity);
}

export function buildUnifiedRoomCandidates(
  roomCode: string,
  primaryIdentity: string,
  historicalIdentity?: string,
): string[] {
  return [...new Set([
    buildUnifiedRoomId(roomCode, primaryIdentity),
    ...(historicalIdentity ? [buildUnifiedRoomId(roomCode, historicalIdentity)] : []),
  ])];
}

export function workspaceValuesEqual(left: unknown, right: unknown): boolean {
  // Reference-identical and structurally equal values return immediately;
  // canonicalized copies are never allocated on this hot path.
  return jsonValuesEqual(left, right);
}

/** A later successful full-workspace verification turns an unresolved conflict
 * into a recovery copy. It may still contain useful old local edits, but it no
 * longer describes the current local/cloud synchronization state. */
export function buildWorkspaceInitializationFields(
  current: Record<string, unknown>,
  desired: Record<string, unknown>,
  overwriteExisting: boolean,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(desired).filter(([field]) => (
    overwriteExisting || !Object.prototype.hasOwnProperty.call(current, field)
  )));
}

export function hasWorkspaceFieldSnapshotChanged(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fieldNames: readonly string[],
): boolean {
  return fieldNames.some((fieldName) => !workspaceValuesEqual(before[fieldName], after[fieldName]));
}

export function findWorkspaceFieldMismatches(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  fieldNames: readonly string[],
): string[] {
  return fieldNames.filter((fieldName) => !workspaceValuesEqual(local[fieldName], remote[fieldName]));
}

/**
 * Selects fields which can be written back after a local normalizer has
 * repaired data received from the cloud. A field is eligible only when it is
 * still absent, or when its cloud value is exactly the value that was read
 * before the normalizer ran. This makes the write-back conditional: a newer
 * edit from another device always wins and is handled on the next pass.
 */
export function findWorkspaceFieldsSafeToBackfill(
  initialRemote: Record<string, unknown>,
  currentRemote: Record<string, unknown>,
  canonicalLocal: Record<string, unknown>,
  fieldNames: readonly string[],
): string[] {
  return fieldNames.filter((fieldName) => {
    if (!Object.prototype.hasOwnProperty.call(currentRemote, fieldName)) return true;
    return workspaceValuesEqual(currentRemote[fieldName], initialRemote[fieldName])
      && !workspaceValuesEqual(canonicalLocal[fieldName], currentRemote[fieldName]);
  });
}

export function isWorkspaceRevisionSuperseded(
  emergencyToken: string,
  durableToken: string,
  sourceToken?: string,
): boolean {
  return emergencyToken === durableToken
    || (sourceToken !== undefined && emergencyToken === sourceToken);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Structured description of a merge conflict path such as
 * `tasks[task-1].blocks[block-1].header.date`, `tasks[one].title` or
 * `schedules.2026-09-01.items[0].text`. It powers entity/property-level
 * conflict reporting and recovery without exposing raw path syntax to users.
 */
export interface WorkspaceConflictPath {
  /** Top-level storage field, e.g. `tasks`. */
  field: string;
  /** Optional entity identifier taken from the first `[id]` segment. */
  entityId?: string;
  /** Property chain after the entity, e.g. `blocks[block-1].header.date`. */
  property: string;
  /** Whether the conflict is about array ordering rather than content. */
  isOrder?: boolean;
  /** True when the whole entity (not just a property) conflicts. */
  isEntity?: boolean;
}

export function parseWorkspaceConflictPath(path: string): WorkspaceConflictPath {
  const field = path.split(/[.[]/, 1)[0]!;
  // An entity id is only a bracket that directly follows the field name
  // (`tasks[one]`). Brackets further down a record-keyed path such as
  // `schedules.2026-09-01.items[item-1].text` belong to the property chain.
  const entityMatch = path.match(/^([^.[\]]+)\[([^\]]+)]/);
  const entityId = entityMatch?.[2];
  let property = entityMatch ? path.slice(entityMatch[0].length) : path.slice(field.length);
  property = property.replace(/^\./, '');
  const isOrder = property === '$order' || property.endsWith('.$order');
  return {
    field,
    ...(entityId ? { entityId } : {}),
    property,
    isOrder,
    isEntity: Boolean(entityId) && (property === '' || property === '$order'),
  };
}

/**
 * Human-readable property chain: `blocks[b-1].header.date` becomes
 * `blocks · header · date` so raw path syntax never reaches the UI.
 */
export function formatWorkspacePropertyPath(property: string): string {
  return property
    .replace(/\[[^\]]*]/g, '')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join(' · ');
}

export function describeWorkspaceConflictPath(path: string): string {
  const parsed = parseWorkspaceConflictPath(path);
  const entityLabel = parsed.entityId ? `实体 ${parsed.entityId}` : '';
  if (parsed.isOrder) {
    return entityLabel ? `${entityLabel} 的顺序` : '列表顺序';
  }
  const property = formatWorkspacePropertyPath(parsed.property);
  if (!parsed.entityId) return property || parsed.field;
  return property ? `${entityLabel} 的 ${property}` : entityLabel;
}

/**
 * Collapses leaf-level conflict paths into the entity keys that should block
 * a flush. A conflict on `tasks[one].title` blocks only entity `one` of
 * `tasks`, so unrelated tasks in the same field keep syncing.
 */
export function collectBlockedEntitiesFromConflictPaths(
  paths: readonly string[],
): Record<string, Set<string>> {
  const blocked: Record<string, Set<string>> = {};
  for (const path of paths) {
    const parsed = parseWorkspaceConflictPath(path);
    if (!parsed.entityId) continue;
    (blocked[parsed.field] ??= new Set()).add(parsed.entityId);
  }
  return blocked;
}

/** Reads a nested value by a dotted/indexed path relative to a container. */
export function readWorkspacePathValue(container: unknown, path: string): unknown {
  let cursor: unknown = container;
  for (const segment of path.split('.').filter(Boolean)) {
    const match = segment.match(/^([^[]+)(?:\[([^\]]+)\])?$/);
    if (!match) return undefined;
    const key = match[1]!;
    const subscript = match[2];
    if (!isPlainRecord(cursor) && !Array.isArray(cursor)) return undefined;
    const value = (cursor as Record<string, unknown>)[key];
    if (subscript !== undefined) {
      if (!Array.isArray(value)) return undefined;
      const item = value.find((entry) => isPlainRecord(entry) && (entry.id === subscript || String(entry.id) === subscript));
      if (item === undefined) return undefined;
      cursor = item;
    } else {
      cursor = value;
    }
  }
  return cursor;
}

/** Deep-sets a dotted/indexed path (e.g. `blocks[block-1].header.date`) on `target`. */
export function writeWorkspacePathValue(target: unknown, path: string, value: unknown): void {
  if (!path) return;
  const segments = path.split('.').filter(Boolean);
  if (segments.length === 0) return;
  let cursor: unknown = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const match = segment.match(/^([^[]+)(?:\[([^\]]+)\])?$/);
    if (!match) return;
    const key = match[1]!;
    const subscript = match[2];
    if (!isPlainRecord(cursor) && !Array.isArray(cursor)) return;
    const container = cursor as Record<string, unknown>;
    if (subscript !== undefined) {
      const list = container[key];
      if (!Array.isArray(list)) return;
      const itemIndex = list.findIndex((item) => isPlainRecord(item) && (item.id === subscript || String(item.id) === subscript));
      if (itemIndex < 0) return;
      cursor = list[itemIndex];
    } else {
      cursor = container[key];
    }
  }
  const last = segments[segments.length - 1]!;
  const match = last.match(/^([^[]+)(?:\[([^\]]+)\])?$/);
  if (!match) return;
  const key = match[1]!;
  const subscript = match[2];
  if (!isPlainRecord(cursor)) return;
  if (subscript !== undefined) {
    const list = (cursor as Record<string, unknown>)[key];
    if (Array.isArray(list)) {
      const itemIndex = list.findIndex((item) => isPlainRecord(item) && (item.id === subscript || String(item.id) === subscript));
      if (itemIndex >= 0) list[itemIndex] = value;
    }
    return;
  }
  (cursor as Record<string, unknown>)[key] = value;
}

/**
 * Immutable variant of {@link writeWorkspacePathValue}: returns a new container
 * and copies only the objects/arrays along the path, so the store entities a
 * recovery merge reads from are never modified in place. Returns `container`
 * unchanged when the path cannot be resolved.
 */
export function withWorkspacePathValue(container: unknown, path: string, value: unknown): unknown {
  const segments = path.split('.').filter(Boolean);
  const [first, ...rest] = segments;
  if (!first || !isPlainRecord(container)) return container;
  const match = first.match(/^([^[]+)(?:\[([^\]]+)\])?$/);
  if (!match) return container;
  const key = match[1]!;
  const subscript = match[2];
  const child = container[key];
  if (subscript === undefined) {
    const nextChild = rest.length > 0 ? withWorkspacePathValue(child, rest.join('.'), value) : value;
    return { ...container, [key]: nextChild };
  }
  if (!Array.isArray(child)) return container;
  const itemIndex = child.findIndex((item) => isPlainRecord(item) && String(item.id) === subscript);
  if (itemIndex < 0) return container;
  // The remaining path applies to the selected item, not to the list.
  const nextItem = rest.length > 0 ? withWorkspacePathValue(child[itemIndex], rest.join('.'), value) : value;
  const nextList = [...child];
  nextList[itemIndex] = nextItem;
  return { ...container, [key]: nextList };
}

/**
 * Withholds only the truly conflicting leaves so the rest of a merged field
 * can still be committed. For entity arrays the conflicting entity keeps the
 * merged value for every non-conflicting property and the cloud value for the
 * conflicting property path (e.g. `tasks[one].title`). Entity-level conflicts
 * (no property) revert the whole entity to the cloud version.
 */
export function filterConflictingLeaves(
  field: string,
  mergedValue: unknown,
  remoteValue: unknown,
  conflictPaths: readonly string[],
): unknown {
  const pathsForField = conflictPaths.filter((path) => parseWorkspaceConflictPath(path).field === field);
  if (pathsForField.length === 0) return mergedValue;
  const blockedEntities = collectBlockedEntitiesFromConflictPaths(pathsForField)[field] ?? new Set<string>();
  if (blockedEntities.size === 0) return mergedValue;
  if (Array.isArray(mergedValue) && mergedValue.every((item) => isPlainRecord(item) && entityId(item))) {
    const remoteById = new Map<string, Record<string, unknown>>();
    if (Array.isArray(remoteValue)) {
      for (const item of remoteValue) {
        if (isPlainRecord(item) && entityId(item)) remoteById.set(entityId(item)!, item);
      }
    }
    return mergedValue.map((item) => {
      const record = item as Record<string, unknown>;
      const id = entityId(record)!;
      if (!blockedEntities.has(id)) return record;
      const remoteEntity = remoteById.get(id);
      if (!remoteEntity) return record;
      const parsedPaths = pathsForField
        .map(parseWorkspaceConflictPath)
        .filter((parsed) => parsed.entityId === id);
      // An entity-level conflict (no property) yields the whole entity.
      if (parsedPaths.some((parsed) => !parsed.property)) return remoteEntity;
      const propertyPaths = parsedPaths.filter((parsed) => parsed.property && !parsed.isOrder);
      // Only a nested list-order conflict (`tasks[t].blocks.$order`): the
      // three-way merge already applied the remote order while keeping the
      // entity's clean local edits, so keep the merged entity instead of
      // discarding those edits by replacing it with the cloud copy.
      if (propertyPaths.length === 0) return record;
      let result: Record<string, unknown> = { ...record };
      for (const parsed of propertyPaths) {
        const remoteLeaf = readWorkspacePathValue(remoteEntity, parsed.property);
        if (remoteLeaf !== undefined) result = withWorkspacePathValue(result, parsed.property, remoteLeaf) as Record<string, unknown>;
      }
      return result;
    });
  }
  // Record-keyed fields (e.g. `schedules` by date) carry no entity id. The
  // three-way merge already yields only the conflicting leaf to the cloud and
  // keeps every other local edit, so the merged value is used as-is; replacing
  // a whole date with the cloud copy would discard those unrelated edits.
  return mergedValue;
}

function entityId(value: Record<string, unknown>): string | null {
  if (typeof value.id === 'string' && value.id.length > 0) return value.id;
  return null;
}

function isEntityArray(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every((item) =>
    isPlainRecord(item) && entityId(item) !== null,
  );
}

export interface WorkspaceMergeAlternate {
  path: string;
  baseValue: unknown;
  localValue: unknown;
  remoteValue: unknown;
  baseHash: string;
  localHash: string;
  remoteHash: string;
  resolution: 'remote-current';
  graphRecovery?: { side: 'local' | 'remote'; nodes: Record<string, unknown>[] };
}

interface RawWorkspaceMergeAlternate {
  path: string;
  baseValue: unknown;
  localValue: unknown;
  remoteValue: unknown;
  graphRecovery?: WorkspaceMergeAlternate['graphRecovery'];
}

interface ThreeWayMergeResult {
  value: unknown;
  conflicts: string[];
  appliedPaths: string[];
  alternates: RawWorkspaceMergeAlternate[];
}

function mergeWorkspaceValue(
  base: unknown,
  local: unknown,
  remote: unknown,
  path: string,
): ThreeWayMergeResult {
  if (workspaceValuesEqual(local, base)) return { value: remote, conflicts: [], appliedPaths: [path], alternates: [] };
  if (workspaceValuesEqual(remote, base) || workspaceValuesEqual(remote, local)) {
    return { value: local, conflicts: [], appliedPaths: [path], alternates: [] };
  }

  if (isEntityArray(base) && isEntityArray(local) && isEntityArray(remote)) {
    const baseById = new Map(base.map((item) => [entityId(item)!, item]));
    const localById = new Map(local.map((item) => [entityId(item)!, item]));
    const remoteById = new Map(remote.map((item) => [entityId(item)!, item]));
    // Compare the common baseline entities so insertions/deletions do not
    // masquerade as moves. Preserve a one-sided move alongside content edits.
    const commonIds = new Set([...baseById.keys()].filter((id) => localById.has(id) && remoteById.has(id)));
    const order = (items: Record<string, unknown>[]) => items.map((item) => entityId(item)!).filter((id) => commonIds.has(id));
    const baseOrder = order(base);
    const localMoved = !workspaceValuesEqual(order(local), baseOrder);
    const remoteMoved = !workspaceValuesEqual(order(remote), baseOrder);
    const orderConflict = localMoved && remoteMoved && !workspaceValuesEqual(order(local), order(remote));
    // Preserve one-sided moves. For concurrent insertions into an otherwise
    // unchanged order, choose the same primary sequence on both devices.
    const localSequence = JSON.stringify(local.map(entityId));
    const remoteSequence = JSON.stringify(remote.map(entityId));
    const primary = localMoved && !remoteMoved
      || !localMoved && !remoteMoved && localSequence < remoteSequence ? local : remote;
    const secondary = (primary === local ? remote : local).map((item) => entityId(item)!);
    const baseIds = [...new Set(primary.map((item) => entityId(item)!))];
    const knownIds = new Set(baseIds);
    // O(n) single-pass placement: group missing ids by their next surviving
    // neighbour, then sweep once. Insertions are anchored to the nearest id
    // that still exists in `primary`, so an inserted entity whose successor was
    // deleted concurrently keeps its position instead of falling to the end
    // (and both merge directions agree on the same order).
    const pendingByAnchor = new Map<string | undefined, string[]>();
    const primarySet = new Set(baseIds);
    let nearestPrimaryAfter: string | undefined;
    for (let index = secondary.length - 1; index >= 0; index--) {
      const id = secondary[index]!;
      if (!knownIds.has(id)) {
        const anchor = nearestPrimaryAfter;
        const list = pendingByAnchor.get(anchor);
        if (list) list.push(id);
        else pendingByAnchor.set(anchor, [id]);
        knownIds.add(id);
      }
      if (primarySet.has(id)) nearestPrimaryAfter = id;
    }
    const orderedIds: string[] = [];
    for (const id of baseIds) {
      const waiting = pendingByAnchor.get(id);
      if (waiting) orderedIds.push(...waiting.reverse());
      orderedIds.push(id);
    }
    const tail = pendingByAnchor.get(undefined);
    if (tail) orderedIds.push(...tail.reverse());
    for (const id of baseById.keys()) if (!knownIds.has(id)) orderedIds.push(id);
    const merged: unknown[] = [];
    const conflicts: string[] = orderConflict ? [`${path}.$order`] : [];
    const appliedPaths: string[] = [];
    const alternates: RawWorkspaceMergeAlternate[] = orderConflict
      ? [{ path: `${path}.$order`, baseValue: base, localValue: local, remoteValue: remote }]
      : [];
    for (const id of orderedIds) {
      const result = mergeWorkspaceValue(
        baseById.get(id),
        localById.get(id),
        remoteById.get(id),
        `${path}[${id}]`,
      );
      conflicts.push(...result.conflicts);
      appliedPaths.push(...result.appliedPaths);
      alternates.push(...result.alternates);
      if (result.value !== undefined) merged.push(result.value);
    }
    return { value: merged, conflicts, appliedPaths, alternates };
  }

  if (isPlainRecord(base) && isPlainRecord(local) && isPlainRecord(remote)) {
    const merged: Record<string, unknown> = {};
    const conflicts: string[] = [];
    const appliedPaths: string[] = [];
    const alternates: RawWorkspaceMergeAlternate[] = [];
    const keys = new Set([...Object.keys(base), ...Object.keys(remote), ...Object.keys(local)]);
    for (const key of keys) {
      const result = mergeWorkspaceValue(base[key], local[key], remote[key], `${path}.${key}`);
      conflicts.push(...result.conflicts);
      appliedPaths.push(...result.appliedPaths);
      alternates.push(...result.alternates);
      if (result.value !== undefined) merged[key] = result.value;
    }
    return { value: merged, conflicts, appliedPaths, alternates };
  }

  return {
    value: remote,
    conflicts: [path],
    appliedPaths: [],
    alternates: [{ path, baseValue: base, localValue: local, remoteValue: remote }],
  };
}

function keepGraphSubtreeDeletions(
  base: unknown,
  local: unknown,
  remote: unknown,
  result: ThreeWayMergeResult,
): ThreeWayMergeResult {
  if (!isEntityArray(base) || !isEntityArray(local) || !isEntityArray(remote) || !isEntityArray(result.value)) return result;
  const localIds = new Set(local.map((node) => entityId(node)!));
  const baseById = new Map(base.map((node) => [entityId(node)!, node]));
  const remoteById = new Map(remote.map((node) => [entityId(node)!, node]));
  const deleted = new Set(base.map((node) => entityId(node)!).filter((id) => !localIds.has(id)));

  // A concurrent cloud edit must not turn a locally deleted descendant into a
  // new root. Keep changed remote values in the existing conflict recovery log.
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of remote) {
      const id = entityId(node)!;
      if (!localIds.has(id) && !deleted.has(id) && typeof node.parentId === 'string' && deleted.has(node.parentId)) {
        deleted.add(id);
        changed = true;
      }
    }
  }
  const alternates = [...result.alternates];
  const conflicts = [...result.conflicts];
  const recoveryBranch = (
    start: string,
    source: Map<string, Record<string, unknown>>,
    unavailable: ReadonlySet<string>,
  ): Record<string, unknown>[] => {
    const roots = new Set([start]);
    let parent = source.get(start)?.parentId;
    while (typeof parent === 'string' && unavailable.has(parent) && !roots.has(parent)) {
      roots.add(parent);
      parent = source.get(parent)?.parentId;
    }
    const children = new Map<string, string[]>();
    for (const [id, node] of source) {
      if (typeof node.parentId !== 'string' || !unavailable.has(id)) continue;
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(id);
      children.set(node.parentId, siblings);
    }
    const branch = [...roots];
    for (const id of branch) {
      for (const child of children.get(id) ?? []) {
        if (roots.has(child)) continue;
        roots.add(child);
        branch.push(child);
      }
    }
    return branch.flatMap((id) => {
      const node = source.get(id);
      return node ? [node] : [];
    });
  };
  for (const id of deleted) {
    const remoteNode = remoteById.get(id);
    if (!remoteNode || workspaceValuesEqual(remoteNode, baseById.get(id))) continue;
    const path = `nodes[${id}]`;
    const graphRecovery = { side: 'remote' as const, nodes: recoveryBranch(id, remoteById, deleted) };
    const previous = alternates.find((alternate) => alternate.path === path);
    if (previous) previous.graphRecovery = graphRecovery;
    else {
      alternates.push({ path, baseValue: baseById.get(id), localValue: undefined, remoteValue: remoteNode, graphRecovery });
      conflicts.push(path);
    }
  }
  const localById = new Map(local.map((node) => [entityId(node)!, node]));
  const remotelyDeleted = new Set([...baseById.keys()].filter((id) => !remoteById.has(id)));
  for (const node of local) {
    const id = entityId(node)!;
    let parent = node.parentId;
    const visited = new Set([id]);
    while (typeof parent === 'string' && !visited.has(parent)) {
      if (remotelyDeleted.has(parent)) {
        remotelyDeleted.add(id);
        break;
      }
      visited.add(parent);
      parent = localById.get(parent)?.parentId;
    }
  }
  for (const id of remotelyDeleted) {
    const localNode = localById.get(id);
    if (!localNode || workspaceValuesEqual(localNode, baseById.get(id))) continue;
    const path = `nodes[${id}]`;
    const graphRecovery = { side: 'local' as const, nodes: recoveryBranch(id, localById, remotelyDeleted) };
    const previous = alternates.find((alternate) => alternate.path === path);
    if (previous) previous.graphRecovery = graphRecovery;
    else {
      alternates.push({ path, baseValue: baseById.get(id), localValue: localNode, remoteValue: undefined, graphRecovery });
      conflicts.push(path);
    }
  }
  return {
    ...result,
    value: result.value.filter((node) => !deleted.has(entityId(node)!) && !remotelyDeleted.has(entityId(node)!)),
    conflicts,
    alternates,
  };
}

export function mergeWorkspaceFieldChanges(
  fields: Record<string, unknown>,
  baseFields: Record<string, unknown>,
  remote: Record<string, unknown>,
): { fields: Record<string, unknown>; conflicts: string[] } {
  const mergedFields: Record<string, unknown> = {};
  const conflicts: string[] = [];
  for (const [key, localValue] of Object.entries(fields)) {
    // Unified storage only ever appends or replaces mapped fields; it never
    // deletes them. An absent cloud field therefore means this is a newly
    // introduced field or an empty workspace, not a competing deletion. Treat
    // it as a safe backfill so an established local workspace can seed a new
    // room instead of being trapped in a false "same-field conflict".
    if (!Object.prototype.hasOwnProperty.call(remote, key)) {
      mergedFields[key] = localValue;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(baseFields, key)) {
      mergedFields[key] = localValue;
      continue;
    }
    const merged = mergeWorkspaceValue(baseFields[key], localValue, remote[key], key);
    const result = key === 'nodes'
      ? keepGraphSubtreeDeletions(baseFields[key], localValue, remote[key], merged)
      : merged;
    mergedFields[key] = result.value;
    conflicts.push(...result.conflicts);
  }
  return { fields: mergedFields, conflicts };
}

export async function mergeWorkspaceFieldChangesDetailed(
  fields: Record<string, unknown>,
  baseFields: Record<string, unknown>,
  remote: Record<string, unknown>,
): Promise<{ fields: Record<string, unknown>; appliedPaths: string[]; alternates: WorkspaceMergeAlternate[] }> {
  const mergedFields: Record<string, unknown> = {};
  const appliedPaths: string[] = [];
  const rawAlternates: RawWorkspaceMergeAlternate[] = [];
  for (const [key, localValue] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(remote, key)
      || !Object.prototype.hasOwnProperty.call(baseFields, key)) {
      mergedFields[key] = localValue;
      appliedPaths.push(key);
      continue;
    }
    const merged = mergeWorkspaceValue(baseFields[key], localValue, remote[key], key);
    const result = key === 'nodes'
      ? keepGraphSubtreeDeletions(baseFields[key], localValue, remote[key], merged)
      : merged;
    mergedFields[key] = result.value;
    appliedPaths.push(...result.appliedPaths);
    rawAlternates.push(...result.alternates);
  }
  return {
    fields: mergedFields,
    appliedPaths,
    alternates: await Promise.all(rawAlternates.map(async (alternate) => ({
      ...alternate,
      baseHash: await hashWorkspaceValue(alternate.baseValue),
      localHash: await hashWorkspaceValue(alternate.localValue),
      remoteHash: await hashWorkspaceValue(alternate.remoteValue),
      resolution: 'remote-current' as const,
    }))),
  };
}

export interface WorkspaceMigrationPendingFields {
  fields: Record<string, unknown>;
  baseFields?: Record<string, unknown>;
  forceFields?: string[];
}

/**
 * Builds the exact source root for a legacy-to-unified migration. Pending
 * local edits are merged over the latest legacy snapshot, while an explicit
 * user override applies only to the fields the user confirmed.
 */
export function mergePendingWorkspaceMigrationFields(
  remote: Record<string, unknown>,
  pending: WorkspaceMigrationPendingFields,
): { root: Record<string, unknown>; conflicts: string[] } {
  const merged = mergeWorkspaceFieldChanges(pending.fields, pending.baseFields ?? {}, remote);
  const forcedFields = new Set(pending.forceFields ?? []);
  for (const field of forcedFields) {
    if (Object.prototype.hasOwnProperty.call(pending.fields, field)) {
      merged.fields[field] = pending.fields[field];
    }
  }
  return {
    root: { ...remote, ...merged.fields },
    conflicts: merged.conflicts.filter((path) => !forcedFields.has(path.split(/[.[]/, 1)[0])),
  };
}

let hashWorker: Worker | null = null;
/** True only when this browser cannot run module workers at all. */
let hashWorkerUnavailable = false;
let hashWorkerTimeouts = 0;
let nextHashId = 0;
const HASH_WORKER_JOB_TIMEOUT_MS = 10_000;
const HASH_WORKER_MAX_TIMEOUTS = 2;
const hashJobs = new Map<number, { value: unknown; resolve: (hash: string) => void; timer: number }>();

/** Resolves one job on the main thread without touching the worker or other jobs. */
function settleHashJobDirectly(id: number): void {
  const job = hashJobs.get(id);
  if (!job) return;
  hashJobs.delete(id);
  window.clearTimeout(job.timer);
  void hashWorkspaceValueDirect(job.value).then(job.resolve);
}

/**
 * Drops the current worker so a later call creates a fresh one. Pending jobs
 * always settle on the main thread, and the worker path is never disabled
 * permanently: a single slow hash must not degrade every later hash.
 */
function resetHashWorker(fallbackPending: boolean): void {
  const worker = hashWorker;
  hashWorker = null;
  try { worker?.terminate(); } catch { /* worker already gone */ }
  if (!fallbackPending) return;
  for (const id of [...hashJobs.keys()]) settleHashJobDirectly(id);
}

function getHashWorker(): Worker | null {
  if (hashWorkerUnavailable) return null;
  if (hashWorker) return hashWorker;
  try {
    const worker = new Worker(new URL('./workspaceHash.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<{ id: number; hash?: string }>) => {
      const job = hashJobs.get(event.data.id);
      if (!job) return;
      hashWorkerTimeouts = 0;
      hashJobs.delete(event.data.id);
      window.clearTimeout(job.timer);
      void (event.data.hash === undefined ? hashWorkspaceValueDirect(job.value) : Promise.resolve(event.data.hash)).then(job.resolve);
    };
    worker.onerror = () => resetHashWorker(true);
    worker.onmessageerror = () => resetHashWorker(true);
    hashWorker = worker;
  } catch {
    hashWorker = null;
    hashWorkerUnavailable = true;
  }
  return hashWorker;
}

export function hashWorkspaceValue(value: unknown): Promise<string> {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return hashWorkspaceValueDirect(value);
  const worker = getHashWorker();
  if (!worker) return hashWorkspaceValueDirect(value);
  return new Promise((resolve) => {
    const id = ++nextHashId;
    const timer = window.setTimeout(() => {
      // Only this job falls back to the main thread; the worker stays alive.
      // Repeated timeouts mean the worker thread is stuck, so it is replaced.
      hashWorkerTimeouts += 1;
      if (hashWorkerTimeouts >= HASH_WORKER_MAX_TIMEOUTS) {
        hashWorkerTimeouts = 0;
        resetHashWorker(true);
        return;
      }
      settleHashJobDirectly(id);
    }, HASH_WORKER_JOB_TIMEOUT_MS);
    hashJobs.set(id, { value, resolve, timer });
    try {
      worker.postMessage({ id, value });
    } catch {
      settleHashJobDirectly(id);
    }
  });
}

export async function findWorkspaceFieldConflicts(
  fields: Record<string, unknown>,
  baseHashes: Record<string, string>,
  remote: Record<string, unknown>,
): Promise<string[]> {
  const conflicts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const baseHash = baseHashes[key];
    if (!baseHash) continue;
    const [remoteHash, pendingHash] = await Promise.all([
      hashWorkspaceValue(remote[key]),
      hashWorkspaceValue(value),
    ]);
    if (remoteHash !== baseHash && remoteHash !== pendingHash) conflicts.push(key);
  }
  return conflicts;
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function hashWorkspaceBackup(backup: WorkspaceBackup): Promise<string> {
  const data = { timeline: backup.timeline, lifeMap: backup.lifeMap, ebb: backup.ebb, daily: backup.daily, graph: backup.graph };
  return await hashWorkspaceValue(data);
}

interface AlternatePathStep { key?: string; id?: string }

function cloneAlternateBranch<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneAlternateBranch(item)) as unknown as T;
  if (value && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = cloneAlternateBranch(item);
    }
    return copy as T;
  }
  return value;
}

function alternateEntityId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = (value as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function alternatePathSteps(property: string): AlternatePathStep[] {
  const steps: AlternatePathStep[] = [];
  for (const segment of property.split('.')) {
    if (!segment) continue;
    const match = /^([^[\]]*)(?:\[([^\]]*)\])?$/.exec(segment);
    if (!match) continue;
    const step: AlternatePathStep = {};
    if (match[1]) step.key = match[1];
    if (match[2]) step.id = match[2];
    if (step.key || step.id) steps.push(step);
  }
  return steps;
}

/** Reorders current entities to match the alternate order first; entities the
 * alternate does not know about keep their relative order at the end. */
function reorderEntitiesByAlternate(current: unknown[], alternate: unknown[]): unknown[] {
  const preferred = new Map<string, number>();
  alternate.forEach((item, index) => {
    const id = alternateEntityId(item);
    if (id && !preferred.has(id)) preferred.set(id, index);
  });
  return current
    .map((item, index) => ({
      item,
      index,
      order: preferred.get(alternateEntityId(item) ?? ''),
    }))
    .sort((left, right) => {
      if (left.order !== undefined && right.order !== undefined) return left.order - right.order;
      if (left.order !== undefined) return -1;
      if (right.order !== undefined) return 1;
      return left.index - right.index;
    })
    .map((entry) => entry.item);
}

/**
 * Applies one alternate-history value at its recorded path against the current
 * field value. Order conflicts reorder the current list using the saved local
 * order; everything else writes the saved local value back at its location.
 * The input value is never mutated; the returned value is a deep copy.
 */
export function applyWorkspaceAlternateToField(
  currentValue: unknown,
  path: string,
  alternateValue: unknown,
): { ok: true; value: unknown } | { ok: false; reason: string } {
  const parsed = parseWorkspaceConflictPath(path);
  const orderTarget = parsed.isOrder ? parsed.property.replace(/(?:^|\.)\$order$/, '') : '';
  const steps: AlternatePathStep[] = [];
  if (parsed.entityId) steps.push({ id: parsed.entityId });
  if (parsed.isOrder) steps.push(...alternatePathSteps(orderTarget));
  else steps.push(...alternatePathSteps(parsed.property));

  if (steps.length === 0) {
    if (parsed.isOrder) {
      if (!Array.isArray(currentValue) || !Array.isArray(alternateValue)) {
        return { ok: false, reason: '顺序记录格式不匹配，无法找回。' };
      }
      return { ok: true, value: reorderEntitiesByAlternate(cloneAlternateBranch(currentValue), alternateValue) };
    }
    return { ok: true, value: cloneAlternateBranch(alternateValue) };
  }

  const nextRoot = cloneAlternateBranch(currentValue);
  let parent: unknown = null;
  let lastKey: string | number | null = null;
  let node: unknown = nextRoot;
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
    const step = steps[stepIndex]!;
    const isLastStep = stepIndex === steps.length - 1;
    if (step.id === undefined) {
      const key = step.key as string;
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        return { ok: false, reason: `当前数据中找不到位置：${key}` };
      }
      const record = node as Record<string, unknown>;
      if (!(key in record) || record[key] === undefined) {
        if (isLastStep && !parsed.isOrder) {
          if (alternateValue !== undefined) record[key] = cloneAlternateBranch(alternateValue);
          return { ok: true, value: nextRoot };
        }
        return { ok: false, reason: `当前数据中找不到位置：${key}` };
      }
      parent = record;
      lastKey = key;
      node = record[key];
      continue;
    }
    if (step.key !== undefined) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        return { ok: false, reason: `当前数据中找不到位置：${step.key}` };
      }
      node = (node as Record<string, unknown>)[step.key];
    }
    if (!Array.isArray(node)) return { ok: false, reason: '当前数据中找不到对应的列表。' };
    const index = node.findIndex((item) => alternateEntityId(item) === step.id);
    if (index < 0) {
      // The entity was deleted on the other side. A deletion alternate is
      // already satisfied; an entity-level alternate can be restored by
      // appending the saved entity again.
      if (isLastStep && alternateValue === undefined) return { ok: true, value: nextRoot };
      if (isLastStep && alternateValue && typeof alternateValue === 'object' && !Array.isArray(alternateValue)) {
        const entity = cloneAlternateBranch(alternateValue) as Record<string, unknown>;
        if (alternateEntityId(entity) === null) entity.id = step.id;
        node.push(entity);
        return { ok: true, value: nextRoot };
      }
      return { ok: false, reason: `当前数据中已找不到记录 ${step.id}。` };
    }
    parent = node;
    lastKey = index;
    node = node[index];
  }
  if (parent === null || lastKey === null) return { ok: false, reason: '无法识别要找回的位置。' };
  // `undefined` records a deletion in alternate history (the local side
  // removed the value). Restoring it removes the target instead of writing an
  // undefined slot into the list or object.
  if (!parsed.isOrder && alternateValue === undefined) {
    if (Array.isArray(parent) && typeof lastKey === 'number') parent.splice(lastKey, 1);
    else if (parent && typeof parent === 'object') delete (parent as Record<string, unknown>)[String(lastKey)];
    return { ok: true, value: nextRoot };
  }
  let replacement: unknown;
  if (parsed.isOrder) {
    if (!Array.isArray(node) || !Array.isArray(alternateValue)) {
      return { ok: false, reason: '顺序记录格式不匹配，无法找回。' };
    }
    replacement = reorderEntitiesByAlternate(node, alternateValue);
  } else {
    replacement = cloneAlternateBranch(alternateValue);
  }
  if (Array.isArray(parent) && typeof lastKey === 'number') parent[lastKey] = replacement;
  else (parent as Record<string, unknown>)[String(lastKey)] = replacement;
  return { ok: true, value: nextRoot };
}
