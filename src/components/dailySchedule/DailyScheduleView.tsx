// ============================================================
// 每日任务安排页面 - 主视图
// 事件、时段安排与任务池按可用空间布局
// 固定使用上午、下午、晚上三个时段进行安排
// ============================================================

import React, { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import '@/styles/daily-schedule.css';
import '@/styles/daily-review.css';
import '@/styles/daily-planner.css';
import { addDays, formatDate, getDayOfWeek } from '@/utils/dateSafe';
import { projectTasksForDate, reviewTasksForDate } from '@/domain/dailyTaskProjection';
import {
  DragDropContext,
  type DragUpdate,
  type DropResult,
} from '@hello-pangea/dnd';
import {
  ArrowLeft,
  CalendarCheck2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  PanelLeftOpen,
  RotateCcw,
  Settings2,
  Wand2,
  X,
} from 'lucide-react';
import { useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import {
  getQuantityCompleted,
  getQuantityDailySuggestion,
  getQuantityDailyStatus,
  getQuantityRecords,
  getQuantityTotal,
  getQuantityUnit,
  getTaskEstimatedMinutes,
  getValidGraphNodeIds,
  isQuantityTask,
} from '@/utils/blocks';
import { useGraphStore } from '@/graph/store';
import { useShallow } from 'zustand/react/shallow';
import { getReviewTopicKey, computeRounds } from '@/ebb/scheduler';
import { getReviewRoundDuration } from '@/ebb/duration';
import { buildRootNodeMap, getReviewCategoryColor, resolveReviewCategory } from '@/ebb/category';
import { useDailyScheduleStore, EMPTY_DAY_SCHEDULE } from './store';
import { getProjectBlockSourceId, getReviewSourceId } from './sourceIds';
import QuantityProgressDialog from './QuantityProgressDialog';
import {
  DEFAULT_TIME_SLOT_CONFIGS,
  normalizeTimeSlotConfigs,
  type TimeSlot,
  type TaskSource,
  type ScheduledItem,
  type TimeSlotConfig,
} from './types';
import type { Milestone, SmartTaskBlock } from '@/types';
import { useSmartTaskTodos } from '@/hooks/useSmartTaskTodos';
import { convertBlocksToItems, parseSourceId, preciseMinutesInSlot, timeToMinutes } from './conversion';
import { planAutoSchedule } from './autoSchedule';
import { useTaskCompletionStatus } from './useTaskCompletionStatus';
import { openProjectTaskModal } from '@/components/smartBlock/projectTaskModal';
import SyncStatusIndicator from '@/components/SyncStatusIndicator';
import {
  resolveProjectAppearance,
} from './projectAppearance';
import { recordOperation, useOperationHistory } from '@/services/operationHistory';
import { removeQuantityProgress } from '@/services/projectTaskCommands';
import { requestProjectTaskCompletion, requestQuantityProgress } from '@/services/projectTaskCompletion';
import { returnProjectTaskToBacklog, scheduleBacklogTaskToDate, scheduleBacklogTaskToSlot } from '@/services/backlogCommands';
import { collectBacklogTasks, type BacklogTask } from '@/domain/taskBacklog';
import { requestConfirmation } from '@/services/confirmation';
import { requestManualReviewToggle } from '@/services/reviewCompletionCommands';
import DailySlotSection, { type PlanningSlotItem } from './DailySlotSection';
import DailyTaskPool, { type CompletedDailyPoolItem, type DailyPoolItem } from './DailyTaskPool';
import TimeSlotIcon from './TimeSlotIcon';
import PlanningColumnResize from './PlanningColumnResize';
import { usePlanningPosition } from './usePlanningPosition';
import { getUniqueTasks } from '@/store/timelineData';
import {
  DROPPABLE_POOL,
  DROPPABLE_BACKLOG,
  DROPPABLE_REVIEW_POOL,
  DROPPABLE_VOCABULARY_POOL,
  isTaskPoolDroppable,
} from './dndIds';
import DailyReviewPlanner from '@/ebb/components/DailyReviewPlanner';
import WorkspaceHeader from '@/components/WorkspaceHeader';
import {
  openKnowledgeNode,
  openParentProject,
  openProjectDocument,
  openReviewPlan,
  openWeekPosition,
  returnToWeek,
  type WeekMatrixContext,
} from '@/services/actionBridge';
import ReviewView from '@/review/components/ReviewView';
import DailyAgenda from '@/components/home/DailyAgenda';
import { usePlanningClock } from '@/components/home/useHomeAgenda';
import type { DailyNavigationRequest } from '@/services/actionBridge';

const formatPlanningMinutes = (minutes: number): string => {
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
};

const timeSlotLabel = (slot: TimeSlot): string => (
  slot === 'morning' ? '上午' : slot === 'afternoon' ? '下午' : '晚上'
);

const REVIEW_ADJUSTMENT_INTENT_KEY = 'smart-line-review-adjustment-intent';
const POOL_RAIL_MIN_WIDTH = 760;
const COMPACT_EVENT_RAIL_WIDTH = 824;
const FULL_EVENT_RAIL_WIDTH = 1100;
const DEFAULT_EVENT_WIDTH = 248;
const DEFAULT_POOL_WIDTH = 302;
const COLUMN_PREFERENCES = 'smartline-planner-columns';
const MIN_EVENTS = 172;
const MIN_POOL = 224;
const COLLAPSED_WIDTH = 42;
const COLUMN_SPACING = 24;
const DAY_NAMES = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function readPlannerColumns(): { event: number; pool: number; eventsCollapsed: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem(COLUMN_PREFERENCES) ?? '{}');
    return {
      event: Number.isFinite(saved?.event) ? saved.event : DEFAULT_EVENT_WIDTH,
      pool: Number.isFinite(saved?.pool) ? saved.pool : DEFAULT_POOL_WIDTH,
      eventsCollapsed: saved?.eventsCollapsed === true,
    };
  } catch {
    return { event: DEFAULT_EVENT_WIDTH, pool: DEFAULT_POOL_WIDTH, eventsCollapsed: false };
  }
}

// ── 主组件 ───────────────────────────────────────────────────

interface DailyScheduleViewProps {
  active: boolean;
  selectedDate: string;
  today: string;
  onSelectDate: (date: string, eventId?: string) => void;
  navigation?: DailyNavigationRequest | null;
  weekReturnContext?: WeekMatrixContext | null;
  onEditMilestone: (milestone: Milestone) => void;
}

const DailyScheduleView: React.FC<DailyScheduleViewProps> = ({
  active, selectedDate, today, onSelectDate, navigation, weekReturnContext, onEditMilestone,
}) => {
  const dragging = useRef(false);
  const [dropPreview, setDropPreview] = useState<Pick<DragUpdate, 'source' | 'destination'> | null>(null);
  const currentClock = usePlanningClock(active && selectedDate === today);
  const clock = selectedDate === today ? currentClock : undefined;
  const currentMinute = timeToMinutes(clock);
  const [showCompletedPool, setShowCompletedPool] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [backlogFeedback, setBacklogFeedback] = useState<{ text: string; operationId?: string } | null>(null);
  const undoOperation = useOperationHistory((state) => state.undo);
  const [progressTask, setProgressTask] = useState<{ taskId: string; block: SmartTaskBlock } | null>(null);
  const [dailyPlanOpen, setDailyPlanOpen] = useState(false);
  const [dailyPlanFeedback, setDailyPlanFeedback] = useState<string | null>(null);
  const [poolRailOpen, setPoolRailOpen] = useState(true);
  const [poolDrawerOpen, setPoolDrawerOpen] = useState(false);
  const [poolSearchRequest, setPoolSearchRequest] = useState(0);
  const scheduleBodyRef = useRef<HTMLDivElement>(null);
  const slotScrollRef = useRef<HTMLDivElement>(null);
  const [bodyWidth, setBodyWidth] = useState(0);
  const [columns, setColumns] = useState(readPlannerColumns);
  const [eventRail, setEventRail] = useState<HTMLDivElement | null>(null);
  const [reviewDate, setReviewDate] = useState<string | null>(null);
  const eventLayout = bodyWidth >= FULL_EVENT_RAIL_WIDTH ? 'full' : bodyWidth >= COMPACT_EVENT_RAIL_WIDTH ? 'compact' : 'drawer';
  const poolInDrawer = bodyWidth < POOL_RAIL_MIN_WIDTH;
  const poolOpen = poolInDrawer ? poolDrawerOpen : poolRailOpen;
  const showEventRail = eventLayout !== 'drawer' && !columns.eventsCollapsed;
  const focusEventsToggle = useRef(false);

  useEffect(() => {
    try { localStorage.setItem(COLUMN_PREFERENCES, JSON.stringify(columns)); } catch { /* optional preference */ }
  }, [columns]);

  const measurePlanningWidth = useCallback(() => {
    const width = scheduleBodyRef.current?.clientWidth ?? 0;
    if (!width || dragging.current) return;
    setBodyWidth(width);
  }, []);

  const setPoolOpen = useCallback((open: boolean) => {
    if (poolInDrawer) setPoolDrawerOpen(open);
    else setPoolRailOpen(open);
  }, [poolInDrawer]);

  useLayoutEffect(() => {
    if (!focusEventsToggle.current) return;
    const target = scheduleBodyRef.current?.querySelector<HTMLButtonElement>(
      columns.eventsCollapsed ? '.ds-event-expand' : '[aria-label="收起事件栏"]',
    );
    if (target) {
      focusEventsToggle.current = false;
      target.focus();
    }
  }, [columns.eventsCollapsed, eventRail]);

  const toggleEventRail = (eventsCollapsed: boolean) => {
    focusEventsToggle.current = true;
    setColumns((current) => ({ ...current, eventsCollapsed }));
  };

  const openReviewAdjustmentDetails = useCallback(() => {
    try { sessionStorage.setItem(REVIEW_ADJUSTMENT_INTENT_KEY, 'daily-plan'); } catch { /* optional storage */ }
    window.dispatchEvent(new CustomEvent('tl-navigate', { detail: { view: 'ebb' } }));
  }, []);

  useEffect(() => {
    if (!poolInDrawer) setPoolDrawerOpen(false);
  }, [poolInDrawer]);

  useEffect(() => {
    if (!active || !reviewDate) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setReviewDate(null); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [active, reviewDate]);

  useEffect(() => {
    setPoolRailOpen(true);
    setPoolDrawerOpen(false);
  }, [selectedDate]);

  useEffect(() => {
    if (navigation?.panel === 'review') setReviewDate(navigation.date);
  }, [navigation]);

  // P1 D-8/D-9：键盘快捷键 — J/K 切日期，T 回到今天，[ / ] 前后一天
  useEffect(() => {
    if (!active) return;
    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };
    const handler = (event: KeyboardEvent) => {
      // F-4 修复：忽略 IME 组合输入状态（中文拼音/日文 IME 等），防止在输入中途
      // 误触发日期快捷键；另外 keyCode 229 是 composition 的兜底标志。
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || dragging.current) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      if (event.key === 'j' || event.key === 'J' || event.key === ']' || event.key === 'ArrowRight') {
        event.preventDefault();
        onSelectDate(addDays(selectedDate, 1));
      } else if (event.key === 'k' || event.key === 'K' || event.key === '[' || event.key === 'ArrowLeft') {
        event.preventDefault();
        onSelectDate(addDays(selectedDate, -1));
      } else if (event.key === 't' || event.key === 'T') {
        event.preventDefault();
        onSelectDate(today);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [active, selectedDate, today, onSelectDate]);

  const openProjectTaskFromSource = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    if (parsed?.source === 'project' && parsed.blockId) {
      openProjectTaskModal(parsed.parentTaskId, parsed.blockId, { source: 'daily-schedule', sourceDate: selectedDate });
    }
  }, [selectedDate]);

  const openParentProjectFromSource = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    if (parsed?.source === 'project') openParentProject(parsed.parentTaskId);
  }, []);

  const openProjectDocumentFromSource = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    if (parsed?.source === 'project' && parsed.blockId) {
      openProjectDocument(parsed.parentTaskId, parsed.blockId);
    }
  }, []);

  const openWeekPositionFromSource = useCallback((sourceId: string) => {
    if (parseSourceId(sourceId)?.source === 'project') openWeekPosition(selectedDate);
  }, [selectedDate]);

  const { tasks: rawTlTasks, groups: rawTlGroups } = useTimelineStore(
    useShallow((s) => ({ tasks: s.tasks, groups: s.groups })),
  );
  const {
    reviewTasks: rawEbbReviewTasks,
    ebbSettings: ebbSettingsData,
    applyDailyReviewPlan,
    updateSettings: updateEbbSettings,
  } = useEbbStore(
    useShallow((s) => ({
      reviewTasks: s.reviewTasks,
      ebbSettings: s.ebbSettings,
      applyDailyReviewPlan: s.applyDailyReviewPlan,
      updateSettings: s.updateSettings,
    })),
  );

  const graphNodes = useGraphStore((state) => state.nodes);
  const ebbRootByNodeId = useMemo(() => buildRootNodeMap(graphNodes), [graphNodes]);

  // 过滤冷数据（已归档节点关联的任务/块）
  const archivedNodeIds = useMemo(() => new Set(graphNodes.filter(n => n.isArchived).map(n => n.id)), [graphNodes]);

  const ebbReviewTasks = useMemo(() => {
    return rawEbbReviewTasks.filter(t => {
      if (t.isArchived) return false;
      return !t.graphNodeId || !archivedNodeIds.has(t.graphNodeId);
    });
  }, [rawEbbReviewTasks, archivedNodeIds]);

  const openKnowledgeNodeFromReview = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    const nodeId = parsed?.source === 'review'
      ? ebbReviewTasks.find((task) => task.id === parsed.reviewId)?.graphNodeId
      : undefined;
    if (nodeId) openKnowledgeNode(nodeId);
    else setOperationError('该复习任务尚未关联知识节点。');
  }, [ebbReviewTasks]);

  const openReviewPlanFromSource = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    if (parsed?.source === 'review') openReviewPlan(parsed.reviewId);
  }, []);

  const tlTasks = useMemo(() => {
    return getUniqueTasks(rawTlTasks, rawTlGroups).map(task => ({
      ...task,
      blocks: task.blocks?.filter(b => {
        if (b.type === 'smart-task') {
          if (b.header.isArchived) return false;
          const ids = getValidGraphNodeIds(b.header);
          return !ids.some(id => archivedNodeIds.has(id));
        }
        return true;
      }) ?? []
    }));
  }, [rawTlTasks, rawTlGroups, archivedNodeIds]);

  const projectSourceById = useMemo(() => {
    const map = new Map<string, { taskId: string; task: (typeof tlTasks)[number]; block: SmartTaskBlock }>();
    for (const task of tlTasks) {
      for (const block of task.blocks ?? []) {
        if (block.type === 'smart-task') map.set(getProjectBlockSourceId(task.id, block.id), { taskId: task.id, task, block });
      }
    }
    return map;
  }, [tlTasks]);
  const backlogTasks = useMemo(() => collectBacklogTasks(tlTasks, rawTlGroups), [rawTlGroups, tlTasks]);
  const ebbReviewById = useMemo(() => new Map(ebbReviewTasks.map((task) => [task.id, task])), [ebbReviewTasks]);

  const { checkIsCompleted } = useTaskCompletionStatus();
  const getProjectBlockFromSource = useCallback(
    (sourceId: string) => projectSourceById.get(sourceId) ?? null,
    [projectSourceById],
  );

  const isQuantitySource = useCallback(
    (sourceId: string) => isQuantityTask(getProjectBlockFromSource(sourceId)?.block.header),
    [getProjectBlockFromSource],
  );

  const scheduleBacklogToDate = useCallback((task: BacklogTask, date: string): boolean => {
    const result = scheduleBacklogTaskToDate(task, date);
    if ('error' in result) {
      setOperationError(result.error);
      return false;
    }
    setOperationError(null);
    return true;
  }, []);

  const openBacklogTask = useCallback((task: BacklogTask) => {
    openProjectTaskModal(task.taskId, task.blockId, { source: 'daily-schedule', sourceDate: selectedDate });
  }, [selectedDate]);
  const {
    isHydrated,
    hydrateStore,
    addScheduledItem,
    reorderScheduledItems,
    moveScheduledItem,
    removeScheduledItem,
    removeTimeBlock,
    updateScheduledItem,
    updateTimeBlock,
  } = useDailyScheduleStore(
    useShallow((s) => ({
      isHydrated: s.isHydrated,
      hydrateStore: s.hydrateStore,
      addScheduledItem: s.addScheduledItem,
      reorderScheduledItems: s.reorderScheduledItems,
      moveScheduledItem: s.moveScheduledItem,
      removeScheduledItem: s.removeScheduledItem,
      removeTimeBlock: s.removeTimeBlock,
      updateScheduledItem: s.updateScheduledItem,
      updateTimeBlock: s.updateTimeBlock,
    })),
  );

  const scheduleForDate = useDailyScheduleStore((s) => s.schedules[selectedDate]);
  const daySchedule = scheduleForDate ?? EMPTY_DAY_SCHEDULE;

  // 时间段配置作为全局工作区设置保存在 ebbSettings 中，因此会随统一工作区跨设备同步。
  const slotConfigs = useMemo(
    () => normalizeTimeSlotConfigs(ebbSettingsData.dailyTimeSlots),
    [ebbSettingsData.dailyTimeSlots],
  );
  const setSlotConfigs = useCallback((configs: TimeSlotConfig[]) => {
    updateEbbSettings({ dailyTimeSlots: normalizeTimeSlotConfigs(configs) });
  }, [updateEbbSettings]);
  const updateSlotConfig = useCallback((slot: TimeSlot, patch: Partial<TimeSlotConfig>) => {
    setSlotConfigs(slotConfigs.map((config) => config.slot === slot ? { ...config, ...patch } : config));
  }, [setSlotConfigs, slotConfigs]);
  const slotSettingsAreDefault = useMemo(
    () => slotConfigs.every((config, index) => {
      const fallback = DEFAULT_TIME_SLOT_CONFIGS[index];
      return config.startHour === fallback.startHour
        && config.endHour === fallback.endHour
        && config.availableMinutes === fallback.availableMinutes;
    }),
    [slotConfigs],
  );
  const totalNaturalMinutes = useMemo(
    () => slotConfigs.reduce((sum, config) => sum + (config.endHour - config.startHour) * 60, 0),
    [slotConfigs],
  );
  const totalAvailableMinutes = useMemo(
    () => slotConfigs.reduce((sum, config) => sum + config.availableMinutes, 0),
    [slotConfigs],
  );
  const [showSlotSettings, setShowSlotSettings] = useState(false);

  // 筛选/排序
  const [filterSource, setFilterSource] = useState<'all' | 'project' | 'review' | 'quantity'>('all');

  // ── 添加自由占位符 ───────────────────────────────────────
  const [addingFreeSlot, setAddingFreeSlot] = useState<TimeSlot | null>(null);
  const [freeItemName, setFreeItemName] = useState('');
  const [freeItemDuration, setFreeItemDuration] = useState(30);
  const freeInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (addingFreeSlot && freeInputRef.current) {
      freeInputRef.current.focus();
    }
  }, [addingFreeSlot]);

  const isCancelingFreeRef = useRef(false);

  const handleAddFreeSubmit = useCallback((slot: TimeSlot) => {
    if (isCancelingFreeRef.current) {
      isCancelingFreeRef.current = false;
      return;
    }
    setFreeItemName((currentName) => {
      const trimmed = currentName.trim();
      if (trimmed) {
        addScheduledItem(selectedDate, {
          sourceId: `free-${Date.now().toString(36)}`,
          name: trimmed,
          source: 'free',
          timeSlot: slot,
          completed: false,
          duration: freeItemDuration,
        });
      }
      return '';
    });
    setAddingFreeSlot(null);
    setFreeItemDuration(30);
  }, [selectedDate, addScheduledItem, freeItemDuration]);

  // ── 获取指定日期的项目任务 ─────────────────────────────
  const allSmartTaskTodos = useSmartTaskTodos(tlTasks, rawTlGroups);
  // 数据来源已统一为 SmartTaskBlock，不再走 markdown 待办
  const mergedTodos = allSmartTaskTodos;

  const projectProjection = useMemo(
    () => projectTasksForDate(mergedTodos, selectedDate),
    [mergedTodos, selectedDate],
  );
  const todayProjectTasks = projectProjection.pending;
  const completedProjectTasks = projectProjection.completed;

  // ── 获取今日复习任务 ─────────────────────────────────────
  const reviewProjection = useMemo(
    () => reviewTasksForDate(ebbReviewTasks, selectedDate, today),
    [ebbReviewTasks, selectedDate, today],
  );
  const todayReviewTasks = reviewProjection.pending;
  const completedReviewTasks = reviewProjection.completed;

  // ── 判断是否未绑定节点 ──────────────────────────────────
  const checkIsUnlinkedTask = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    if (!parsed) return false;

    if (parsed.source === 'review') {
      const reviewTask = ebbReviewById.get(parsed.reviewId);
      return reviewTask ? !reviewTask.graphNodeId : false;
    }
    
    if (parsed.source === 'project') {
      const block = getProjectBlockFromSource(sourceId)?.block;
      if (block) return getValidGraphNodeIds(block.header).length === 0;
    }
    return false;
  }, [ebbReviewById, getProjectBlockFromSource]);

  // ── 判断是否已绑定节点 ──────────────────────────────────
  const checkIsLinkedTask = useCallback((sourceId: string) => {
    const parsed = parseSourceId(sourceId);
    if (!parsed) return false;

    if (parsed.source === 'review') {
      const reviewTask = ebbReviewById.get(parsed.reviewId);
      return reviewTask ? !!reviewTask.graphNodeId : false;
    }
    
    if (parsed.source === 'project') {
      const block = getProjectBlockFromSource(sourceId)?.block;
      if (block) return getValidGraphNodeIds(block.header).length > 0;
    }
    return false;
  }, [ebbReviewById, getProjectBlockFromSource]);

  // ── 已安排的 sourceId 集合（items + blocks 合并） ────────
  const scheduledSourceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of daySchedule.items) ids.add(item.sourceId);
    for (const block of daySchedule.blocks ?? []) ids.add(block.sourceId);
    return ids;
  }, [daySchedule.items, daySchedule.blocks]);

  const allCompletedPoolItems = useMemo(() => {
    const items: CompletedDailyPoolItem[] = [];
    for (const todo of completedProjectTasks) {
      if (!todo._blockId) continue;
      const sourceId = getProjectBlockSourceId(todo.parentTaskId, todo._blockId);
      if (scheduledSourceIds.has(sourceId)) continue;
      const projectSource = getProjectBlockFromSource(sourceId);
      const quantityHeader = projectSource && isQuantityTask(projectSource.block.header) ? projectSource.block.header : undefined;
      const quantityCompleted = quantityHeader ? getQuantityCompleted(quantityHeader) : 0;
      const quantityTotal = quantityHeader ? getQuantityTotal(quantityHeader) : 0;
      const quantityUnit = quantityHeader ? getQuantityUnit(quantityHeader) : '';
      const quantityRecord = quantityHeader ? getQuantityRecords(quantityHeader)[selectedDate] : undefined;
      items.push({
        id: `completed-project-${todo.id}`,
        name: todo.text,
        source: 'project',
        sourceId,
        taskKind: todo._taskKind,
        detail: quantityHeader
          ? `今日完成 ${quantityRecord ?? 0} ${quantityUnit} · 总进度 ${quantityCompleted}/${quantityTotal} ${quantityUnit} · 剩余 ${Math.max(0, quantityTotal - quantityCompleted)} ${quantityUnit}`
          : todo.parentTaskTitle,
        color: todo.parentTaskColor,
        categoryColor: todo._tagColor,
      });
    }
    for (const task of completedReviewTasks) {
      const sourceId = getReviewSourceId(task.id);
      if (scheduledSourceIds.has(sourceId)) continue;
      items.push({
        id: `completed-review-${task.id}`,
        name: task.topicName,
        source: 'review',
        sourceId,
        categoryColor: getReviewCategoryColor(
          resolveReviewCategory(task, ebbRootByNodeId),
          ebbSettingsData.tagColors,
        ),
      });
    }
    return items;
  }, [completedProjectTasks, completedReviewTasks, scheduledSourceIds, ebbSettingsData, selectedDate, getProjectBlockFromSource, ebbRootByNodeId]);

  const completedPoolItems = useMemo(() => filterSource === 'all'
    ? allCompletedPoolItems
    : allCompletedPoolItems.filter((item) => filterSource === 'quantity'
      ? isQuantityTask({ taskKind: item.taskKind })
      : item.source === filterSource && !isQuantityTask({ taskKind: item.taskKind })),
  [allCompletedPoolItems, filterSource]);

  // ── 构建右侧任务池列表（时段模式用） ─────────────────────
  const poolItems = useMemo(() => {
    const items: DailyPoolItem[] = [];

    for (const todo of todayProjectTasks) {
      // 区分 blocks 和 markdown 来源的 sourceId
      const sourceId = todo._blockId
        ? getProjectBlockSourceId(todo.parentTaskId, todo._blockId)
        : `project-md:${todo.id}`;
      if (scheduledSourceIds.has(sourceId)) continue;
      const projectSource = getProjectBlockFromSource(sourceId);
      const quantityHeader = projectSource && isQuantityTask(projectSource.block.header) ? projectSource.block.header : undefined;
      const quantityCompleted = quantityHeader ? getQuantityCompleted(quantityHeader) : 0;
      const quantityTotal = quantityHeader ? getQuantityTotal(quantityHeader) : 0;
      const quantityUnit = quantityHeader ? getQuantityUnit(quantityHeader) : '';
      const suggestion = quantityHeader ? getQuantityDailySuggestion(quantityHeader, selectedDate) : null;
      const dailyStatus = quantityHeader ? getQuantityDailyStatus(quantityHeader, selectedDate) : null;
      items.push({
        id: `pool-project-${todo.id}`,
        name: todo.text,
        source: 'project',
        color: todo.parentTaskColor,
        categoryColor: quantityHeader ? (todo._tagColor ?? '#10B981') : todo._tagColor,
        taskKind: todo._taskKind,
        detail: todo.parentTaskTitle,
        sourceId,
        duration: projectSource
          ? getTaskEstimatedMinutes(projectSource.block.header)
          : Math.max(5, todo._duration ?? 30),
        quantityActual: dailyStatus?.actual,
        quantityTarget: dailyStatus?.target ?? suggestion?.suggested,
        quantityTotal: quantityHeader ? quantityTotal : undefined,
        quantityCompleted: quantityHeader ? quantityCompleted : undefined,
        quantityUnit: quantityHeader ? quantityUnit : undefined,
        quantityState: dailyStatus?.state,
        timingLabel: todo.due
          ? todo.due < selectedDate
            ? '已逾期'
            : todo.due === selectedDate
              ? '今日截止'
              : `截止 ${todo.due.slice(5).replace('-', '/')}`
          : undefined,
        urgency: todo.due && todo.due < selectedDate
          ? 'overdue'
          : todo.due === selectedDate
            ? 'due'
            : 'normal',
      });
    }

    const { roundMap, totalRoundsMap } = computeRounds(ebbReviewTasks);
    for (const task of todayReviewTasks) {
      if (scheduledSourceIds.has(getReviewSourceId(task.id))) continue;
      const round = roundMap.get(task.id) ?? 1;
      const total = totalRoundsMap.get(getReviewTopicKey(task)) ?? 1;
      const category = resolveReviewCategory(task, ebbRootByNodeId);
      const categoryColor = getReviewCategoryColor(category, ebbSettingsData.tagColors);
      items.push({
        id: `pool-review-${task.id}`,
        name: task.topicName,
        source: 'review',
        color: categoryColor ?? '#8B9DC3',
        categoryColor,
        categoryLabel: category?.label,
        detail: `第${round}/${total}轮`,
        round,
        totalRounds: total,
        sourceId: getReviewSourceId(task.id),
        duration: getReviewRoundDuration(task, round),
        timingLabel: task.dueDate < selectedDate ? '复习逾期' : undefined,
        urgency: task.dueDate < selectedDate ? 'overdue' : 'due',
      });
    }

    const urgencyRank = { overdue: 0, due: 1, normal: 2 } as const;
    return items.sort((left, right) => (
      urgencyRank[left.urgency ?? 'normal'] - urgencyRank[right.urgency ?? 'normal']
      || (left.duration ?? 30) - (right.duration ?? 30)
    ));
  }, [todayProjectTasks, todayReviewTasks, scheduledSourceIds, ebbReviewTasks, ebbSettingsData, getProjectBlockFromSource, selectedDate, ebbRootByNodeId]);

  const centerMin = eventLayout === 'full' ? 420 : 360;
  const poolReservedSpace = poolInDrawer ? 0 : poolOpen
    ? Math.max(MIN_POOL, Math.min(510, columns.pool, bodyWidth - centerMin - MIN_EVENTS - COLUMN_SPACING))
    : COLLAPSED_WIDTH;
  const eventMax = Math.max(MIN_EVENTS, Math.min(360, bodyWidth - centerMin - poolReservedSpace - COLUMN_SPACING));
  const getEventWidth = (preferred: number) => {
    const width = preferred === DEFAULT_EVENT_WIDTH && eventLayout === 'compact' ? 202 : preferred;
    return Math.max(MIN_EVENTS, Math.min(eventMax, width));
  };
  const eventWidth = getEventWidth(columns.event);
  const occupiedEventWidth = showEventRail ? eventWidth : eventLayout !== 'drawer' ? COLLAPSED_WIDTH : 0;
  const poolMax = Math.max(MIN_POOL, Math.min(510, bodyWidth - centerMin - occupiedEventWidth - COLUMN_SPACING));
  const poolWidth = Math.max(MIN_POOL, Math.min(poolMax, columns.pool));
  const previewColumn = (side: 'event' | 'pool', width: number) => {
    scheduleBodyRef.current?.style.setProperty(`--plan-${side}-width`, `${width}px`);
  };
  const commitColumn = (side: 'event' | 'pool', width: number) => {
    previewColumn(side, side === 'event' ? getEventWidth(width) : width);
    setColumns((current) => ({ ...current, [side]: width }));
  };

  const preciseItems = useMemo(() => convertBlocksToItems(
    daySchedule.blocks.filter((block) => !(block.source === 'free' && block.event)),
    slotConfigs,
  ).map((item) => ({ ...item, id: `virtual-block-${item.id}` })), [daySchedule.blocks, slotConfigs]);

  // ── 获取时间段内的已安排任务 ─────────────────────────────
  const getSlotItems = useCallback(
    (slot: TimeSlot): PlanningSlotItem[] => {
      const normalItems = daySchedule.items
        .filter((i) => i.timeSlot === slot)
        .sort((a, b) => a.order - b.order);
      return [...normalItems, ...preciseItems.filter((item) => item.timeSlot === slot)].map((i) => {
          const appearance = resolveProjectAppearance(i.sourceId, tlTasks, rawTlGroups);
          const parsed = parseSourceId(i.sourceId);
          const reviewTask = parsed?.source === 'review'
            ? ebbReviewById.get(parsed.reviewId)
            : undefined;
          const reviewCategoryColor = reviewTask
            ? getReviewCategoryColor(
                resolveReviewCategory(reviewTask, ebbRootByNodeId),
                ebbSettingsData.tagColors,
              )
            : undefined;
          const projectSource = getProjectBlockFromSource(i.sourceId);
          const quantityHeader = projectSource && isQuantityTask(projectSource.block.header)
            ? projectSource.block.header
            : undefined;
          const quantityRecord = quantityHeader ? getQuantityRecords(quantityHeader)[selectedDate] : undefined;
          const quantityProgress = quantityHeader ? getQuantityCompleted(quantityHeader) : 0;
          const quantityTotal = quantityHeader ? getQuantityTotal(quantityHeader) : 0;
          const quantityUnit = quantityHeader ? getQuantityUnit(quantityHeader) : '';
          const suggestion = quantityHeader ? getQuantityDailySuggestion(quantityHeader, selectedDate) : null;
          const dailyStatus = quantityHeader ? getQuantityDailyStatus(quantityHeader, selectedDate) : null;
          return {
            ...i,
            name: quantityHeader?.title ?? i.name,
            completed: i.source === 'free'
              ? i.completedDate === selectedDate
              : checkIsCompleted(i.source, i.sourceId, selectedDate),
            detail: appearance?.name ?? i.detail,
            color: appearance?.theme.backgroundColor ?? i.color,
            categoryColor: quantityHeader ? (quantityHeader.tagColor || '#10B981') : appearance?.categoryColor ?? reviewCategoryColor ?? i.categoryColor,
            duration: projectSource
              ? getTaskEstimatedMinutes(projectSource.block.header)
              : reviewTask
                ? getReviewRoundDuration(reviewTask)
                : i.duration,
            quantityActual: dailyStatus?.actual ?? quantityRecord,
            quantityTarget: dailyStatus?.target ?? suggestion?.suggested,
            quantityTotal: quantityHeader ? quantityTotal : undefined,
            quantityCompleted: quantityHeader ? quantityProgress : undefined,
            quantityUnit: quantityHeader ? quantityUnit : undefined,
            quantityState: dailyStatus?.state,
            reviewOverdue: reviewTask && !reviewTask.isCompleted && reviewTask.dueDate < selectedDate,
          };
        });
    },
    [daySchedule.items, preciseItems, checkIsCompleted, tlTasks, rawTlGroups, ebbReviewById, ebbSettingsData, getProjectBlockFromSource, selectedDate, ebbRootByNodeId],
  );
  const usedSlotMinutes = useCallback((config: TimeSlotConfig, items: ScheduledItem[]) => (
    preciseMinutesInSlot(daySchedule.blocks, config)
    + items.reduce((sum, item) => sum + (item.id.startsWith('virtual-block-') ? 0 : item.duration ?? 30), 0)
  ), [daySchedule.blocks]);

  const findScheduleEntry = useCallback((itemId: string) => itemId.startsWith('virtual-block-')
    ? daySchedule.blocks.find((block) => block.id === itemId.slice('virtual-block-'.length))
    : daySchedule.items.find((item) => item.id === itemId), [daySchedule.blocks, daySchedule.items]);

  const schedulePoolItemToSlot = useCallback((poolItem: DailyPoolItem, targetSlot: TimeSlot, targetIndex?: number) => {
    const beforeIds = new Set(
      (useDailyScheduleStore.getState().schedules[selectedDate]?.items ?? []).map((item) => item.id),
    );
    addScheduledItem(selectedDate, {
      sourceId: poolItem.sourceId,
      name: poolItem.name,
      source: poolItem.source,
      timeSlot: targetSlot,
      completed: false,
      color: poolItem.color,
      categoryColor: poolItem.categoryColor,
      detail: poolItem.detail,
      duration: poolItem.duration,
    });
    const created = useDailyScheduleStore.getState().schedules[selectedDate]?.items.find((item) => !beforeIds.has(item.id));
    if (!created) return false;
    if (targetIndex !== undefined) moveScheduledItem(selectedDate, created.id, targetSlot, targetIndex);
    const operationId = recordOperation({
      label: `安排“${poolItem.name}”`,
      detail: `已安排到${timeSlotLabel(targetSlot)}`,
      modules: ['每日安排'],
      undoSpec: {
        kind: 'daily-remove',
        payload: { date: selectedDate, itemId: created.id, expectedSourceId: created.sourceId },
      },
    }, () => {
      const latest = useDailyScheduleStore.getState().schedules[selectedDate]?.items.find((item) => item.id === created.id);
      if (!latest || latest.sourceId !== created.sourceId) return '安排项已经发生变化';
      useDailyScheduleStore.getState().removeScheduledItem(selectedDate, created.id);
    });
    setBacklogFeedback({
      text: `已将“${poolItem.name}”安排到${timeSlotLabel(targetSlot)}`,
      operationId,
    });
    return true;
  }, [addScheduledItem, moveScheduledItem, selectedDate]);

  const scheduleSelectedPoolItems = useCallback((ids: ReadonlySet<string>, slot: TimeSlot) => {
    const byId = new Map(poolItems.map((item) => [item.id, item]));
    let scheduled = 0;
    for (const id of ids) {
      const item = byId.get(id);
      if (item && schedulePoolItemToSlot(item, slot)) scheduled++;
    }
    setBacklogFeedback({ text: `已安排 ${scheduled} 项到${timeSlotLabel(slot)}` });
  }, [poolItems, schedulePoolItemToSlot]);

  // ── 自动排期：按紧急程度把待安排事项填入有余量的时段 ─────────────
  const handleAutoSchedule = useCallback(() => {
    const remaining = new Map<TimeSlot, number>();
    for (const config of slotConfigs) {
      remaining.set(config.slot, config.availableMinutes - usedSlotMinutes(config, getSlotItems(config.slot)));
    }
    const { assignments, overflow } = planAutoSchedule(poolItems, remaining);
    for (const { item, slot } of assignments) schedulePoolItemToSlot(item, slot);
    const placed = assignments.length;
    setBacklogFeedback({
      text: placed > 0
        ? `自动排期完成：${placed} 项已安排${overflow.length > 0 ? `，${overflow.length} 项余量不足（${overflow.slice(0, 3).map((item) => item.name).join('、')}${overflow.length > 3 ? '…' : ''}）` : ''}`
        : '今日各时段余量不足，未能自动安排',
    });
  }, [getSlotItems, usedSlotMinutes, poolItems, schedulePoolItemToSlot, slotConfigs]);

  // ── 拖拽处理（时段模式） ─────────────────────────────────
  const handleDragEnd = useCallback(
    async (result: DropResult) => {
      const { source, destination, draggableId } = result;
      if (!destination) return;

      const srcDroppableId = source.droppableId;
      const destDroppableId = destination.droppableId;
      const destIndex = destination.index;

      // 待排期箱 → 当日时段：同时更新原任务日期并创建每日安排。
      if (srcDroppableId === DROPPABLE_BACKLOG && destDroppableId.startsWith('ds-slot-')) {
        const task = backlogTasks.find((item) => item.id === draggableId);
        if (!task) return;
        if (task.deadline && selectedDate > task.deadline) {
          const confirmed = await requestConfirmation({
            title: '排期晚于截止日期',
            message: `“${task.title}”的截止日期是 ${task.deadline}，目标日期是 ${selectedDate}。是否仍然安排？`,
            confirmLabel: '仍然安排',
            cancelLabel: '返回修改',
            tone: 'warning',
          });
          if (!confirmed) return;
        }
        const targetSlot = destDroppableId.replace('ds-slot-', '') as TimeSlot;
        const result = scheduleBacklogTaskToSlot({
          task,
          date: selectedDate,
          slot: targetSlot,
          color: task.projectColor,
          categoryColor: task.tagColor,
        });
        setOperationError('error' in result ? result.error : null);
        if (result.ok) moveScheduledItem(selectedDate, result.createdId, targetSlot, destIndex);
        return;
      }

      // 今日任务或已安排时段 → 待排期箱：清除原任务日期。
      if (destDroppableId === DROPPABLE_BACKLOG) {
        let sourceId: string | undefined;
        if (srcDroppableId.startsWith('ds-slot-')) {
          const sourceSlot = srcDroppableId.replace('ds-slot-', '') as TimeSlot;
          sourceId = getSlotItems(sourceSlot)[source.index]?.sourceId;
        } else if (
          srcDroppableId === DROPPABLE_POOL
          || srcDroppableId === DROPPABLE_REVIEW_POOL
          || srcDroppableId === DROPPABLE_VOCABULARY_POOL
        ) {
          sourceId = poolItems.find((item) => item.id === draggableId)?.sourceId;
        }
        const parsed = sourceId ? parseSourceId(sourceId) : null;
        if (!parsed || parsed.source !== 'project' || !parsed.parentTaskId || !parsed.blockId) {
          setOperationError('只有普通项目任务可以移回待排期箱。');
          return;
        }
        const projectSource = getProjectBlockFromSource(sourceId!);
        if (!projectSource || isQuantityTask(projectSource.block.header)) {
          setOperationError('数量任务必须保留开始日期，不能移入待排期箱。');
          return;
        }
        const result = returnProjectTaskToBacklog(parsed.parentTaskId, parsed.blockId);
        setOperationError('error' in result ? result.error : null);
        return;
      }

      // 从右侧任务池拖入左侧时间段
      if (
        (srcDroppableId === DROPPABLE_POOL || srcDroppableId === DROPPABLE_REVIEW_POOL || srcDroppableId === DROPPABLE_VOCABULARY_POOL) &&
        destDroppableId.startsWith('ds-slot-')
      ) {
        const targetSlot = destDroppableId.replace('ds-slot-', '') as TimeSlot;
        const poolItem = poolItems.find((i) => i.id === draggableId);
        if (!poolItem) return;
        schedulePoolItemToSlot(poolItem, targetSlot, destIndex);
        return;
      }

      // 左侧时间段之间的拖拽
      if (srcDroppableId.startsWith('ds-slot-') && destDroppableId.startsWith('ds-slot-')) {
        const srcSlot = srcDroppableId.replace('ds-slot-', '') as TimeSlot;
        const destSlot = destDroppableId.replace('ds-slot-', '') as TimeSlot;

        const srcItems = getSlotItems(srcSlot);
        const draggedItem = srcItems[source.index];
        if (!draggedItem) return;

        if (srcSlot === destSlot) {
          const normalItems = srcItems.filter(i => !i.id.startsWith('virtual-block-'));
          // source.index 是包含虚拟块的列表中的位置；normalItems 已过滤虚拟块，
          // 需要将索引映射到 normalItems 的坐标系（减去排在它前面的虚拟块数量）
          const normalIndex = source.index - srcItems.slice(0, source.index).filter(i => i.id.startsWith('virtual-block-')).length;
          const newOrder = normalItems.map((i) => i.id);
          const [removed] = newOrder.splice(normalIndex, 1);
          // 限制插入位置，防止拖拽到虚拟块的下方导致乱序
          const destVirtualCount = srcItems.slice(0, destIndex).filter(i => i.id.startsWith('virtual-block-')).length;
          const destNormalIndex = destIndex - destVirtualCount;
          newOrder.splice(Math.min(destNormalIndex, newOrder.length), 0, removed);
          reorderScheduledItems(selectedDate, srcSlot, newOrder);
          recordOperation({ label: `调整“${draggedItem.name}”顺序`, detail: '已在当前时段内移动位置', modules: ['每日安排'], undoSpec: { kind: 'daily-move', payload: { date: selectedDate, itemId: draggedItem.id, targetSlot: srcSlot, targetIndex: source.index, expectedSlot: destSlot } } },
            () => { const latest = useDailyScheduleStore.getState().schedules[selectedDate]?.items.find((item) => item.id === draggedItem.id); if (!latest || latest.timeSlot !== destSlot) return '任务位置已经发生变化'; useDailyScheduleStore.getState().moveScheduledItem(selectedDate, draggedItem.id, srcSlot, source.index); });
        } else {
          const destItems = getSlotItems(destSlot);
          const normalDestItems = destItems.filter(i => !i.id.startsWith('virtual-block-'));
          // destIndex 包含虚拟块的序号，需要映射到 normalDestItems 的坐标系
          const destVirtualCount = destItems.slice(0, destIndex).filter(i => i.id.startsWith('virtual-block-')).length;
          const clampedIndex = Math.min(destIndex - destVirtualCount, normalDestItems.length);
          moveScheduledItem(selectedDate, draggedItem.id, destSlot, clampedIndex);
          recordOperation({ label: `移动“${draggedItem.name}”`, detail: `已从${srcSlot}移动到${destSlot}`, modules: ['每日安排'], undoSpec: { kind: 'daily-move', payload: { date: selectedDate, itemId: draggedItem.id, targetSlot: srcSlot, targetIndex: source.index, expectedSlot: destSlot } } },
            () => { const latest = useDailyScheduleStore.getState().schedules[selectedDate]?.items.find((item) => item.id === draggedItem.id); if (!latest || latest.timeSlot !== destSlot) return '任务位置已经发生变化'; useDailyScheduleStore.getState().moveScheduledItem(selectedDate, draggedItem.id, srcSlot, source.index); });
        }
        return;
      }

      // 从左侧拖回右侧任务池 = 移除 (自由块拖回任务池相当于直接删除)
      if (
        srcDroppableId.startsWith('ds-slot-') &&
        isTaskPoolDroppable(destDroppableId)
      ) {
        const srcSlot = srcDroppableId.replace('ds-slot-', '') as TimeSlot;
        const srcItems = getSlotItems(srcSlot);
        const draggedItem = srcItems[source.index];
        if (!draggedItem) return;
        removeScheduledItem(selectedDate, draggedItem.id);
        recordOperation({ label: `移回任务池“${draggedItem.name}”`, detail: '已从每日安排移除，可撤销恢复原时段与位置', modules: ['每日安排'], undoSpec: { kind: 'daily-restore', payload: { date: selectedDate, item: draggedItem, targetIndex: source.index } } },
          () => { if (useDailyScheduleStore.getState().schedules[selectedDate]?.items.some((item) => item.id === draggedItem.id)) return '任务已经重新安排'; useDailyScheduleStore.getState().restoreScheduledItem(selectedDate, draggedItem, source.index); });
      }
    },
    [
      backlogTasks,
      getProjectBlockFromSource,
      getSlotItems,
      moveScheduledItem,
      poolItems,
      removeScheduledItem,
      reorderScheduledItems,
      schedulePoolItemToSlot,
      selectedDate,
    ],
  );

  // Playwright bridge for deterministic DnD verification. The production
  // bundle removes this DEV-only branch; tests still execute the exact same
  // handleDragEnd command used by @hello-pangea/dnd.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const testWindow = window as typeof window & { __e2eDailyDragEnd?: (result: DropResult) => void };
    testWindow.__e2eDailyDragEnd = handleDragEnd;
    const listener = (event: Event) => handleDragEnd((event as CustomEvent<DropResult>).detail);
    window.addEventListener('e2e-daily-drag-end', listener);
    return () => { window.removeEventListener('e2e-daily-drag-end', listener); delete testWindow.__e2eDailyDragEnd; };
  }, [handleDragEnd]);

  // ── 完成/删除 操作（时段模式） ──────────────────────────
  const syncProjectTaskCompletion = useCallback(async (sourceId: string, completed?: boolean) => {
    const parsed = parseSourceId(sourceId);
    if (!parsed || parsed.source !== 'project') return false;
    if (!parsed.blockId) return false;
    const projectSource = getProjectBlockFromSource(sourceId);
    if (!projectSource) return false;
    const desired = completed ?? !projectSource.block.header.isCompleted;
    const result = await requestProjectTaskCompletion(
      parsed.parentTaskId,
      parsed.blockId,
      desired,
    );
    if (!result.ok && !('cancelled' in result)) setOperationError(result.error);
    else if (result.ok) setOperationError(null);
    return result.ok;
  }, [getProjectBlockFromSource]);

  const toggleReviewWithFeedback = useCallback(async (reviewId: string) => {
    const result = await requestManualReviewToggle(reviewId);
    setOperationError(result.cancelled || result.ok ? null : result.message ?? '复习任务操作失败');
    return result.ok;
  }, []);

  const handleUndoCompletedPoolItem = useCallback((source: TaskSource, sourceId: string) => {
    if (source === 'project') {
      const projectSource = getProjectBlockFromSource(sourceId);
      if (projectSource && isQuantityTask(projectSource.block.header)) {
        const result = removeQuantityProgress(projectSource.taskId, projectSource.block.id, selectedDate);
        if ('error' in result) setOperationError(result.error);
        return;
      }
      void syncProjectTaskCompletion(sourceId, false);
      return;
    }
    if (source === 'review') {
      const parsed = parseSourceId(sourceId);
      if (parsed?.source === 'review') void toggleReviewWithFeedback(parsed.reviewId);
      return;
    }
  }, [syncProjectTaskCompletion, toggleReviewWithFeedback, selectedDate, getProjectBlockFromSource]);

  // 先校验并写入源 store（ebb/timeline），成功后再同步 schedule，
  // 避免"先写 schedule 后校验失败"导致的 UI 闪烁与短暂不一致。
  const handleToggleItem = useCallback(
    (itemId: string) => {
      if (itemId.startsWith('virtual-block-')) {
        const blockId = itemId.replace('virtual-block-', '');
        const block = daySchedule.blocks?.find(b => b.id === blockId);
        if (!block) return;

        if (block.source === 'review') {
          const reviewId = block.sourceId.replace('review-', '');
          void toggleReviewWithFeedback(reviewId);
        } else if (block.source === 'project') {
          const projectSource = getProjectBlockFromSource(block.sourceId);
          if (projectSource && isQuantityTask(projectSource.block.header)) {
            setProgressTask({ taskId: projectSource.taskId, block: projectSource.block });
          } else {
            void syncProjectTaskCompletion(block.sourceId);
          }
        } else if (block.source === 'free') {
          updateTimeBlock(selectedDate, block.id, {
            completed: block.completedDate !== selectedDate,
            completedDate: block.completedDate === selectedDate ? undefined : selectedDate,
          });
        }
        // toggleTimeBlock 已经被移除，底层数据变化后 computedBlocks 自动重新计算
        return;
      }

      const item = daySchedule.items.find((i) => i.id === itemId);
      if (!item) return;

      if (item.source === 'review') {
        const reviewId = item.sourceId.replace('review-', '');
        void toggleReviewWithFeedback(reviewId);
      } else if (item.source === 'project') {
        const projectSource = getProjectBlockFromSource(item.sourceId);
        if (projectSource && isQuantityTask(projectSource.block.header)) {
          setProgressTask({ taskId: projectSource.taskId, block: projectSource.block });
        } else {
          void syncProjectTaskCompletion(item.sourceId);
        }
      } else if (item.source === 'free') {
        updateScheduledItem(selectedDate, item.id, {
          completed: item.completedDate !== selectedDate,
          completedDate: item.completedDate === selectedDate ? undefined : selectedDate,
        });
      }
      // toggleScheduledItem 已经被移除，底层数据变化后 getSlotItems 自动重新计算
    },
    [daySchedule.items, daySchedule.blocks, toggleReviewWithFeedback, syncProjectTaskCompletion, getProjectBlockFromSource, selectedDate, updateScheduledItem, updateTimeBlock],
  );

  const handleRecordQuantityTarget = useCallback((itemId: string, target: number) => {
    const item = findScheduleEntry(itemId);
    if (!item || item.source !== 'project' || !Number.isInteger(target) || target <= 0) return;
    const projectSource = getProjectBlockFromSource(item.sourceId);
    if (!projectSource || !isQuantityTask(projectSource.block.header)) return;
    void requestQuantityProgress(projectSource.taskId, projectSource.block.id, selectedDate, target)
      .then((result) => {
        if (!result.ok && !('cancelled' in result)) setOperationError(result.error);
        else if (result.ok) setOperationError(null);
      });
  }, [findScheduleEntry, getProjectBlockFromSource, selectedDate]);

  const handleRemoveItem = useCallback(
    (itemId: string) => {
      if (itemId.startsWith('virtual-block-')) {
        removeTimeBlock(selectedDate, itemId.replace('virtual-block-', ''));
      } else {
        removeScheduledItem(selectedDate, itemId);
      }
    },
    [removeScheduledItem, removeTimeBlock, selectedDate],
  );

  const handleReturnItemToBacklog = useCallback((itemId: string) => {
    const item = findScheduleEntry(itemId);
    const parsed = item ? parseSourceId(item.sourceId) : null;
    if (!item || parsed?.source !== 'project' || !parsed.blockId) {
      setOperationError('无法识别对应的项目任务。');
      return;
    }
    const result = returnProjectTaskToBacklog(parsed.parentTaskId, parsed.blockId);
    if ('error' in result) {
      setOperationError(result.error);
      return;
    }
    setOperationError(null);
    setBacklogFeedback({
      text: `已将“${result.title}”移回待排期箱`,
      operationId: result.operationId,
    });
  }, [findScheduleEntry]);

  const undoReturnToBacklog = useCallback(async () => {
    if (!backlogFeedback?.operationId) return;
    const restored = await undoOperation(backlogFeedback.operationId);
    setBacklogFeedback({
      text: restored ? '已撤销刚才的操作' : '撤销失败，任务数据可能已经发生变化',
    });
  }, [backlogFeedback, undoOperation]);

  // ── 时间段统计 ──────────────────────────────────────────
  const getSlotStats = useCallback(
    (config: TimeSlotConfig, items: ScheduledItem[]) => {
      const total = items.length;
      const completed = items.filter((i) => i.completed).length;
      const totalDuration = usedSlotMinutes(config, items);
      return { total, completed, totalDuration, availableMinutes: config.availableMinutes };
    },
    [usedSlotMinutes],
  );

  const slotSections = useMemo(() => slotConfigs.map((config) => {
    const items = getSlotItems(config.slot);
    return { config, items, stats: getSlotStats(config, items) };
  }),
    [getSlotItems, getSlotStats, slotConfigs]);
  const dailyOverview = useMemo(() => {
    const stats = slotSections.map((section) => section.stats);
    return {
      scheduled: stats.reduce((sum, slot) => sum + slot.total, 0),
      completed: stats.reduce((sum, slot) => sum + slot.completed, 0),
      plannedMinutes: stats.reduce((sum, slot) => sum + slot.totalDuration, 0),
      availableMinutes: slotConfigs.reduce((sum, config) => sum + config.availableMinutes, 0),
      remainingMinutes: stats.reduce((sum, slot) => sum + Math.max(0, slot.availableMinutes - slot.totalDuration), 0),
      overflowMinutes: stats.reduce((sum, slot) => sum + Math.max(0, slot.totalDuration - slot.availableMinutes), 0),
    };
  }, [slotSections, slotConfigs]);
  usePlanningPosition(slotScrollRef, active && isHydrated, selectedDate, dailyOverview.scheduled);

  // 异步加载 IndexedDB 数据
  useEffect(() => {
    if (!isHydrated) {
      hydrateStore();
    }
  }, [isHydrated, hydrateStore]);

  useLayoutEffect(() => {
    const body = scheduleBodyRef.current;
    if (!active || !isHydrated || !body) return;
    measurePlanningWidth();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measurePlanningWidth);
      return () => window.removeEventListener('resize', measurePlanningWidth);
    }
    const observer = new ResizeObserver(measurePlanningWidth);
    observer.observe(body);
    return () => observer.disconnect();
  }, [active, isHydrated, measurePlanningWidth]);

  if (!isHydrated) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-[#FAFAFA]">
        <div className="text-slate-400 text-sm">正在加载日程数据...</div>
      </div>
    );
  }

  return (
    <div className="ds-page ds-planner">
        {/* ── 顶部栏 ─────────────────────────────────────── */}
        <WorkspaceHeader className="ds-header" aria-label="每日安排工作区">
          <div className="ds-header-left ui-workspace-header__identity">
            <h1>今日计划</h1>
            <div className="ds-date-cluster">
              <div className="ds-date-controls" role="group" aria-label="切换计划日期">
                <button type="button" className="ds-date-nav" onClick={() => onSelectDate(addDays(selectedDate, -1))} aria-label="上一日"><ChevronLeft size={16} /></button>
                <input
                  type="date"
                  className="ds-date-input"
                  value={selectedDate}
                  onChange={(e) => onSelectDate(e.target.value)}
                  title="选择日期（键盘快捷键：J 下一日 / K 上一日 / T 今日）"
                  aria-label="选择日期，按 J 下一日、K 上一日、T 回到今日"
                />
                <button type="button" className="ds-date-nav" onClick={() => onSelectDate(addDays(selectedDate, 1))} aria-label="下一日"><ChevronRight size={16} /></button>
              </div>
              <span className="ds-date-weekday">{DAY_NAMES[getDayOfWeek(selectedDate)]}</span>
            </div>
            {selectedDate !== today && <button type="button" className="ds-header-btn" onClick={() => onSelectDate(today)}>回到今天</button>}
            {weekReturnContext && (
              <button
                type="button"
                className="ds-header-btn"
                onClick={() => returnToWeek(weekReturnContext)}
              >
                <ArrowLeft size={15} />返回本周
              </button>
            )}
          </div>
          <div className="ui-workspace-header__context">
            <div className="ds-day-overview" aria-label="时段安排概览">
              <span className="ds-day-completion-group" title="仅统计放入时段的事项">
                <span className="ds-day-completion-copy">已排事项完成 <strong>{dailyOverview.completed}/{dailyOverview.scheduled}</strong></span>
                <span className="ds-day-progress" role="img" aria-label={`已完成 ${dailyOverview.completed}/${dailyOverview.scheduled}`}>
                  <i style={{ width: `${dailyOverview.scheduled ? 100 * dailyOverview.completed / dailyOverview.scheduled : 0}%` }} />
                </span>
              </span>
              <span className="ds-day-capacity" title={`时段容量 ${formatPlanningMinutes(dailyOverview.availableMinutes)}；占用含固定事件；可排余量按时段计算`}>
                <span>占用 <strong>{formatPlanningMinutes(dailyOverview.plannedMinutes)}</strong></span>
                <span>可再排 <strong>{formatPlanningMinutes(dailyOverview.remainingMinutes)}</strong></span>
                {dailyOverview.overflowMinutes > 0 && <span className="ds-day-overflow">部分时段超额</span>}
              </span>
            </div>
          </div>
          <div className="ds-header-right ui-workspace-header__actions">
            <button type="button" className="ds-header-btn ds-header-btn--primary" onClick={handleAutoSchedule} disabled={poolItems.length === 0} title="按紧急程度把待安排事项自动填入有余量的时段">
              <Wand2 size={15} />自动排期
            </button>
            <details className="ds-header-menu">
              <summary aria-label="更多设置"><Settings2 size={15} /></summary>
              <div role="menu">
                <button type="button" role="menuitem" onClick={(event) => {
                  event.currentTarget.closest('details')?.removeAttribute('open');
                  setDailyPlanOpen(true);
                }}>
                  <CalendarCheck2 size={15} />明日负荷规划
                </button>
                <button type="button" role="menuitem" aria-expanded={showSlotSettings} aria-controls="daily-time-settings" onClick={(event) => {
                  event.currentTarget.closest('details')?.removeAttribute('open');
                  setShowSlotSettings(!showSlotSettings);
                }}>
                  <Clock3 size={15} />时间与容量
                </button>
              </div>
            </details>
            <SyncStatusIndicator />
          </div>
        </WorkspaceHeader>

        <DailyAgenda date={selectedDate} today={today} clock={clock} active={active} navigation={navigation} onSelectDate={onSelectDate}
          eventRail={showEventRail ? eventRail : null}
          onCollapseEvents={showEventRail ? () => toggleEventRail(true) : undefined}
          onEditMilestone={onEditMilestone} onOpenReview={() => setReviewDate(selectedDate)} reviewOpen={reviewDate !== null} />

        {operationError && (
          <div className="mx-5 mt-3 flex items-center justify-between rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800" role="alert">
            <span>{operationError}</span>
            <button
              type="button"
              className="ml-4 text-amber-700 hover:text-amber-900"
              onClick={() => setOperationError(null)}
              aria-label="关闭提示"
            >
              ×
            </button>
          </div>
        )}
        {backlogFeedback && (
          <div className="ds-backlog-feedback" role="status" aria-live="polite">
            <span>{backlogFeedback.text}</span>
            {backlogFeedback.operationId && (
              <button type="button" onClick={() => void undoReturnToBacklog()}>撤销</button>
            )}
            <button type="button" onClick={() => setBacklogFeedback(null)} aria-label="关闭移回提示">×</button>
          </div>
        )}
        {dailyPlanFeedback && (
          <div className="ds-backlog-feedback" role="status" aria-live="polite">
            <span>{dailyPlanFeedback}</span>
            <button type="button" onClick={openReviewAdjustmentDetails}>查看这些改期</button>
            <button type="button" onClick={() => setDailyPlanFeedback(null)} aria-label="关闭明日复习提示">×</button>
          </div>
        )}

        {/* ── 时间段设置面板 ────────────────────────────── */}
        {showSlotSettings && (
          <section id="daily-time-settings" className="ds-slot-settings" aria-label="时间段与可规划时间设置">
            <header className="ds-slot-settings-header">
              <div>
                <strong>时间段与可规划时间</strong>
                <span>时间范围用于划分一天；可规划时间只参与负荷提醒，不会改变任务时长。</span>
              </div>
              <div className="ds-slot-settings-actions">
                <button
                  type="button"
                  className="ds-slot-settings-reset"
                  disabled={slotSettingsAreDefault}
                  onClick={() => setSlotConfigs(DEFAULT_TIME_SLOT_CONFIGS.map((config) => ({ ...config })))}
                >
                  <RotateCcw size={13} />恢复默认
                </button>
                <button type="button" className="ds-slot-settings-close" onClick={() => setShowSlotSettings(false)} aria-label="关闭时间设置">
                  <X size={15} />
                </button>
              </div>
            </header>
            <div className="ds-slot-settings-grid">
              {slotConfigs.map((config) => {
                const maxMinutes = Math.max(15, (config.endHour - config.startHour) * 60);
                const capacityRatio = Math.round(config.availableMinutes / maxMinutes * 100);
                return (
                  <article key={config.slot} className={`ds-slot-setting-card ds-slot-setting-card--${config.slot}`}>
                    <header className="ds-slot-setting-card-header">
                      <span className={`ds-slot-setting-icon ds-slot-icon--${config.slot}`}><TimeSlotIcon slot={config.slot} size={16} /></span>
                      <div><strong>{config.label}</strong><span>{config.endHour - config.startHour} 小时时间范围</span></div>
                    </header>
                    <label className="ds-slot-setting-field">
                      <span>时间范围</span>
                      <span className="ds-slot-setting-range">
                        <select
                          className="ds-slot-setting-select"
                          value={config.startHour}
                          aria-label={`${config.label}开始时间`}
                          onChange={(event) => {
                            const startHour = Number(event.target.value);
                            updateSlotConfig(config.slot, {
                              startHour,
                              endHour: Math.max(startHour + 1, config.endHour),
                            });
                          }}
                        >
                          {Array.from({ length: 23 }, (_, hour) => <option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</option>)}
                        </select>
                        <span>至</span>
                        <select
                          className="ds-slot-setting-select"
                          value={config.endHour}
                          aria-label={`${config.label}结束时间`}
                          onChange={(event) => updateSlotConfig(config.slot, { endHour: Number(event.target.value) })}
                        >
                          {Array.from({ length: 23 - config.startHour }, (_, index) => config.startHour + index + 1)
                            .map((hour) => <option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</option>)}
                        </select>
                      </span>
                    </label>
                    <label className="ds-slot-setting-field ds-slot-setting-field--capacity">
                      <span>可规划时间 <strong>{formatPlanningMinutes(config.availableMinutes)}</strong></span>
                      <select
                        className="ds-slot-setting-select ds-slot-setting-select--capacity"
                        value={config.availableMinutes}
                        aria-label={`${config.label}可规划时间`}
                        onChange={(event) => updateSlotConfig(config.slot, { availableMinutes: Number(event.target.value) })}
                      >
                        {Array.from({ length: Math.floor(maxMinutes / 15) }, (_, index) => (index + 1) * 15)
                          .map((minutes) => <option key={minutes} value={minutes}>{formatPlanningMinutes(minutes)}</option>)}
                      </select>
                    </label>
                    <div className="ds-slot-setting-capacity-summary">
                      <span><i style={{ width: `${capacityRatio}%` }} /></span>
                      <small>占该时段 {capacityRatio}% · 用于判断余量与超载</small>
                    </div>
                  </article>
                );
              })}
            </div>
            <footer className="ds-slot-settings-footer">
              <span>全天时间范围 {formatPlanningMinutes(totalNaturalMinutes)}</span>
              <strong>可规划 {formatPlanningMinutes(totalAvailableMinutes)}</strong>
              <small>修改后自动保存并随统一工作区同步</small>
            </footer>
          </section>
        )}

        {/* ── 时段安排 ──────────────────────────────────── */}
        <DragDropContext
          onBeforeCapture={() => { dragging.current = true; }}
          onDragStart={({ source }) => setDropPreview({ source, destination: source })}
          onDragUpdate={({ source, destination }) => setDropPreview({ source, destination })}
          onDragEnd={(result) => {
            dragging.current = false;
            setDropPreview(null);
            void handleDragEnd(result);
            measurePlanningWidth();
          }}
        >
          <div ref={scheduleBodyRef} data-event-layout={eventLayout} data-pool-layout={poolInDrawer ? 'drawer' : 'rail'}
            style={{ '--plan-event-width': `${eventWidth}px`, '--plan-pool-width': `${poolWidth}px` } as React.CSSProperties}
            className={`ds-body ui-workspace-content-stage ${poolOpen ? 'ds-body--pool-open' : 'ds-body--pool-collapsed'}`}>
            {showEventRail && <>
              <div className="ds-event-rail" ref={setEventRail} />
              <PlanningColumnResize name="事件栏" side="left" min={MIN_EVENTS} max={eventMax} width={eventWidth}
                defaultWidth={DEFAULT_EVENT_WIDTH} onPreview={(width) => previewColumn('event', width)} onCommit={(width) => commitColumn('event', width)} />
            </>}
            {eventLayout !== 'drawer' && columns.eventsCollapsed && <div className="ds-event-rail-collapsed">
              <button type="button" className="ds-event-expand" onClick={() => toggleEventRail(false)} aria-label="展开事件栏" title="展开事件栏"><PanelLeftOpen size={17} /></button>
            </div>}
            <div ref={slotScrollRef} className="ds-left">
              <header className="ds-board-heading"><h2>时段安排</h2><span>{dailyOverview.scheduled} 项已排 · {poolItems.length} 项待安排</span></header>
              {slotSections.map(({ config, items, stats }) => {
                const slotId = `ds-slot-${config.slot}`;
                const target = dropPreview?.destination;
                const source = dropPreview?.source;
                const insertionIndex = target?.droppableId === slotId && (source?.droppableId !== slotId || target.index !== source.index)
                  ? target.index + Number(source?.droppableId === slotId && target.index > source.index) : undefined;
                return (
                  <DailySlotSection
                    key={config.slot}
                    config={config}
                    items={items}
                    stats={stats}
                    current={currentMinute >= config.startHour * 60 && currentMinute < config.endHour * 60}
                    insertionIndex={insertionIndex}
                    addingFree={addingFreeSlot === config.slot}
                    freeItemName={freeItemName}
                    freeItemDuration={freeItemDuration}
                    freeInputRef={freeInputRef}
                    getVirtualTime={(itemId) => {
                      const block = daySchedule.blocks?.find((candidate) => candidate.id === itemId.replace('virtual-block-', ''));
                      return block ? `${block.startTime}-${block.endTime}` : '';
                    }}
                    isQuantitySource={isQuantitySource}
                    checkIsUnlinkedTask={checkIsUnlinkedTask}
                    checkIsLinkedTask={checkIsLinkedTask}
                    onOpenProjectSource={openProjectTaskFromSource}
                    onOpenParentProject={openParentProjectFromSource}
                    onOpenProjectDocument={openProjectDocumentFromSource}
                    onViewWeekPosition={openWeekPositionFromSource}
                    onViewKnowledgeNode={openKnowledgeNodeFromReview}
                    onOpenReviewPlan={openReviewPlanFromSource}
                    onToggleItem={handleToggleItem}
                    onRecordQuantityTarget={handleRecordQuantityTarget}
                    onRemoveItem={handleRemoveItem}
                    onReturnToBacklog={handleReturnItemToBacklog}
                    onStartAddFree={() => {
                      setFreeItemDuration(30);
                      setAddingFreeSlot(config.slot);
                    }}
                    onPoolOpen={() => {
                      setPoolOpen(true);
                      setPoolSearchRequest((request) => request + 1);
                    }}
                    onFreeItemNameChange={setFreeItemName}
                    onFreeItemDurationChange={setFreeItemDuration}
                    onSubmitFree={() => handleAddFreeSubmit(config.slot)}
                    onCancelFree={() => {
                      isCancelingFreeRef.current = true;
                      setAddingFreeSlot(null);
                      setFreeItemName('');
                      setFreeItemDuration(30);
                    }}
                  />
                );
              })}
            </div>
            {poolOpen && !poolInDrawer
              ? <PlanningColumnResize name="任务池" side="right" min={MIN_POOL} max={poolMax} width={poolWidth}
                  defaultWidth={DEFAULT_POOL_WIDTH} onPreview={(width) => previewColumn('pool', width)} onCommit={(width) => commitColumn('pool', width)} />
              : <div className="ds-divider" />}
            <DailyTaskPool
              open={poolOpen}
              compact={poolInDrawer}
              searchRequest={poolSearchRequest}
              filter={filterSource}
              items={poolItems}
              completedItems={completedPoolItems}
              backlogItems={backlogTasks}
              selectedDate={selectedDate}
              showCompleted={showCompletedPool}
              checkIsUnlinkedTask={checkIsUnlinkedTask}
              checkIsLinkedTask={checkIsLinkedTask}
              onOpenChange={setPoolOpen}
              onFilterChange={setFilterSource}
              onShowCompletedChange={setShowCompletedPool}
              onOpenProjectSource={openProjectTaskFromSource}
              onUndoCompleted={handleUndoCompletedPoolItem}
              onScheduleBacklog={scheduleBacklogToDate}
              onScheduleSelection={scheduleSelectedPoolItems}
              onOpenBacklogTask={openBacklogTask}
            />
          </div>
        </DragDropContext>
        {progressTask && (
          <QuantityProgressDialog
            taskId={progressTask.taskId}
            block={progressTask.block}
            date={selectedDate}
            onClose={() => setProgressTask(null)}
          />
        )}
        {dailyPlanOpen && (
          <DailyReviewPlanner
            reviewTasks={ebbReviewTasks}
            settings={ebbSettingsData}
            onApply={(request) => {
              const result = applyDailyReviewPlan(request);
              const deferredDates = [...new Set(Object.values(result.assignmentsByTaskId).filter((date) => date !== result.planDate))]
                .sort()
                .map((date) => formatDate(date, 'M月D日'));
              setDailyPlanFeedback(`明天保留 ${result.keptCount} 轮；另外 ${result.deferredCount} 轮已调整${deferredDates.length > 0 ? `至 ${deferredDates.join('、')}` : ''}`);
              return result;
            }}
            onClose={() => setDailyPlanOpen(false)}
          />
        )}
        {reviewDate && (
          <div className="ds-review-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setReviewDate(null); }}>
            <section className="ds-review-dialog" role="dialog" aria-modal="true" aria-label={`${reviewDate}每日复盘`}>
              <ReviewView targetDate={reviewDate} onClose={() => setReviewDate(null)} />
            </section>
          </div>
        )}
      </div>
  );
};

export default React.memo(DailyScheduleView);
