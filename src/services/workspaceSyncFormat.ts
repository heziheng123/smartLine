import type { Json } from '@liveblocks/client';
import { LIFE_MAP_FIELDS, normalizeLifeMapData } from '@/lifeMap/data';
import { normalizeTimelineData } from '@/store/timelineData';
import { normalizeEbbData } from '@/ebb/dataNormalization';
import {
  createWorkspaceBackup,
  validateWorkspaceBackup,
  WORKSPACE_SCHEMA_VERSION,
  type WorkspaceBackup,
  type WorkspaceBackupSummary,
} from './workspaceBackup';
import { assertWorkspaceSchemaSupported as assertSchemaSupported } from './workspaceSyncCore';
import {
  WORKSPACE_ENTITY_STORAGE_VERSION,
  WORKSPACE_WRITER_PROTOCOL_VERSION,
} from './workspaceEntityStorage';
import type { WorkspaceStorageField } from './workspaceSyncQueueCore';

/**
 * Pure helpers shared by the workspace sync orchestration, convergence and
 * migration flows. None of these mutate stores or reach the network; keeping
 * them together makes the larger modules easier to read.
 */

export const EXPECTED_KEYS = [
  'tasks', 'groups', 'notes', 'milestones', 'lifeStages',
  ...LIFE_MAP_FIELDS,
  'reviewTasks', 'inboxItems', 'outlineNodes', 'ebbSettings',
  'schedules', 'nodes',
] as const;

const RETIRED_FOCUS_ROOT_KEYS = new Set(['focusSubjects', 'focusSessions', 'focusWeeklyReviews']);

export function retiredFocusRootKeysToDelete(root: Record<string, unknown>): string[] {
  return Object.keys(root).filter((key) => (
    RETIRED_FOCUS_ROOT_KEYS.has(key)
    || key.startsWith('workspace-entity:focusSubjects:')
    || key.startsWith('workspace-entity:focusSessions:')
  ));
}

export function isJsonRecord(value: unknown): value is Record<string, Json> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function workspaceProtocolMetadata(metadata: Record<string, Json>): Record<string, Json> {
  assertSchemaSupported({ metadata }, WORKSPACE_SCHEMA_VERSION);
  if (typeof metadata.writerProtocolVersion === 'number'
    && metadata.writerProtocolVersion > WORKSPACE_WRITER_PROTOCOL_VERSION) {
    throw new Error('云端工作区需要更新的同步写入协议，请先更新应用。');
  }
  return {
    ...metadata,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    entityStorageVersion: WORKSPACE_ENTITY_STORAGE_VERSION,
    writerProtocolVersion: WORKSPACE_WRITER_PROTOCOL_VERSION,
    minimumWriterSchemaVersion: WORKSPACE_SCHEMA_VERSION,
  };
}

// Re-exported so the orchestrator does not need a second import.
export { assertSchemaSupported as assertWorkspaceSchemaSupported };

export function workspaceRootFromBackup(backup: WorkspaceBackup): Record<string, Json> {
  return {
    tasks: backup.timeline.tasks as unknown as Json,
    groups: backup.timeline.groups as unknown as Json,
    notes: backup.timeline.notes as unknown as Json,
    milestones: backup.timeline.milestones as unknown as Json,
    lifeStages: backup.timeline.lifeStages as unknown as Json,
    reviewTasks: backup.ebb.reviewTasks as unknown as Json,
    inboxItems: backup.ebb.inboxItems as unknown as Json,
    outlineNodes: backup.ebb.outlineNodes as unknown as Json,
    ebbSettings: backup.ebb.ebbSettings as unknown as Json,
    schedules: backup.daily.schedules as unknown as Json,
    nodes: backup.graph.nodes as unknown as Json,
    ...Object.fromEntries(LIFE_MAP_FIELDS.map((field) => [field, backup.lifeMap[field] as unknown as Json])),
  };
}

export function createEmptyWorkspaceBase(): WorkspaceBackup {
  const base = createWorkspaceBackup();
  return {
    ...base,
    timeline: { tasks: [], groups: [], notes: [], milestones: [], lifeStages: [] },
    lifeMap: normalizeLifeMapData({}),
    ebb: {
      reviewTasks: [],
      inboxItems: [],
      outlineNodes: [],
      ebbSettings: base.ebb.ebbSettings,
    },
    daily: { schedules: {} },
    graph: { nodes: [] },
  };
}

export function summaryOf(backup: WorkspaceBackup): WorkspaceBackupSummary {
  const result = validateWorkspaceBackup(backup);
  if (!result.summary || result.errors.length > 0) throw new Error(result.errors.join('；') || '工作区数据校验失败。');
  return result.summary;
}

/**
 * Converts the unified storage root back into a `WorkspaceBackup`, repairing
 * recoverable legacy structure as it goes.
 */
export function rootToBackup(root: Record<string, unknown>, base: WorkspaceBackup): WorkspaceBackup {
  const rawTasks = Array.isArray(root.tasks) ? root.tasks : [];
  const rawGroups = Array.isArray(root.groups) ? root.groups : [];
  const structuralErrors: string[] = [];
  const isRecord = (value: unknown): value is Record<string, unknown> => (
    Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  );
  rawTasks.forEach((task, index) => {
    if (!isRecord(task)) structuralErrors.push(`tasks[${index}] 不是对象`);
    else {
      if (typeof task.id !== 'string' || !task.id) structuralErrors.push(`tasks[${index}].id 缺失`);
      if (typeof task.name !== 'string') structuralErrors.push(`tasks[${index}].name 缺失`);
    }
  });
  const rawTaskById = new Map<string, Record<string, unknown>>();
  rawTasks.forEach((task) => {
    if (isRecord(task) && typeof task.id === 'string' && task.id) rawTaskById.set(task.id, task);
  });
  const recoverableGroups = rawGroups.map((group, groupIndex) => {
    if (!isRecord(group)) {
      structuralErrors.push(`groups[${groupIndex}] 不是对象`);
      return group;
    }
    if (typeof group.id !== 'string' || !group.id) structuralErrors.push(`groups[${groupIndex}].id 缺失`);
    if (typeof group.name !== 'string') structuralErrors.push(`groups[${groupIndex}].name 缺失`);
    const children = (Array.isArray(group.children) ? group.children : []).map((task, taskIndex) => {
      if (!isRecord(task)) {
        structuralErrors.push(`groups[${groupIndex}].children[${taskIndex}] 不是对象`);
        return task;
      }
      const canonical = typeof task.id === 'string' ? rawTaskById.get(task.id) : undefined;
      if (canonical) return canonical;
      if (typeof task.id !== 'string' || !task.id) structuralErrors.push(`groups[${groupIndex}].children[${taskIndex}].id 缺失`);
      if (typeof task.name !== 'string') structuralErrors.push(`groups[${groupIndex}].children[${taskIndex}].name 缺失`);
      return task;
    });
    return { ...group, children };
  });
  if (structuralErrors.length > 0) {
    throw new Error(`云端项目数据存在无法自动修复的结构问题：${structuralErrors.slice(0, 5).join('；')}`);
  }
  const normalizedTimeline = normalizeTimelineData({
    tasks: rawTasks,
    groups: recoverableGroups,
    notes: [],
    milestones: [],
    lifeStages: [],
  });
  const normalizedEbb = normalizeEbbData({
    reviewTasks: Array.isArray(root.reviewTasks) ? root.reviewTasks : [],
    inboxItems: Array.isArray(root.inboxItems) ? root.inboxItems : [],
    outlineNodes: Array.isArray(root.outlineNodes) ? root.outlineNodes : [],
    ebbSettings: root.ebbSettings && typeof root.ebbSettings === 'object'
      ? root.ebbSettings as WorkspaceBackup['ebb']['ebbSettings']
      : base.ebb.ebbSettings,
  });
  return {
    ...base,
    timeline: {
      tasks: normalizedTimeline.tasks,
      groups: normalizedTimeline.groups,
      notes: Array.isArray(root.notes) ? root.notes as WorkspaceBackup['timeline']['notes'] : [],
      milestones: Array.isArray(root.milestones) ? root.milestones as WorkspaceBackup['timeline']['milestones'] : [],
      lifeStages: Array.isArray(root.lifeStages) ? root.lifeStages as WorkspaceBackup['timeline']['lifeStages'] : [],
    },
    ebb: normalizedEbb,
    daily: {
      schedules: root.schedules && typeof root.schedules === 'object'
        ? root.schedules as WorkspaceBackup['daily']['schedules']
        : {},
    },
    graph: { nodes: Array.isArray(root.nodes) ? root.nodes as WorkspaceBackup['graph']['nodes'] : [] },
    lifeMap: LIFE_MAP_FIELDS.some((field) => root[field] !== undefined)
      ? normalizeLifeMapData(root)
      : base.lifeMap,
  };
}

export function normalizeWorkspaceBackupForMigrationComparison(backup: WorkspaceBackup): WorkspaceBackup {
  return rootToBackup(workspaceRootFromBackup(backup), backup);
}

/**
 * Creates a merged workspace backup based on domain resolution preferences.
 * For each data field, it selects either local or remote data based on the domainResolution map.
 */
export function createMergedBackup(
  local: WorkspaceBackup,
  remote: WorkspaceBackup,
  domainResolution: Partial<Record<WorkspaceStorageField, 'cloud' | 'local'>>,
): WorkspaceBackup {
  const selectSource = <T>(field: WorkspaceStorageField, localValue: T, remoteValue: T): T => {
    const source = domainResolution[field];
    if (source === 'cloud') return remoteValue;
    if (source === 'local') return localValue;
    return localValue;
  };

  const mergedTimeline = {
    tasks: selectSource('tasks', local.timeline.tasks, remote.timeline.tasks),
    groups: selectSource('groups', local.timeline.groups, remote.timeline.groups),
    notes: selectSource('notes', local.timeline.notes, remote.timeline.notes),
    milestones: selectSource('milestones', local.timeline.milestones, remote.timeline.milestones),
    lifeStages: selectSource('lifeStages', local.timeline.lifeStages, remote.timeline.lifeStages),
  };

  const mergedLifeMap = {
    lifeMapAreas: selectSource('lifeMapAreas', local.lifeMap.lifeMapAreas, remote.lifeMap.lifeMapAreas),
    lifeMapPlanGroups: selectSource('lifeMapPlanGroups', local.lifeMap.lifeMapPlanGroups, remote.lifeMap.lifeMapPlanGroups),
    lifeMapStages: selectSource('lifeMapStages', local.lifeMap.lifeMapStages, remote.lifeMap.lifeMapStages),
    lifeMapThemes: selectSource('lifeMapThemes', local.lifeMap.lifeMapThemes, remote.lifeMap.lifeMapThemes),
    lifeMapGoals: selectSource('lifeMapGoals', local.lifeMap.lifeMapGoals, remote.lifeMap.lifeMapGoals),
    lifeMapSystems: selectSource('lifeMapSystems', local.lifeMap.lifeMapSystems, remote.lifeMap.lifeMapSystems),
    lifeMapSystemCheckIns: selectSource('lifeMapSystemCheckIns', local.lifeMap.lifeMapSystemCheckIns, remote.lifeMap.lifeMapSystemCheckIns),
    lifeMapEvents: selectSource('lifeMapEvents', local.lifeMap.lifeMapEvents, remote.lifeMap.lifeMapEvents),
    lifeMapFocuses: selectSource('lifeMapFocuses', local.lifeMap.lifeMapFocuses, remote.lifeMap.lifeMapFocuses),
    lifeMapNotes: selectSource('lifeMapNotes', local.lifeMap.lifeMapNotes, remote.lifeMap.lifeMapNotes),
    lifeMapReviews: selectSource('lifeMapReviews', local.lifeMap.lifeMapReviews, remote.lifeMap.lifeMapReviews),
  };

  const mergedEbb = {
    reviewTasks: selectSource('reviewTasks', local.ebb.reviewTasks, remote.ebb.reviewTasks),
    inboxItems: selectSource('inboxItems', local.ebb.inboxItems, remote.ebb.inboxItems),
    outlineNodes: selectSource('outlineNodes', local.ebb.outlineNodes, remote.ebb.outlineNodes),
    ebbSettings: local.ebb.ebbSettings,
  };

  const mergedDaily = { schedules: selectSource('schedules', local.daily.schedules, remote.daily.schedules) };
  const mergedGraph = { nodes: selectSource('nodes', local.graph.nodes, remote.graph.nodes) };

  return {
    ...local,
    timeline: mergedTimeline,
    lifeMap: mergedLifeMap,
    ebb: mergedEbb,
    daily: mergedDaily,
    graph: mergedGraph,
    // Map documents use their own room and are deliberately not copied through
    // the unified workspace channel. Keep the local backup payload untouched.
    mindMap: local.mindMap,
  };
}
