import type { LifeStage, TimelineData } from '@/types';
import type { EbbData } from '@/ebb/types';
import type { GraphData } from '@/graph/types';
import { EVENT_FREQUENCIES, EVENT_REMINDER_MINUTES, type DaySchedule } from '@/components/dailySchedule/types';
import { persistTimelineData, useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import { persistEbbData } from '@/ebb/persistence';
import { persistGraphData, useGraphStore } from '@/graph/store';
import { isValidTimeRange, persistDailySchedules, useDailyScheduleStore } from '@/components/dailySchedule/store';
import { isEventTimeRange } from '@/domain/calendarEvents';
import { parseSourceId } from '@/components/dailySchedule/conversion';
import { getReviewTopicKey } from '@/ebb/scheduler';
import { createScopedStorage } from '@/utils/persistence';
import { isContinuousTask } from '@/domain/taskRules';
import { persistLifeMapData, useLifeMapStore } from '@/lifeMap/store';
import { LIFE_MAP_FIELDS, activeLifeMapItems, normalizeLifeMapData, validateLifeMapData } from '@/lifeMap/data';
import type { LifeMapData } from '@/lifeMap/types';
import { parseMindMapBackupBundle, mindMapRepository, type MindMapBackupBundle } from '@/mindMap/repository';
import { exportWhiteboardBackup, parseWhiteboardBackup, restoreWhiteboardBackup, type WhiteboardBackup } from '@/whiteboard/repository';
import { exportReviewBackup, parseReviewBackupBundle, restoreReviewBackup, type ReviewBackupBundle } from '@/review/repository';
import {
  runWorkspaceMutationWithOrigin,
  type WorkspaceMutationOrigin,
} from './workspaceMutationOrigin';
import { SUPPORTED_WORKSPACE_SCHEMA_VERSIONS, WORKSPACE_SCHEMA_VERSION } from './workspaceSchema';
import { getWorkspaceSnapshotOwner } from './workspaceSnapshotSettings';

export { SUPPORTED_WORKSPACE_SCHEMA_VERSIONS, WORKSPACE_SCHEMA_VERSION } from './workspaceSchema';
const snapshotStorage = createScopedStorage('workspace_snapshots');
const snapshotChunkStorage = createScopedStorage('workspace_snapshot_chunks');
const SNAPSHOT_LOCK_NAME = 'smart-line-workspace-snapshots-v1';
let snapshotWriteChain: Promise<void> = Promise.resolve();

async function withSnapshotStorageLock<T>(operation: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request) return await operation();
  return await locks.request(SNAPSHOT_LOCK_NAME, { mode: 'exclusive' }, operation);
}

export interface WorkspaceBackup {
  kind: 'smart-line-workspace';
  schemaVersion: number;
  revision: number;
  exportedAt: string;
  deviceId: string;
  timeline: TimelineData & { lifeStages: LifeStage[] };
  lifeMap: LifeMapData;
  ebb: EbbData;
  graph: GraphData;
  daily: {
    schedules: Record<string, DaySchedule>;
  };
  settings: { timelineViewPreferences?: unknown };
  /** Optional extension for schema 8. Missing on exports made before map backup. */
  mindMap?: MindMapBackupBundle;
  whiteboards?: WhiteboardBackup;
  /** Portable review records/drafts; raw local audio is not exported. */
  reviews?: ReviewBackupBundle;
}

export interface WorkspaceBackupSummary {
  tasks: number;
  groups: number;
  lifeStages: number;
  lifeMapItems: number;
  lifeMapAreas: number;
  projectDocuments: number;
  reviewTasks: number;
  dailyDays: number;
  graphNodes: number;
  mindMapDocuments: number;
  whiteboardDocuments?: number;
  dailyReviews?: number;
  issues: string[];
}

export interface WorkspaceSnapshot {
  id: string;
  createdAt: string;
  reason: string;
  backup?: WorkspaceBackup;
  format?: 2;
  chunks?: Partial<Record<SnapshotSection, string>>;
  isCheckpoint?: boolean;
  storedBytes?: number;
  /** True when this entry is a cached copy of a shared cloud recovery point. */
  mirrored?: boolean;
  owner?: string;
  localOriginal?: boolean;
}

export type WorkspaceSnapshotKind = 'manual' | 'auto' | 'pre-restore';

export function workspaceSnapshotKind(reason: string): WorkspaceSnapshotKind {
  if (reason === '手动恢复点') return 'manual';
  if (reason === '自动恢复点') return 'auto';
  return 'pre-restore';
}

/** Stable content identity for a snapshot: section hashes without the volatile
 * header (export time, revision, device id), so identical workspace content
 * taken on different devices or times shares one fingerprint. */
export function workspaceSnapshotFingerprint(chunks: Partial<Record<SnapshotSection, string>> | undefined): string {
  if (!chunks) return '';
  return Object.entries(chunks)
    .filter((entry): entry is [string, string] => (
      entry[0] !== 'header' && typeof entry[1] === 'string' && entry[1].length > 0
    ))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([section, hash]) => `${section}:${hash}`)
    .join('|');
}

export type SnapshotSection = 'header' | 'timeline' | 'lifeMap' | 'ebb' | 'graph' | 'daily' | 'settings' | 'mindMap' | 'whiteboards' | 'reviews';

export interface WorkspaceSnapshotChunk {
  encoding: 'gzip' | 'json';
  data: string;
  rawBytes: number;
  storedBytes: number;
}

export interface SnapshotStorageStats {
  snapshotCount: number;
  chunkCount: number;
  snapshotBytes: number;
  browserUsage?: number;
  browserQuota?: number;
}

function getOrCreateDeviceId(): string {
  const key = 'smart-line-device-id';
  const existing = localStorage.getItem(key);
  if (existing) return existing;
  const id = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  localStorage.setItem(key, id);
  return id;
}

function currentRevision(): number {
  const stored = Number.parseInt(localStorage.getItem('smart-line-workspace-revision') ?? '0', 10);
  return Math.max(Number.isFinite(stored) ? stored : 0, Date.now());
}

function deepClone<T>(value: T): T {
  return typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value)) as T;
}

export function createWorkspaceBackup(): WorkspaceBackup {
  const timeline = useTimelineStore.getState();
  const ebb = useEbbStore.getState();
  const graph = useGraphStore.getState();
  const daily = useDailyScheduleStore.getState();
  const lifeMap = useLifeMapStore.getState();
  if (!timeline.isHydrated || !ebb.isHydrated || !graph.isHydrated || !daily.isHydrated || !lifeMap.isHydrated) {
    throw new Error('工作区数据仍在加载，请稍后再试。');
  }
  const backup: WorkspaceBackup = {
    kind: 'smart-line-workspace',
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    revision: currentRevision(),
    exportedAt: new Date().toISOString(),
    deviceId: getOrCreateDeviceId(),
    timeline: {
      tasks: timeline.tasks,
      groups: timeline.groups,
      notes: timeline.notes,
      milestones: timeline.milestones,
      lifeStages: timeline.lifeStages,
    },
    lifeMap: normalizeLifeMapData(lifeMap),
    ebb: {
      reviewTasks: ebb.reviewTasks,
      inboxItems: ebb.inboxItems,
      outlineNodes: ebb.outlineNodes,
      ebbSettings: ebb.ebbSettings,
    },
    graph: { nodes: graph.nodes },
    daily: { schedules: daily.schedules },
    settings: {
      timelineViewPreferences: (() => {
        try { return JSON.parse(localStorage.getItem('smart-timeline-view-preferences-v2') ?? 'null'); }
        catch { return undefined; }
      })(),
    },
  };
  return deepClone(backup);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasUniqueIds(items: unknown[]): boolean {
  const ids = items
    .filter(isRecord)
    .map((item) => item.id)
    .filter((id): id is string => typeof id === 'string');
  return ids.length === items.length && ids.length === new Set(ids).size;
}

function isDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validEventDetails(value: Record<string, unknown>): boolean {
  return (value.location === undefined || typeof value.location === 'string')
    && (value.reminderMinutes === undefined || EVENT_REMINDER_MINUTES.some((minutes) => minutes === value.reminderMinutes));
}

function validEventMetadata(value: unknown, date: string): boolean {
  if (!isRecord(value) || !validEventDetails(value)) return false;
  const { recurrence } = value;
  if (recurrence === undefined) return true;
  if (!isRecord(recurrence) || !EVENT_FREQUENCIES.some((frequency) => frequency === recurrence.frequency)
    || (recurrence.until !== undefined && (!isDate(recurrence.until) || recurrence.until < date))) return false;
  return recurrence.exceptions === undefined || (isRecord(recurrence.exceptions)
    && Object.entries(recurrence.exceptions).every(([originalDate, entry]) => isDate(originalDate) && (entry === null
      || (isRecord(entry) && isDate(entry.date) && typeof entry.name === 'string' && typeof entry.detail === 'string'
        && isEventTimeRange(entry.startTime, entry.endTime) && validEventDetails(entry)))));
}

function dailyPlacementErrors(date: string, schedule: WorkspaceBackup['daily']['schedules'][string]): string[] {
  const errors = schedule.blocks.flatMap((block) => (block.event ? isEventTimeRange : isValidTimeRange)(block.startTime, block.endTime)
    ? []
    : [`每日安排 ${date} 的“${block.name}”时间无效，请使用 HH:mm，且结束时间须晚于开始时间。`]);
  const ids = [...schedule.items, ...schedule.blocks].map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) errors.push(`每日安排 ${date} 包含重复条目 ID。`);
  return errors;
}

export function validateWorkspaceBackup(value: unknown): {
  backup?: WorkspaceBackup;
  summary?: WorkspaceBackupSummary;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isRecord(value) || value.kind !== 'smart-line-workspace') {
    return { errors: ['这不是 Smart Line 完整工作区备份文件。'] };
  }
  if (typeof value.schemaVersion !== 'number' || !SUPPORTED_WORKSPACE_SCHEMA_VERSIONS.has(value.schemaVersion)) {
    errors.push(`不支持的备份版本：${String(value.schemaVersion)}。`);
  }
  const timeline = value.timeline;
  const ebb = value.ebb;
  const graph = value.graph;
  const daily = value.daily;
  if (value.schemaVersion === WORKSPACE_SCHEMA_VERSION) errors.push(...validateLifeMapData(value.lifeMap));
  if (!isRecord(timeline) || !Array.isArray(timeline.tasks) || !Array.isArray(timeline.groups)
    || !Array.isArray(timeline.notes) || !Array.isArray(timeline.milestones)
    || (timeline.lifeStages !== undefined && !Array.isArray(timeline.lifeStages))) {
    errors.push('时间轴或项目文档数据格式无效。');
  }
  if (!isRecord(ebb) || !Array.isArray(ebb.reviewTasks) || !Array.isArray(ebb.inboxItems)
    || !Array.isArray(ebb.outlineNodes) || !isRecord(ebb.ebbSettings)) {
    errors.push('EBB 数据格式无效。');
  }
  if (!isRecord(graph) || !Array.isArray(graph.nodes)) errors.push('知识大盘数据格式无效。');
  if (!isRecord(daily) || !isRecord(daily.schedules)) errors.push('每日安排数据格式无效。');
  if (errors.length > 0) return { errors };

  const rawBackup = value as unknown as WorkspaceBackup;
  const backup: WorkspaceBackup = {
    ...rawBackup,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    timeline: {
      ...rawBackup.timeline,
      lifeStages: Array.isArray(rawBackup.timeline.lifeStages) ? rawBackup.timeline.lifeStages : [],
    },
    lifeMap: normalizeLifeMapData(isRecord(value.lifeMap) ? value.lifeMap : undefined),
    daily: { schedules: rawBackup.daily.schedules },
  };
  if (Object.prototype.hasOwnProperty.call(value, 'mindMap')) {
    const parsed = parseMindMapBackupBundle(value.mindMap);
    if (parsed.error) errors.push(parsed.error);
    else backup.mindMap = parsed.bundle;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'reviews')) {
    const parsed = parseReviewBackupBundle(value.reviews);
    if (!parsed) errors.push('每日复盘备份格式无效。');
    else backup.reviews = parsed;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'whiteboards')) {
    const parsed = parseWhiteboardBackup(value.whiteboards);
    if (!parsed) errors.push('白板备份格式无效。');
    else backup.whiteboards = parsed;
  }
  if (!backup.timeline.tasks.every((task) => isRecord(task)
    && typeof task.id === 'string' && typeof task.name === 'string'
    && isDate(task.start) && isDate(task.end) && Array.isArray(task.blocks))) {
    errors.push('时间轴任务包含缺失字段或无效日期。');
  }
  const groupErrors: string[] = [];
  backup.timeline.groups.forEach((group, groupIndex) => {
    const groupPath = `groups[${groupIndex}]`;
    if (!isRecord(group)) {
      groupErrors.push(`${groupPath} 不是对象`);
      return;
    }
    if (typeof group.id !== 'string') groupErrors.push(`${groupPath}.id 缺失`);
    if (typeof group.name !== 'string') groupErrors.push(`${groupPath}.name 缺失`);
    if (!isDate(group.start)) groupErrors.push(`${groupPath}.start 无效`);
    if (!isDate(group.end)) groupErrors.push(`${groupPath}.end 无效`);
    if (!Array.isArray(group.children)) {
      groupErrors.push(`${groupPath}.children 不是数组`);
      return;
    }
    group.children.forEach((task, taskIndex) => {
      const taskPath = `${groupPath}.children[${taskIndex}]`;
      if (!isRecord(task)) {
        groupErrors.push(`${taskPath} 不是对象`);
        return;
      }
      if (typeof task.id !== 'string') groupErrors.push(`${taskPath}.id 缺失`);
      if (typeof task.name !== 'string') groupErrors.push(`${taskPath}.name 缺失`);
      if (!isDate(task.start)) groupErrors.push(`${taskPath}.start 无效`);
      if (!isDate(task.end)) groupErrors.push(`${taskPath}.end 无效`);
      if (!Array.isArray(task.blocks)) groupErrors.push(`${taskPath}.blocks 缺失或不是数组`);
    });
  });
  if (groupErrors.length > 0) {
    errors.push(`项目分组包含缺失字段或无效日期：${groupErrors.slice(0, 5).join('；')}。`);
  }
  if (!backup.timeline.notes.every((note) => isRecord(note)
    && typeof note.id === 'string' && typeof note.name === 'string'
    && isDate(note.date) && (note.type === 'pin' || note.type === 'range'))) {
    errors.push('便签数据包含缺失字段或无效日期。');
  }
  if (!backup.timeline.milestones.every((milestone) => isRecord(milestone)
    && typeof milestone.id === 'string' && typeof milestone.name === 'string' && isDate(milestone.date))) {
    errors.push('里程碑数据包含缺失字段或无效日期。');
  }
  if (!backup.timeline.lifeStages.every((stage) => isRecord(stage)
    && typeof stage.id === 'string' && typeof stage.name === 'string'
    && isDate(stage.start) && isDate(stage.end))) {
    errors.push('人生时期包含缺失字段或无效日期。');
  }
  if (!Object.values(backup.lifeMap).every(Array.isArray)) {
    errors.push('人生地图独立数据格式无效。');
  }
  if (!backup.ebb.reviewTasks.every((task) => isRecord(task)
    && typeof task.id === 'string' && typeof task.topicName === 'string'
    && isDate(task.dueDate) && typeof task.isCompleted === 'boolean')) {
    errors.push('EBB 轮次包含缺失字段或无效日期。');
  }
  if (!backup.graph.nodes.every((node) => isRecord(node)
    && typeof node.id === 'string' && typeof node.name === 'string'
    && (node.parentId === null || typeof node.parentId === 'string')
    && typeof node.createdAt === 'number')) {
    errors.push('知识节点包含缺失字段或无效父节点。');
  }
  if (!backup.ebb.inboxItems.every((item) => isRecord(item)
    && typeof item.id === 'string' && typeof item.topicName === 'string'
    && typeof item.createdAt === 'string' && (item.status === 'draft' || item.status === 'staged'))) {
    errors.push('EBB 收件箱包含缺失字段。');
  }
  if (!backup.ebb.outlineNodes.every((node) => isRecord(node)
    && typeof node.id === 'string' && typeof node.name === 'string'
    && (node.parentId === null || typeof node.parentId === 'string')
    && Array.isArray(node.childrenIds) && typeof node.orderIndex === 'number')) {
    errors.push('EBB 大纲包含缺失字段或无效父子关系。');
  }
  for (const [date, schedule] of Object.entries(backup.daily.schedules)) {
    if (!isDate(date) || !isRecord(schedule) || schedule.date !== date
      || !Array.isArray(schedule.items) || !Array.isArray(schedule.blocks)
      || !schedule.items.every((item) => isRecord(item)
        && typeof item.id === 'string' && typeof item.sourceId === 'string'
        && typeof item.name === 'string' && typeof item.order === 'number'
        && (item.completedDate === undefined
          || (isDate(item.completedDate) && (item.source !== 'free' || item.completedDate === date))))
      || !schedule.blocks.every((block) => isRecord(block)
        && typeof block.id === 'string' && typeof block.sourceId === 'string'
        && typeof block.name === 'string'
        && (block.event === undefined || (block.source === 'free' && validEventMetadata(block.event, date)))
        && (block.completedDate === undefined
          || (isDate(block.completedDate) && (block.source !== 'free' || block.completedDate === date))))) {
      errors.push(`每日安排 ${date} 包含无效数据。`);
      continue;
    }
    errors.push(...dailyPlacementErrors(date, schedule));
  }
  if (errors.length > 0) return { errors };

  const issues: string[] = [];
  // Handle environments where localStorage is not available (e.g., Node.js tests)
  if (typeof localStorage !== 'undefined') {
    const localRevision = Number.parseInt(localStorage.getItem('smart-line-workspace-revision') ?? '0', 10);
    if (Number.isFinite(localRevision) && backup.revision < localRevision) {
      issues.push('该备份版本早于当前设备数据版本');
    }
  }
  const collections: Array<[string, unknown[]]> = [
    ['时间轴任务', backup.timeline.tasks],
    ['项目分组', backup.timeline.groups],
    ['便签', backup.timeline.notes],
    ['里程碑', backup.timeline.milestones],
    ['人生时期', backup.timeline.lifeStages],
    ['EBB 轮次', backup.ebb.reviewTasks],
    ['EBB 收件箱', backup.ebb.inboxItems],
    ['EBB 大纲', backup.ebb.outlineNodes],
    ['知识节点', backup.graph.nodes],
  ];
  collections.push(
    ['人生地图领域', backup.lifeMap.lifeMapAreas],
    ['人生地图项目大类', backup.lifeMap.lifeMapPlanGroups],
    ['人生地图阶段', backup.lifeMap.lifeMapStages],
    ['人生地图主题', backup.lifeMap.lifeMapThemes],
    ['人生地图目标', backup.lifeMap.lifeMapGoals],
    ['人生地图长期系统', backup.lifeMap.lifeMapSystems],
    ['人生地图系统记录', backup.lifeMap.lifeMapSystemCheckIns],
    ['人生地图关键事件', backup.lifeMap.lifeMapEvents],
    ['人生地图重点', backup.lifeMap.lifeMapFocuses],
    ['人生地图便签', backup.lifeMap.lifeMapNotes],
    ['人生地图周期复盘', backup.lifeMap.lifeMapReviews],
  );
  for (const [label, items] of collections) {
    if (!hasUniqueIds(items)) issues.push(`${label}存在重复 ID`);
  }
  const graphIds = new Set(backup.graph.nodes.map((node) => node.id));
  for (const node of backup.graph.nodes) {
    if (node.parentId && !graphIds.has(node.parentId)) issues.push(`知识节点“${node.name}”的父节点不存在`);
  }
  for (const node of backup.graph.nodes) {
    const visited = new Set<string>([node.id]);
    let parentId = node.parentId;
    while (parentId) {
      if (visited.has(parentId)) {
        issues.push(`知识节点“${node.name}”存在父子循环`);
        break;
      }
      visited.add(parentId);
      parentId = backup.graph.nodes.find((candidate) => candidate.id === parentId)?.parentId ?? null;
    }
  }
  for (const task of backup.ebb.reviewTasks) {
    if (!isDate(task.dueDate)) issues.push(`EBB 轮次“${task.topicName}”日期无效`);
    if (task.graphNodeId && !graphIds.has(task.graphNodeId)) issues.push(`EBB 轮次“${task.topicName}”绑定节点不存在`);
  }
  const timelineTaskMap = new Map<string, TimelineData['tasks'][number]>();
  for (const task of backup.timeline.tasks) timelineTaskMap.set(task.id, task);
  for (const group of backup.timeline.groups) {
    if (group.start > group.end) issues.push(`项目分组“${group.name}”的开始日期晚于结束日期`);
    if (new Set(group.children.map((task) => task.id)).size !== group.children.length) issues.push(`项目分组“${group.name}”存在重复子任务`);
    for (const task of group.children) {
      if (!timelineTaskMap.has(task.id)) timelineTaskMap.set(task.id, task);
    }
  }
  const taskGroupOwners = new Map<string, string>();
  for (const group of backup.timeline.groups) {
    for (const task of group.children) {
      const previousGroup = taskGroupOwners.get(task.id);
      if (previousGroup && previousGroup !== group.id) issues.push(`任务“${task.name}”同时属于多个项目分组`);
      taskGroupOwners.set(task.id, group.id);
    }
  }
  for (const note of backup.timeline.notes) {
    if (note.endDate !== undefined && !isDate(note.endDate)) issues.push(`便签“${note.name}”的结束日期无效`);
    if (note.endDate && note.date > note.endDate) issues.push(`便签“${note.name}”的开始日期晚于结束日期`);
  }
  for (const stage of backup.timeline.lifeStages) {
    if (stage.start > stage.end) issues.push(`人生时期“${stage.name}”的开始日期晚于结束日期`);
  }
  for (const task of timelineTaskMap.values()) {
    if (task.start > task.end) issues.push(`项目“${task.name}”的开始日期晚于结束日期`);
    const blockIds = new Set<string>();
    for (const block of Array.isArray(task.blocks) ? task.blocks : []) {
      if (!isRecord(block) || typeof block.id !== 'string' || (block.type !== 'text' && block.type !== 'smart-task')) {
        issues.push(`项目“${task.name}”包含无效任务块`);
        continue;
      }
      if (blockIds.has(block.id)) issues.push(`项目“${task.name}”存在重复任务块 ID`);
      blockIds.add(block.id);
      if (block.type !== 'smart-task') continue;
      if (!isRecord(block.header)) {
        issues.push(`项目“${task.name}”包含无效智能任务块`);
        continue;
      }
      const title = typeof block.header.title === 'string' ? block.header.title : block.id;
      if (typeof block.header.isCompleted !== 'boolean') issues.push(`任务“${title}”的完成状态无效`);
      const isQuantity = isContinuousTask(block.header);
      if (typeof block.header.duration !== 'number' || !Number.isFinite(block.header.duration)
        || (isQuantity ? block.header.duration < 0 : block.header.duration <= 0)) {
        issues.push(`任务“${title}”的时长无效`);
      }
      if (isQuantity) {
        const legacyVocabulary = block.header.taskKind === 'vocabulary';
        const total = legacyVocabulary ? block.header.vocabularyTotalWords : block.header.quantityTotal;
        const initial = legacyVocabulary ? block.header.vocabularyInitialCompletedWords : block.header.quantityInitialCompleted;
        const records = legacyVocabulary ? block.header.vocabularyRecords : block.header.quantityRecords;
        const unit = legacyVocabulary ? '个' : block.header.quantityUnit;
        if (!Number.isInteger(total) || (total ?? 0) <= 0
          || !Number.isInteger(initial) || (initial ?? 0) < 0
          || !isRecord(records) || typeof unit !== 'string' || !unit.trim()) {
          issues.push(`数量任务“${title}”的数量配置无效`);
        } else {
          let learned = initial as number;
          for (const [date, amount] of Object.entries(records)) {
            if (!isDate(date) || !Number.isInteger(amount) || (amount as number) <= 0) {
              issues.push(`数量任务“${title}”包含无效的每日记录`);
            } else {
              learned += amount as number;
            }
          }
          if (learned > (total as number)) issues.push(`数量任务“${title}”的累计数量超过总数`);
          if (block.header.isCompleted !== (learned >= (total as number))) issues.push(`数量任务“${title}”的完成状态与数量不一致`);
        }
      }
      if (isQuantity && !isDate(block.header.date)) {
        issues.push(`数量任务“${title}”缺少有效的开始日期`);
      } else if (block.header.date !== undefined && !isDate(block.header.date)) {
        issues.push(`任务“${title}”的计划日期无效`);
      }
      if (block.header.deadline !== undefined && !isDate(block.header.deadline)) issues.push(`任务“${title}”的截止日期无效`);
      if (block.header.completedDate !== undefined && !isDate(block.header.completedDate)) issues.push(`任务“${title}”的完成日期无效`);
      if (block.header.isCompleted === true && !block.header.completedDate) issues.push(`任务“${title}”已完成但缺少完成日期`);
      const boundIds = new Set<string>();
      if (typeof block.header.graphNodeId === 'string' && block.header.graphNodeId) boundIds.add(block.header.graphNodeId);
      if (Array.isArray(block.header.graphNodeIds)) {
        block.header.graphNodeIds.forEach((id) => { if (typeof id === 'string' && id) boundIds.add(id); });
      }
      boundIds.forEach((nodeId) => {
        if (!graphIds.has(nodeId)) issues.push(`任务“${title}”绑定的知识节点不存在`);
      });
    }
  }

  const outlineIds = new Set(backup.ebb.outlineNodes.map((node) => node.id));
  for (const node of backup.ebb.outlineNodes) {
    if (node.parentId && !outlineIds.has(node.parentId)) issues.push(`EBB 大纲节点“${node.name}”的父节点不存在`);
    const uniqueChildren = new Set(node.childrenIds);
    if (uniqueChildren.size !== node.childrenIds.length) issues.push(`EBB 大纲节点“${node.name}”存在重复子节点`);
    for (const childId of node.childrenIds) {
      const child = backup.ebb.outlineNodes.find((candidate) => candidate.id === childId);
      if (!child) issues.push(`EBB 大纲节点“${node.name}”引用的子节点不存在`);
      else if (child.parentId !== node.id) issues.push(`EBB 大纲节点“${node.name}”的父子关系不一致`);
    }
    const visited = new Set<string>([node.id]);
    let parentId = node.parentId;
    while (parentId) {
      if (visited.has(parentId)) {
        issues.push(`EBB 大纲节点“${node.name}”存在父子循环`);
        break;
      }
      visited.add(parentId);
      parentId = backup.ebb.outlineNodes.find((candidate) => candidate.id === parentId)?.parentId ?? null;
    }
  }

  const roundOrdersByTopic = new Map<string, Set<number>>();
  for (const task of backup.ebb.reviewTasks.filter((reviewTask) => !reviewTask.isArchived)) {
    if (task.outlineNodeId && !outlineIds.has(task.outlineNodeId)) issues.push(`EBB 轮次“${task.topicName}”绑定的大纲节点不存在`);
    if (task.completedDate !== undefined && !isDate(task.completedDate)) issues.push(`EBB 轮次“${task.topicName}”的完成日期无效`);
    if (task.isCompleted && !task.completedDate) issues.push(`EBB 轮次“${task.topicName}”已完成但缺少完成日期`);
    if (task.roundOrder !== undefined) {
      if (!Number.isInteger(task.roundOrder) || task.roundOrder <= 0) {
        issues.push(`EBB 轮次“${task.topicName}”的轮次编号无效`);
        continue;
      }
      const topicKey = getReviewTopicKey(task);
      const orders = roundOrdersByTopic.get(topicKey) ?? new Set<number>();
      if (orders.has(task.roundOrder)) issues.push(`EBB 主题“${task.topicName}”存在重复轮次编号`);
      orders.add(task.roundOrder);
      roundOrdersByTopic.set(topicKey, orders);
    }
  }

  const reviewIds = new Set(backup.ebb.reviewTasks.map((task) => task.id));
  for (const [date, schedule] of Object.entries(backup.daily.schedules)) {
    if (!isDate(date) || !isRecord(schedule) || !Array.isArray(schedule.items) || !Array.isArray(schedule.blocks)) {
      issues.push(`每日安排 ${date} 格式无效`);
      continue;
    }
    for (const entry of [...schedule.items, ...schedule.blocks]) {
      if (entry.source === 'free') continue;
      const parsed = parseSourceId(entry.sourceId);
      if (!parsed) {
        issues.push(`每日安排 ${date} 包含无效来源`);
      } else if (parsed.source === 'review' && (!parsed.reviewId || !reviewIds.has(parsed.reviewId))) {
        issues.push(`每日安排 ${date} 引用的 EBB 轮次不存在`);
      } else if (parsed.source === 'project') {
        const project = parsed.parentTaskId ? timelineTaskMap.get(parsed.parentTaskId) : undefined;
        const projectBlocks = Array.isArray(project?.blocks) ? project.blocks : [];
        const blockExists = project && (!parsed.blockId || projectBlocks.some((block) => block.id === parsed.blockId));
        if (!blockExists) issues.push(`每日安排 ${date} 引用的项目任务不存在`);
      }
    }
  }

  return {
    backup,
    errors,
    summary: {
      tasks: backup.timeline.tasks.length,
      groups: backup.timeline.groups.length,
      lifeStages: backup.timeline.lifeStages.length,
      lifeMapAreas: activeLifeMapItems(backup.lifeMap.lifeMapAreas).length,
      lifeMapItems: activeLifeMapItems(backup.lifeMap.lifeMapStages).length
        + activeLifeMapItems(backup.lifeMap.lifeMapThemes).length
        + activeLifeMapItems(backup.lifeMap.lifeMapGoals).length
        + activeLifeMapItems(backup.lifeMap.lifeMapSystems).length
        + activeLifeMapItems(backup.lifeMap.lifeMapEvents).length
        + activeLifeMapItems(backup.lifeMap.lifeMapFocuses).length
        + activeLifeMapItems(backup.lifeMap.lifeMapNotes).length
        + activeLifeMapItems(backup.lifeMap.lifeMapReviews).length,
      projectDocuments: backup.timeline.tasks.filter((task) => task.blocks.length > 0).length,
      reviewTasks: backup.ebb.reviewTasks.length,
      dailyDays: Object.keys(backup.daily.schedules).length,
      graphNodes: backup.graph.nodes.length,
      mindMapDocuments: backup.mindMap?.documents.length ?? 0,
      whiteboardDocuments: backup.whiteboards?.boards.length ?? 0,
      dailyReviews: backup.reviews?.reviews.length ?? 0,
      issues: [...new Set(issues)].slice(0, 50),
    },
  };
}

async function hashText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function compressText(value: string): Promise<WorkspaceSnapshotChunk> {
  const raw = new TextEncoder().encode(value);
  if (typeof CompressionStream === 'undefined') {
    return { encoding: 'json', data: value, rawBytes: raw.byteLength, storedBytes: raw.byteLength };
  }
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < compressed.length; offset += 0x8000) {
    binary += String.fromCharCode(...compressed.subarray(offset, offset + 0x8000));
  }
  return { encoding: 'gzip', data: btoa(binary), rawBytes: raw.byteLength, storedBytes: compressed.byteLength };
}

async function decompressChunk(chunk: WorkspaceSnapshotChunk): Promise<string> {
  if (chunk.encoding === 'json') return String(chunk.data);
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器无法解压此快照。');
  const binary = atob(chunk.data);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

function snapshotSections(backup: WorkspaceBackup): Partial<Record<SnapshotSection, unknown>> {
  return {
    header: {
      kind: backup.kind, schemaVersion: backup.schemaVersion, revision: backup.revision,
      exportedAt: backup.exportedAt, deviceId: backup.deviceId,
    },
    timeline: backup.timeline,
    lifeMap: backup.lifeMap,
    ebb: backup.ebb,
    graph: backup.graph,
    daily: backup.daily,
    settings: backup.settings,
    ...(backup.mindMap ? { mindMap: backup.mindMap } : {}),
    ...(backup.whiteboards ? { whiteboards: backup.whiteboards } : {}),
    ...(backup.reviews ? { reviews: backup.reviews } : {}),
  };
}

async function storeSnapshotChunks(backup: WorkspaceBackup): Promise<{ chunks: Partial<Record<SnapshotSection, string>>; storedBytes: number }> {
  const chunks: Partial<Record<SnapshotSection, string>> = {};
  let storedBytes = 0;
  for (const [section, value] of Object.entries(snapshotSections(backup)) as Array<[SnapshotSection, unknown]>) {
    const json = JSON.stringify(value);
    const hash = await hashText(json);
    chunks[section] = hash;
    let chunk = await snapshotChunkStorage.getItem<WorkspaceSnapshotChunk>(hash);
    if (!chunk || typeof chunk.data !== 'string') {
      chunk = await compressText(json);
      await snapshotChunkStorage.setItem(hash, chunk);
    }
    storedBytes += chunk.storedBytes;
  }
  return { chunks, storedBytes };
}

function retainSnapshots(snapshots: WorkspaceSnapshot[]): WorkspaceSnapshot[] {
  const sorted = [...snapshots].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const keep = new Map<string, WorkspaceSnapshot>();
  // The three newest recovery points are always kept as checkpoints.
  sorted.slice(0, 3).forEach((snapshot) => keep.set(snapshot.id, { ...snapshot, isCheckpoint: true }));
  const now = Date.now();
  const recentHours = new Set<string>();
  const daily = new Set<string>();
  const monthly = new Set<string>();
  for (const snapshot of sorted.slice(3)) {
    const ageHours = (now - new Date(snapshot.createdAt).getTime()) / 3_600_000;
    const ageDays = ageHours / 24;
    if (ageHours <= 48) {
      const hour = snapshot.createdAt.slice(0, 13);
      if (recentHours.has(hour)) continue;
      recentHours.add(hour);
      keep.set(snapshot.id, { ...snapshot, isCheckpoint: false });
      continue;
    }
    if (ageDays <= 30) {
      const day = snapshot.createdAt.slice(0, 10);
      if (daily.has(day)) continue;
      daily.add(day);
      keep.set(snapshot.id, { ...snapshot, isCheckpoint: false });
      continue;
    }
    const month = snapshot.createdAt.slice(0, 7);
    if (monthly.has(month)) continue;
    monthly.add(month);
    keep.set(snapshot.id, { ...snapshot, isCheckpoint: false });
  }
  return [...keep.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 48);
}

async function cleanupSnapshotChunks(snapshots: WorkspaceSnapshot[]): Promise<void> {
  const referenced = new Set(snapshots.flatMap((snapshot) => Object.values(snapshot.chunks ?? {})));
  const keys = await snapshotChunkStorage.keys();
  await Promise.all(keys.filter((key) => !referenced.has(String(key))).map((key) => snapshotChunkStorage.removeItem(key)));
}

/** True when the snapshot stores exactly the same content chunks as the given
 * snapshot content (same sections, same hashes). Snapshots without chunks
 * (older formats) are never treated as identical. */
export function sameSnapshotContent(
  snapshot: Pick<WorkspaceSnapshot, 'chunks'>,
  chunks: Partial<Record<SnapshotSection, string>>,
): boolean {
  if (!snapshot.chunks) return false;
  const keys = new Set<SnapshotSection>([
    ...(Object.keys(snapshot.chunks) as SnapshotSection[]),
    ...(Object.keys(chunks) as SnapshotSection[]),
  ]);
  for (const key of keys) {
    // The header records export time, revision and device id, which change on
    // every capture; only content sections determine whether anything changed.
    if (key === 'header') continue;
    if ((snapshot.chunks[key] ?? '') !== (chunks[key] ?? '')) return false;
  }
  return true;
}

async function queueSnapshotOperation<T>(run: () => Promise<T>): Promise<T> {
  const operation = snapshotWriteChain.then(() => withSnapshotStorageLock(run));
  snapshotWriteChain = operation.then(() => undefined, () => undefined);
  return await operation;
}

type WorkspaceSnapshotCreatedListener = (snapshot: WorkspaceSnapshot) => void;
const snapshotCreatedListeners = new Set<WorkspaceSnapshotCreatedListener>();

/** Lets the cloud recovery-point sync queue new local snapshots for upload. */
export function subscribeWorkspaceSnapshotCreation(listener: WorkspaceSnapshotCreatedListener): () => void {
  snapshotCreatedListeners.add(listener);
  return () => { snapshotCreatedListeners.delete(listener); };
}

function notifySnapshotCreated(snapshot: WorkspaceSnapshot): void {
  for (const listener of [...snapshotCreatedListeners]) {
    try { listener(snapshot); } catch (error) { console.warn('[workspace] 恢复点创建回调失败：', error); }
  }
}

async function persistSnapshotLocked(
  stored: { chunks: Partial<Record<SnapshotSection, string>>; storedBytes: number },
  reason: string,
  owner: string | undefined,
): Promise<WorkspaceSnapshot> {
  const snapshot: WorkspaceSnapshot = {
    id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `snapshot-${Date.now()}`,
    createdAt: new Date().toISOString(), reason, format: 2,
    chunks: stored.chunks, storedBytes: stored.storedBytes, owner,
  };
  const previous = await listLocalSnapshots();
  const next = [
    ...retainSnapshots([snapshot, ...previous.filter((item) => item.owner === owner && (!item.mirrored || item.localOriginal))]),
    ...previous.filter((item) => item.owner !== owner || (item.mirrored && !item.localOriginal)),
  ];
  await snapshotStorage.setItem('items', next);
  await cleanupSnapshotChunks(next);
  const saved = next.find((item) => item.id === snapshot.id) ?? snapshot;
  notifySnapshotCreated(saved);
  return saved;
}

export async function createWorkspaceSnapshot(
  backup: WorkspaceBackup,
  reason: string,
  context = { owner: getWorkspaceSnapshotOwner() },
): Promise<WorkspaceSnapshot> {
  return await queueSnapshotOperation(async () => {
    const stored = await storeSnapshotChunks(backup);
    return await persistSnapshotLocked(stored, reason, context.owner);
  });
}

export async function createLocalSnapshot(reason: string): Promise<WorkspaceSnapshot> {
  const owner = getWorkspaceSnapshotOwner();
  return await createWorkspaceSnapshot(await createWorkspaceBackupWithMindMap(), reason, { owner });
}

/**
 * Creates an automatic recovery point only when the workspace differs from the
 * newest stored recovery point. Returns null when the content is unchanged, so
 * idle periods no longer add duplicate recovery points.
 */
export async function createAutoRecoveryPoint(): Promise<WorkspaceSnapshot | null> {
  const owner = getWorkspaceSnapshotOwner();
  const backup = await createWorkspaceBackupWithMindMap();
  return await queueSnapshotOperation(async () => {
    const stored = await storeSnapshotChunks(backup);
    const existing = await listLocalSnapshots();
    const newest = existing.filter((item) => item.owner === owner && (!item.mirrored || item.localOriginal))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    if (newest && sameSnapshotContent(newest, stored.chunks)) {
      await cleanupSnapshotChunks(existing);
      return null;
    }
    return await persistSnapshotLocked(stored, '自动恢复点', owner);
  });
}

export async function listLocalSnapshots(): Promise<WorkspaceSnapshot[]> {
  const value = await snapshotStorage.getItem<WorkspaceSnapshot[]>('items');
  return Array.isArray(value) ? value : [];
}

export async function getLocalSnapshot(id: string): Promise<WorkspaceSnapshot | null> {
  const items = await listLocalSnapshots();
  return items.find((item) => item.id === id) ?? null;
}

/** Reads the compressed section chunks referenced by a snapshot so they can be uploaded. */
export async function loadSnapshotChunkPayload(
  snapshot: WorkspaceSnapshot,
): Promise<Record<string, WorkspaceSnapshotChunk>> {
  const payload: Record<string, WorkspaceSnapshotChunk> = {};
  for (const hash of new Set(Object.values(snapshot.chunks ?? {}))) {
    if (typeof hash !== 'string' || !hash) continue;
    const chunk = await snapshotChunkStorage.getItem<WorkspaceSnapshotChunk>(hash);
    if (!chunk || typeof chunk.data !== 'string') throw new Error('快照数据块缺失。');
    payload[hash] = chunk;
  }
  return payload;
}

/** Stores a cloud recovery point in the local cache without running local retention. */
export async function cacheCloudSnapshot(
  snapshot: WorkspaceSnapshot,
  chunks: Record<string, WorkspaceSnapshotChunk>,
): Promise<void> {
  await queueSnapshotOperation(async () => {
    for (const [hash, chunk] of Object.entries(chunks)) {
      if (!hash || typeof chunk?.data !== 'string') continue;
      const existing = await snapshotChunkStorage.getItem<WorkspaceSnapshotChunk>(hash);
      if (!existing) await snapshotChunkStorage.setItem(hash, chunk);
    }
    const items = await listLocalSnapshots();
    const next = [
      { ...snapshot, mirrored: true },
      ...items.filter((item) => item.id !== snapshot.id || item.owner !== snapshot.owner),
    ].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    await snapshotStorage.setItem('items', next);
    await cleanupSnapshotChunks(next);
  });
}

export async function markLocalSnapshotMirrored(id: string, owner?: string): Promise<void> {
  await queueSnapshotOperation(async () => {
    const items = await listLocalSnapshots();
    let changed = false;
    const next = items.map((item) => {
      if (item.id !== id || item.owner !== owner || item.mirrored) return item;
      changed = true;
      return { ...item, mirrored: true, localOriginal: true };
    });
    if (changed) await snapshotStorage.setItem('items', next);
  });
}

export async function removeLocalSnapshot(id: string, owner = getWorkspaceSnapshotOwner()): Promise<void> {
  await queueSnapshotOperation(async () => {
    const items = await listLocalSnapshots();
    const next = items.filter((item) => item.id !== id || item.owner !== owner);
    if (next.length === items.length) return;
    await snapshotStorage.setItem('items', next);
    await cleanupSnapshotChunks(next);
  });
}

/** Drops cached cloud copies that are no longer listed by the cloud. */
export async function pruneMirroredSnapshots(cloudIds: Set<string>, owner?: string): Promise<void> {
  await queueSnapshotOperation(async () => {
    const items = await listLocalSnapshots();
    const next = items.filter((item) => item.owner !== owner || !item.mirrored || item.localOriginal || cloudIds.has(item.id));
    if (next.length === items.length) return;
    await snapshotStorage.setItem('items', next);
    await cleanupSnapshotChunks(next);
  });
}

export async function clearRetiredFocusSnapshotData(): Promise<void> {
  const snapshots = await listLocalSnapshots();
  const next = snapshots.map((snapshot) => {
    const copy = deepClone(snapshot) as WorkspaceSnapshot & { backup?: Record<string, unknown> };
    if (copy.backup) delete copy.backup.focus;
    const legacyChunks = copy.chunks as Record<string, string> | undefined;
    if (legacyChunks?.focus) {
      const chunks = { ...legacyChunks };
      delete chunks.focus;
      copy.chunks = chunks;
    }
    return copy;
  });
  await snapshotStorage.setItem('items', next);
  await cleanupSnapshotChunks(next);
}

export async function materializeWorkspaceSnapshot(
  snapshot: WorkspaceSnapshot,
  providedChunks?: Record<string, WorkspaceSnapshotChunk>,
): Promise<WorkspaceBackup> {
  if (snapshot.backup) return deepClone(snapshot.backup);
  if (snapshot.format !== 2 || !snapshot.chunks) throw new Error('快照格式不完整。');
  const values = {} as Record<SnapshotSection, unknown>;
  for (const [section, hash] of Object.entries(snapshot.chunks) as Array<[SnapshotSection, string]>) {
    const chunk = providedChunks?.[hash] ?? await snapshotChunkStorage.getItem<WorkspaceSnapshotChunk>(hash);
    if (!chunk) throw new Error(`快照数据块缺失：${section}`);
    values[section] = JSON.parse(await decompressChunk(chunk));
  }
  const header = values.header as Pick<WorkspaceBackup, 'kind' | 'schemaVersion' | 'revision' | 'exportedAt' | 'deviceId'>;
  return {
    ...header,
    timeline: values.timeline as WorkspaceBackup['timeline'],
    lifeMap: normalizeLifeMapData(values.lifeMap),
    ebb: values.ebb as WorkspaceBackup['ebb'],
    graph: values.graph as WorkspaceBackup['graph'],
    daily: values.daily as WorkspaceBackup['daily'],
    settings: values.settings as WorkspaceBackup['settings'],
    ...(values.mindMap ? { mindMap: values.mindMap as WorkspaceBackup['mindMap'] } : {}),
    ...(values.whiteboards ? { whiteboards: values.whiteboards as WhiteboardBackup } : {}),
    ...(values.reviews ? { reviews: values.reviews as WorkspaceBackup['reviews'] } : {}),
  };
}

export async function restoreLocalSnapshot(snapshot: WorkspaceSnapshot): Promise<void> {
  await restoreWorkspaceBackup(await materializeWorkspaceSnapshot(snapshot));
}

export async function getSnapshotStorageStats(): Promise<SnapshotStorageStats> {
  const snapshots = await listLocalSnapshots();
  const keys = await snapshotChunkStorage.keys();
  let snapshotBytes = 0;
  for (const key of keys) snapshotBytes += (await snapshotChunkStorage.getItem<WorkspaceSnapshotChunk>(key))?.storedBytes ?? 0;
  const estimate = await navigator.storage?.estimate?.();
  return {
    snapshotCount: snapshots.length, chunkCount: keys.length, snapshotBytes,
    browserUsage: estimate?.usage, browserQuota: estimate?.quota,
  };
}

export async function createWorkspaceBackupWithMindMap(options: { includeWhiteboards?: boolean } = {}): Promise<WorkspaceBackup> {
  const backup = createWorkspaceBackup();
  backup.mindMap = await mindMapRepository.exportBundle();
  backup.reviews = await exportReviewBackup();
  const whiteboards = options.includeWhiteboards === false ? undefined : await exportWhiteboardBackup();
  if (whiteboards) backup.whiteboards = whiteboards;
  return backup;
}

export async function restoreWorkspaceBackup(
  backup: WorkspaceBackup,
  options: { suppressSyncJournal?: boolean; origin?: WorkspaceMutationOrigin } = {},
): Promise<void> {
  const dailyErrors = Object.entries(backup.daily.schedules).flatMap(([date, schedule]) => dailyPlacementErrors(date, schedule));
  if (dailyErrors.length) throw new Error(dailyErrors.join('\n'));
  const before = await createWorkspaceBackupWithMindMap();
  await createWorkspaceSnapshot(before, '恢复完整工作区前');
  const preferencesKey = 'smart-timeline-view-preferences-v2';
  const previousPreferences = localStorage.getItem(preferencesKey);
  const apply = async (source: WorkspaceBackup) => {
    const safe = deepClone(source);
    const origin = options.origin ?? (options.suppressSyncJournal ? 'remote-hydration' : 'restore');
    runWorkspaceMutationWithOrigin(origin, () => {
      useTimelineStore.getState().replaceData(safe.timeline);
      useLifeMapStore.getState().replaceLifeMapData(safe.lifeMap);
      useEbbStore.getState().replaceEbbData(safe.ebb);
      useGraphStore.getState().replaceGraphData(safe.graph);
      useDailyScheduleStore.getState().replaceSchedules(safe.daily.schedules);
    });
    await Promise.all([
      persistTimelineData({
        tasks: useTimelineStore.getState().tasks,
        groups: useTimelineStore.getState().groups,
        notes: useTimelineStore.getState().notes,
        milestones: useTimelineStore.getState().milestones,
        lifeStages: useTimelineStore.getState().lifeStages,
      }),
      persistLifeMapData(normalizeLifeMapData(useLifeMapStore.getState())),
      persistEbbData({
        reviewTasks: useEbbStore.getState().reviewTasks,
        inboxItems: useEbbStore.getState().inboxItems,
        outlineNodes: useEbbStore.getState().outlineNodes,
        ebbSettings: useEbbStore.getState().ebbSettings,
      }),
      persistGraphData({ nodes: useGraphStore.getState().nodes }),
      persistDailySchedules(useDailyScheduleStore.getState().schedules),
    ]);
  };
  let rollbackReviews: (() => Promise<void>) | undefined;
  try {
    await apply(backup);
    if (backup.settings?.timelineViewPreferences !== undefined) {
      localStorage.setItem(preferencesKey, JSON.stringify(backup.settings.timelineViewPreferences));
    }
    if (backup.mindMap) {
      await mindMapRepository.replaceFromBundle(backup.mindMap);
    }
    if (backup.reviews) rollbackReviews = await restoreReviewBackup(backup.reviews);
    if (backup.whiteboards) await restoreWhiteboardBackup(backup.whiteboards);
  } catch (error) {
    try {
      const results = await Promise.allSettled([
        apply(before),
        rollbackReviews?.(),
        backup.mindMap && before.mindMap
          ? mindMapRepository.replaceFromBundle(before.mindMap)
          : undefined,
      ]);
      if (results.some((result) => result.status === 'rejected')) {
        throw new Error('恢复失败，且自动回滚未全部完成。恢复前的内容已存为本地快照。');
      }
    } finally {
      if (previousPreferences === null) localStorage.removeItem(preferencesKey);
      else localStorage.setItem(preferencesKey, previousPreferences);
    }
    throw error;
  }
  localStorage.setItem('smart-line-workspace-revision', String(Math.max(currentRevision(), backup.revision)));
}

/** Downloads an already-built backup as a JSON file. */
export function downloadWorkspaceBackupValue(backup: WorkspaceBackup): void {
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  const timestamp = backup.exportedAt.replace(/[:.]/g, '-');
  anchor.download = `smart-line-workspace-${backup.deviceId.slice(0, 8)}-${timestamp}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function downloadWorkspaceBackup(): Promise<void> {
  downloadWorkspaceBackupValue(await createWorkspaceBackupWithMindMap());
}

let revisionTimer: ReturnType<typeof setTimeout> | null = null;
function markWorkspaceChanged() {
  if (revisionTimer) clearTimeout(revisionTimer);
  revisionTimer = setTimeout(() => {
    localStorage.setItem('smart-line-workspace-revision', String(Date.now()));
  }, 300);
}
useTimelineStore.subscribe((state, previous) => {
  if (state.tasks !== previous.tasks || state.groups !== previous.groups || state.notes !== previous.notes
    || state.milestones !== previous.milestones || state.lifeStages !== previous.lifeStages) markWorkspaceChanged();
});
useLifeMapStore.subscribe((state, previous) => {
  if (LIFE_MAP_FIELDS.some((field) => state[field] !== previous[field])) markWorkspaceChanged();
});
useEbbStore.subscribe((state, previous) => {
  if (state.reviewTasks !== previous.reviewTasks || state.inboxItems !== previous.inboxItems || state.outlineNodes !== previous.outlineNodes || state.ebbSettings !== previous.ebbSettings) markWorkspaceChanged();
});
useGraphStore.subscribe((state, previous) => { if (state.nodes !== previous.nodes) markWorkspaceChanged(); });
useDailyScheduleStore.subscribe((state, previous) => { if (state.schedules !== previous.schedules) markWorkspaceChanged(); });
