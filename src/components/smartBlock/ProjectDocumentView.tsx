// ============================================================
// 项目文档视图（Project Document View）
// 替代 TaskDrawer —— 全屏文档流，智能任务块镶嵌在文章中
// ============================================================

import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  DragDropContext,
  Droppable,
  Draggable,
  type DropResult,
} from '@hello-pangea/dnd';
import {
  ArrowLeft,
  Plus,
  Clock,
  Calendar,
  FileSpreadsheet,
  ChevronDown,
  ChevronRight,
  Maximize,
  Minimize,
  ListTree,
  MoreHorizontal,
  CalendarDays,
  Network,
  Inbox,
  SearchX,
  FileText,
  CalendarRange,
} from 'lucide-react';
import {
  todayStr,
  addDays,
  formatDate,
  getDayOfWeek,
  diffDays,
} from '@/utils/dateSafe';

/** 计算日期所在周的周一（本地时间，避免 UTC/local 偏移） */
function getMondayOfWeek(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const day = date.getDay();
  const diff = day === 0 ? -6 : 1 - day; // Monday of the week
  date.setDate(date.getDate() + diff);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 本地化的星期名称（短） */
const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'];
function weekdayShort(dateStr: string): string {
  return `周${WEEKDAY_SHORT[getDayOfWeek(dateStr)]}`;
}
import { getValidGraphNodeIds } from '@/utils/blocks';
import type { Task, SmartTaskBlock, SmartTaskHeader, TextBlock } from '@/types';
import { useTimelineStore } from '@/store';
import { useGraphStore } from '@/graph/store';
import { useShallow } from 'zustand/react/shallow';
import {
  genBlockId,
  getTagColor,
  computeBlockProgress,
  getSmartTaskBlocks,
  isQuantityTask,
} from '@/utils/blocks';
import SmartTaskBlockCard from './SmartTaskBlockCard';
import TextBlockCard from './TextBlockCard';
import SlashCommandMenu from './SlashCommandMenu';
import TaskMetaEditor from '@/components/TaskMetaEditor';
import BatchImportDialog from '@/components/BatchImportDialog';
import BatchEditDialog from '@/components/BatchEditDialog';
import { openProjectTaskCreate } from './projectTaskCreate';
import ProjectDocumentControls from './ProjectDocumentControls';
import ProjectShiftDialog from './ProjectShiftDialog';
import { mergeConcurrentBatchEdit, type ParsedRow } from '@/utils/excelImport';
import { deleteProjectTask, updateProjectTask } from '@/services/projectTaskCommands';
import { useOperationHistory } from '@/services/operationHistory';
import { requestCompletedBindingStrategy } from '@/graph/bindingDecision';
import type { CompletedTaskBindingStrategy } from '@/domain/projectTaskEffects';

interface ProjectDocumentViewProps {
  task: Task;
  focusBlockId?: string | null;
  focusRequest?: number;
  onClose: () => void;
  onUpdateTask?: (taskId: string, patch: Partial<Task>) => void;
  onDeleteTask?: (taskId: string) => void;
}

const ProjectDocumentView: React.FC<ProjectDocumentViewProps> = ({
  task,
  focusBlockId,
  focusRequest,
  onClose,
  onUpdateTask,
  onDeleteTask,
}) => {
  const {
    updateBlockBody,
    updateTextBlockContent,
    removeBlock,
    extendTaskBlocks,
    updateTaskBlocks,
  } = useTimelineStore(
    useShallow((s) => ({
      updateBlockBody: s.updateBlockBody,
      updateTextBlockContent: s.updateTextBlockContent,
      removeBlock: s.removeBlock,
      extendTaskBlocks: s.extendTaskBlocks,
      updateTaskBlocks: s.updateTaskBlocks,
    })),
  );
  // 细粒度订阅：只跟当前项目的 blocks 引用，避免其他项目变化导致全量重算
  const { id: taskId } = task;
  const storeBlocks = useTimelineStore((s) => s.tasks.find((t) => t.id === taskId)?.blocks);
  const [metaExpanded, setMetaExpanded] = useState(false);
  const [slashMenu, setSlashMenu] = useState<{ position: { top: number; left: number }; blockId: string } | null>(null);
  const [showBatchImport, setShowBatchImport] = useState(false);
  const [batchEditBaseline, setBatchEditBaseline] = useState<SmartTaskBlock[] | null>(null);
  const [showProjectShift, setShowProjectShift] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [expandAll, setExpandAll] = useState<boolean | null>(null);
  const [showExpandMenu, setShowExpandMenu] = useState(false);
  const [collapsedDates, setCollapsedDates] = useState<Set<string>>(new Set());
  const [groupDimension, setGroupDimension] = useState<'time' | 'node'>('time');
  const [groupByWeek, setGroupByWeek] = useState(false);
  const [hideCompleted, setHideCompleted] = useState(false);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [todayOnly, setTodayOnly] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [shiftFeedback, setShiftFeedback] = useState<{ text: string; operationId: string } | null>(null);
  // 分片挂载：首帧只渲染前 N 张重卡片，其余用轻量占位，空闲时补齐
  const RENDER_CHUNK = 24;
  const [renderBudget, setRenderBudget] = useState(RENDER_CHUNK);

  useEffect(() => {
    if (!focusBlockId) return;
    setRenderBudget(10000);
    setHideCompleted(false);
    setTodayOnly(false);
    setActiveTag(null);
    setCollapsedDates(new Set());
    setExpandAll(true);
    setHighlightedBlockId(focusBlockId);
    const focusTimer = window.setTimeout(() => {
      const target = Array.from(document.querySelectorAll<HTMLElement>('[data-smart-block-id]'))
        .find((element) => element.dataset.smartBlockId === focusBlockId);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 450);
    const clearTimer = window.setTimeout(() => setHighlightedBlockId(null), 2200);
    return () => {
      window.clearTimeout(focusTimer);
      window.clearTimeout(clearTimer);
    };
  }, [focusBlockId, focusRequest]);
  const containerRef = useRef<HTMLDivElement>(null);

  // 实时从 store 读取最新 blocks（细粒度订阅，防止 stale data 且避免全表重渲染）
  const currentTask = useMemo(
    () => ({ ...task, blocks: storeBlocks ?? task.blocks ?? [] }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storeBlocks, task.id],
  );
  const blocks = useMemo(
    () => currentTask.blocks ?? [],
    [currentTask],
  );

  // ── 排序：smart-task 按日期升序，text 块保持原位 ──
  const sortedBlocks = useMemo(() => {
    if (blocks.length <= 1) return blocks;
    // 先按原索引分组，smart-task 段内按日期排序，text 块保持位置
    return blocks.map((b, i) => ({ block: b, index: i }))
      .sort((a, b) => {
        // 不同类型之间保持原顺序
        if (a.block.type !== b.block.type) return a.index - b.index;
        // text 块之间保持原顺序
        if (a.block.type === 'text') return a.index - b.index;
        // smart-task 按日期排序，无日期排最后
        const dateA = (a.block as SmartTaskBlock).header.date || '9999-12-31';
        const dateB = (b.block as SmartTaskBlock).header.date || '9999-12-31';
        if (dateA !== dateB) return dateA.localeCompare(dateB);
        return a.index - b.index;
      })
      .map(item => item.block);
  }, [blocks]);

  // ── 过滤器：从所有 smart-task 块提取标签 ──
  const uniqueTags = useMemo(() => {
    const tagSet = new Map<string, string>(); // tag name → tagColor
    for (const b of blocks) {
      if (b.type === 'smart-task') {
        const { tag, tagColor } = (b as SmartTaskBlock).header;
        if (tag && !tagSet.has(tag)) tagSet.set(tag, tagColor);
      }
    }
    return Array.from(tagSet.entries()).map(([name, color]) => ({ name, color }));
  }, [blocks]);

  // ── 过滤后的 smart-task 块（供分组使用） ──
  const filteredSmartBlocks = useMemo(() => {
    const today = todayStr();
    return sortedBlocks.filter((b) => {
      if (b.type !== 'smart-task') return true; // text 块不过滤
      const h = (b as SmartTaskBlock).header;
      if (hideCompleted && h.isCompleted) return false;
      if (activeTag && h.tag !== activeTag) return false;
      if (todayOnly && h.date !== today) return false;
      return true;
    });
  }, [sortedBlocks, hideCompleted, activeTag, todayOnly]);

  // ── 按日期/周分组：smart-task 按 date 分组插入粘性表头，text 块单独收集 ──
  type DateGroup = {
    key: string;            // 分组唯一标识（日期或周标识，或者图谱节点 ID）
    label: string;          // 主显示文本
    subLabel?: string;      // 副显示文本（周模式下的日期范围）
    icon?: React.ReactNode; // 节点专属图标
    blocks: SmartTaskBlock[];
  };

  const nodes = useGraphStore((state) => state.nodes);
  const nodeById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of nodes) map.set(n.id, n.name);
    return map;
  }, [nodes]);

  const groupedByDate = useMemo(() => {
    const groups: DateGroup[] = [];
    const groupMap = new Map<string, DateGroup>();
    const textBlocks: TextBlock[] = [];

    for (const block of filteredSmartBlocks) {
      if (block.type === 'text') {
        textBlocks.push(block);
        continue;
      }
      const sb = block as SmartTaskBlock;

      let groupKey: string;
      let label: string;
      let subLabel: string | undefined;
      let icon: React.ReactNode | undefined;

      if (groupDimension === 'node') {
        // 按图谱节点分组
        const graphNodeIds = getValidGraphNodeIds(sb.header);
        if (graphNodeIds.length === 0) {
          groupKey = '__unlinked__';
          label = '未关联节点';
          icon = <Inbox size={14} aria-hidden="true" />;
        } else {
          // 在 ProjectDocumentView 分组时，如果绑了多个节点，按第一个节点分组展示，或者可以用逗号拼接
          // 这里为了与原有逻辑尽量保持一致并兼顾多节点，使用第一个节点
          const nodeId = graphNodeIds[0];
          groupKey = nodeId;
          label = nodeById.get(nodeId) ?? '未知节点';
          icon = <Network size={14} aria-hidden="true" />;
        }
      } else {
        // 按时间分组
        const dateStr = sb.header.date || '__none__';
        if (groupByWeek && dateStr !== '__none__') {
          // 按周分组：用该日期所在周的周一作为 key
          const mondayStr = getMondayOfWeek(dateStr);
          const sundayStr = addDays(mondayStr, 6);
          groupKey = mondayStr;
          label = `第 ${formatDate(mondayStr, 'M.D')} ~ ${formatDate(sundayStr, 'M.D')} 周`;
          subLabel = `${weekdayShort(mondayStr)} ~ ${weekdayShort(sundayStr)}`;
          icon = <CalendarDays size={14} aria-hidden="true" />;
        } else {
          groupKey = dateStr;
          label = dateStr === '__none__' ? '未排期' : `${formatDate(dateStr, 'M.D')} ${weekdayShort(dateStr)}`;
          icon = <CalendarDays size={14} aria-hidden="true" />;
        }
      }

      if (!groupMap.has(groupKey)) {
        const group: DateGroup = { key: groupKey, label, subLabel, icon, blocks: [] };
        groupMap.set(groupKey, group);
        groups.push(group);
      }
      groupMap.get(groupKey)!.blocks.push(sb);
    }

    // 如果是按节点分组，对分组进行排序：未关联排在最前面，其他按节点名称排序
    if (groupDimension === 'node') {
      groups.sort((a, b) => {
        if (a.key === '__unlinked__') return -1;
        if (b.key === '__unlinked__') return 1;
        return a.label.localeCompare(b.label);
      });
    }

    return { groups, textBlocks };
  }, [filteredSmartBlocks, groupByWeek, groupDimension, nodeById]);

  // 切换项目/过滤条件时重置预算；空闲时分片补齐剩余卡片
  useEffect(() => {
    setRenderBudget(RENDER_CHUNK);
  }, [task.id, hideCompleted, activeTag, todayOnly, groupDimension, groupByWeek]);
  const totalSmartCount = useMemo(
    () => groupedByDate.groups.reduce((sum, g) => sum + g.blocks.length, 0),
    [groupedByDate],
  );
  const hasBatchDialog = showBatchImport || batchEditBaseline !== null || showProjectShift;
  useEffect(() => {
    if (hasBatchDialog || renderBudget >= totalSmartCount) return;
    let cancelled = false;
    let idleId = 0;
    let timer = 0;
    const grow = () => {
      if (cancelled) return;
      setRenderBudget((prev) => Math.min(prev + RENDER_CHUNK, totalSmartCount));
    };
    if (typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(grow, { timeout: 800 });
    } else {
      timer = window.setTimeout(grow, 120);
    }
    return () => {
      cancelled = true;
      if (idleId) window.cancelIdleCallback(idleId);
      if (timer) window.clearTimeout(timer);
    };
  }, [hasBatchDialog, renderBudget, totalSmartCount]);

  // 按预算切分每组可见卡片（折叠组不占预算）；超预算的只渲染轻量占位，保持拖拽索引连续
  const budgetedGroups = useMemo(() => {
    let remaining = renderBudget;
    return groupedByDate.groups.map((group) => {
      if (collapsedDates.has(group.key)) return { group, visibleCount: group.blocks.length, hiddenCount: 0 };
      const visibleCount = Math.max(0, Math.min(group.blocks.length, remaining));
      remaining -= visibleCount;
      return { group, visibleCount, hiddenCount: group.blocks.length - visibleCount };
    });
  }, [groupedByDate, renderBudget, collapsedDates]);

  const toggleDateCollapse = useCallback((date: string) => {
    setCollapsedDates(prev => {
      const next = new Set(prev);
      if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });
  }, []);

  // ── 统计 ──
  const progress = useMemo(() => computeBlockProgress(blocks), [blocks]);
  const smartBlocks = useMemo(() => getSmartTaskBlocks(blocks), [blocks]);
  const totalDuration = useMemo(
    () => smartBlocks.reduce((sum, b) => sum + (isQuantityTask(b.header) ? 0 : b.header.duration), 0),
    [smartBlocks],
  );

  // ── Block 操作回调 ──

  const handleUpdateHeader = useCallback(
    (blockId: string, patch: Partial<SmartTaskHeader>) => {
      const result = updateProjectTask(task.id, blockId, patch);
      setOperationError('error' in result ? result.error : null);
    },
    [task.id],
  );

  const handleUpdateBody = useCallback(
    (blockId: string, body: string) => {
      // 局部 patch：只更新指定 block 的 body，避免整体覆盖 blocks 数组
      updateBlockBody(task.id, blockId, body);
    },
    [updateBlockBody, task.id],
  );

  const handleDeleteBlock = useCallback(
    (blockId: string) => {
      const result = deleteProjectTask(task.id, blockId);
      setOperationError('error' in result ? result.error : null);
    },
    [task.id],
  );

  const handleDeleteTextBlock = useCallback(
    (blockId: string) => {
      setOperationError(null);
      removeBlock(task.id, blockId);
    },
    [removeBlock, task.id],
  );

  const handleUpdateTextBlock = useCallback(
    (blockId: string, content: string) => {
      // 局部 patch：只更新指定 TextBlock 的 content
      updateTextBlockContent(task.id, blockId, content);
    },
    [updateTextBlockContent, task.id],
  );

  // ── 批量导入确认：把 Excel 解析出的 blocks 追加到当前项目 ──

  const handleBatchImportConfirm = useCallback(
    (
      newBlocks: SmartTaskBlock[],
      target: { taskId: string } | { newTaskName: string; start: string; end: string; tag: string },
    ) => {
      if ('taskId' in target && target.taskId === task.id) {
        // 仅追加 blocks，不修改 task 其他字段（避免覆盖远端并发更新）
        extendTaskBlocks(task.id, newBlocks);
      }
      setShowBatchImport(false);
    },
    [extendTaskBlocks, task.id],
  );

  // ── 批量编辑确认：将修改后的 blocks 整体合并回 task ──
  const handleBatchEditConfirm = useCallback(
    async (rows: ParsedRow[], baselineRows: ParsedRow[]) => {
      if (!batchEditBaseline) return;
      const getLatestTask = () => {
        const { tasks, groups } = useTimelineStore.getState();
        return tasks.find((candidate) => candidate.id === task.id)
          ?? groups.flatMap((group) => group.children).find((candidate) => candidate.id === task.id);
      };
      const latestTask = getLatestTask();
      if (!latestTask) throw new Error('原项目已被删除，无法应用批量修改。');
      const currentBlocks = latestTask.blocks ?? [];
      const mergedBlocks = mergeConcurrentBatchEdit(rows, baselineRows, batchEditBaseline, currentBlocks);
      const currentSmartBlocks = currentBlocks.filter((block): block is SmartTaskBlock => block.type === 'smart-task');
      const editedById = new Map(getSmartTaskBlocks(mergedBlocks).map((block) => [block.id, block]));

      const completedBindingChanges = currentSmartBlocks.flatMap((currentBlock) => {
        const editedBlock = editedById.get(currentBlock.id);
        if (!editedBlock || !currentBlock.header.isCompleted) return [];
        const currentNodeIds = getValidGraphNodeIds(currentBlock.header);
        const nextNodeIds = getValidGraphNodeIds(editedBlock.header);
        const changed = (
          currentNodeIds.some((id) => !nextNodeIds.includes(id))
          || nextNodeIds.some((id) => !currentNodeIds.includes(id))
        );
        return changed ? [{ currentBlock, editedBlock, currentNodeIds, nextNodeIds }] : [];
      });
      let bindingStrategy: CompletedTaskBindingStrategy | null = null;
      if (completedBindingChanges.length > 0) {
        const firstChange = completedBindingChanges[0];
        bindingStrategy = await requestCompletedBindingStrategy({
          currentNodeIds: firstChange.currentNodeIds,
          nextNodeIds: firstChange.nextNodeIds,
          graphNodes: nodes,
        });
        if (!bindingStrategy) return;
        if (getLatestTask()?.blocks !== latestTask.blocks) {
          throw new Error('项目任务刚刚更新，请重新确认批量修改。');
        }
        completedBindingChanges.forEach(({ editedBlock }) => {
          useTimelineStore.getState().updateBlockHeader(
            task.id,
            editedBlock.id,
            {
              graphNodeId: editedBlock.header.graphNodeId,
              graphNodeIds: editedBlock.header.graphNodeIds,
            },
            { bindingStrategy: bindingStrategy! },
          );
        });
      }

      updateTaskBlocks(task.id, mergedBlocks);
      setBatchEditBaseline(null);
    },
    [batchEditBaseline, nodes, updateTaskBlocks, task.id]
  );

  // ── 拖拽排序 & 跨日排期 ──

  const handleDragEnd = useCallback(
    async (result: DropResult) => {
      const { source, destination, draggableId } = result;
      if (!destination) return;
      if (source.droppableId === destination.droppableId && source.index === destination.index) return;

      const blockId = draggableId.replace('block-', '');
      const sourceGroupKey = source.droppableId;
      const destGroupKey = destination.droppableId;

      // 基于最新 store state 操作，避免闭包 stale
      const currentBlocks = useTimelineStore.getState().tasks.find(t => t.id === task.id)?.blocks ?? [];
      const newBlocks = [...currentBlocks];
      const blockIndex = newBlocks.findIndex(b => b.id === blockId);
      if (blockIndex === -1 || newBlocks[blockIndex].type !== 'smart-task') return;
      let bindingStrategy: CompletedTaskBindingStrategy | null = null;

      // 跨组：更新日期或图谱节点
      if (sourceGroupKey !== destGroupKey) {
        if (groupDimension === 'node') {
          let newGraphNodeIds: string[] = [];
          if (destGroupKey !== '__unlinked__') {
            newGraphNodeIds = [destGroupKey]; // 拖拽到一个节点组时，覆盖为其单一节点
          }
          const currentBlock = newBlocks[blockIndex] as SmartTaskBlock;
          if (currentBlock.header.isCompleted) {
            bindingStrategy = await requestCompletedBindingStrategy({
              currentNodeIds: getValidGraphNodeIds(currentBlock.header),
              nextNodeIds: newGraphNodeIds,
              graphNodes: nodes,
            });
            if (!bindingStrategy) return;
          }
          (newBlocks[blockIndex] as SmartTaskBlock) = {
            ...currentBlock,
            header: {
              ...currentBlock.header,
              graphNodeId: newGraphNodeIds[0],
              graphNodeIds: newGraphNodeIds,
            },
          };
        } else {
          let newDate: string | undefined;
          if (destGroupKey === '__none__') {
            newDate = undefined;
          } else {
            newDate = destGroupKey;
            if (groupByWeek) {
              const origDate = (newBlocks[blockIndex] as SmartTaskBlock).header.date;
              if (origDate) {
                const origDayOfWeek = getDayOfWeek(origDate);
                newDate = addDays(destGroupKey, origDayOfWeek === 0 ? 6 : origDayOfWeek - 1);
              }
            }
          }
          (newBlocks[blockIndex] as SmartTaskBlock) = {
            ...newBlocks[blockIndex] as SmartTaskBlock,
            header: {
              ...(newBlocks[blockIndex] as SmartTaskBlock).header,
              ...(newDate !== undefined ? { date: newDate } : { date: undefined }),
            },
          };
        }
      }

      const [moved] = newBlocks.splice(blockIndex, 1);

      const findInsertIndex = (groupKey: string, destIdx: number): number => {
        const groupSmartIds: string[] = [];
        for (const b of currentBlocks) {
          if (b.type !== 'smart-task') continue;
          const sb = b as SmartTaskBlock;
          let bGroupKey: string;
          if (groupDimension === 'node') {
            const ids = getValidGraphNodeIds(sb.header);
            bGroupKey = ids.length > 0 ? ids[0] : '__unlinked__';
          } else {
            const d = sb.header.date || '__none__';
            if (groupByWeek && d !== '__none__') {
              bGroupKey = getMondayOfWeek(d);
            } else {
              bGroupKey = d;
            }
          }
          if (bGroupKey === groupKey) groupSmartIds.push(b.id);
        }

        const adjustedIds = groupSmartIds.filter(id => id !== blockId);

        if (activeTag || hideCompleted) {
          const filteredIds = groupSmartIds.filter(id => {
            const b = currentBlocks.find(bl => bl.id === id) as SmartTaskBlock;
            if (hideCompleted && b.header.isCompleted) return false;
            if (activeTag && b.header.tag !== activeTag) return false;
            return true;
          }).filter(id => id !== blockId);

          const targetId = destIdx < filteredIds.length ? filteredIds[destIdx] : null;
          if (targetId) {
            const idx = newBlocks.findIndex(b => b.id === targetId);
            return idx === -1 ? newBlocks.length : idx;
          }
          const lastId = adjustedIds.length > 0 ? adjustedIds[adjustedIds.length - 1] : null;
          if (lastId) {
            const idx = newBlocks.findIndex(b => b.id === lastId);
            return idx === -1 ? newBlocks.length : idx + 1;
          }
          return newBlocks.length;
        }

        const targetId = destIdx < adjustedIds.length ? adjustedIds[destIdx] : null;
        if (targetId) {
          const idx = newBlocks.findIndex(b => b.id === targetId);
          return idx === -1 ? newBlocks.length : idx;
        }
        const lastId = adjustedIds.length > 0 ? adjustedIds[adjustedIds.length - 1] : null;
        if (lastId) {
          const idx = newBlocks.findIndex(b => b.id === lastId);
          return idx === -1 ? newBlocks.length : idx + 1;
        }
        return newBlocks.length;
      };

      const insertIdx = findInsertIndex(destGroupKey, destination.index);
      newBlocks.splice(insertIdx, 0, moved);

      if (bindingStrategy) {
        const movedTask = moved as SmartTaskBlock;
        useTimelineStore.getState().updateBlockHeader(
          task.id,
          movedTask.id,
          {
            graphNodeId: movedTask.header.graphNodeId,
            graphNodeIds: movedTask.header.graphNodeIds,
          },
          { bindingStrategy },
        );
      }
      updateTaskBlocks(task.id, newBlocks);
    },
    [task.id, groupByWeek, groupDimension, updateTaskBlocks, activeTag, hideCompleted, nodes],
  );

  // ── Slash 命令 ──

  const handleSlashSelect = useCallback(
    (key: string) => {
      if (!slashMenu) return;
      const { blockId } = slashMenu;
      setSlashMenu(null);
      
      const currentBlocks = useTimelineStore.getState().tasks.find(t => t.id === task.id)?.blocks ?? [];
      const blockIndex = currentBlocks.findIndex(b => b.id === blockId);
      if (blockIndex === -1) return;

      const newBlocks = [...currentBlocks];
      const targetBlock = { ...newBlocks[blockIndex] };
      newBlocks[blockIndex] = targetBlock;

      if (targetBlock.type === 'text') {
        const textBlock = targetBlock as TextBlock;
        // Attempt to remove the trailing slash that triggered the menu
        textBlock.content = textBlock.content.replace(/\/$/, '');
      }

      if (key === 'task') {
        const today = todayStr();
        const newBlock: SmartTaskBlock = {
          type: 'smart-task',
          id: genBlockId(),
          header: {
            title: '新任务',
            tag: '默认',
            tagColor: getTagColor('默认'),
            date: today,
            duration: 30,
            isCompleted: false,
            autoSyncEbb: true,
          },
          body: '',
        };
        
        if (targetBlock.type === 'text' && !(targetBlock as TextBlock).content.trim()) {
           newBlocks[blockIndex] = newBlock;
        } else {
           newBlocks.splice(blockIndex + 1, 0, newBlock);
        }
      } else if (key === 'text') {
        const newBlock: TextBlock = {
          type: 'text',
          id: genBlockId(),
          content: '',
        };
        newBlocks.splice(blockIndex + 1, 0, newBlock);
        
        setTimeout(() => {
          const cards = containerRef.current?.querySelectorAll('.tb-content');
          const last = cards?.[cards.length - 1] as HTMLElement | undefined;
          last?.focus();
        }, 100);
      }

      updateTaskBlocks(task.id, newBlocks);
    },
    [task.id, updateTaskBlocks, slashMenu],
  );

  const handleSlashCommandTrigger = useCallback((rect: { top: number; left: number }, blockId: string) => {
    setSlashMenu({ position: rect, blockId });
  }, []);

  // ── ESC 关闭 ──
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const target = e.target as HTMLElement;
        if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable) return;
        if (isFullscreen) {
          setIsFullscreen(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose, isFullscreen]);

  // ── 元信息即时更新 ──
  const handleUpdateTask = useCallback(
    (patch: Partial<Task>) => {
      if (onUpdateTask) onUpdateTask(task.id, patch);
    },
    [task.id, onUpdateTask],
  );

  // 弹窗开合只改变工具栏状态；缓存任务区，避免重建整棵拖拽卡片树。
  const documentBody = useMemo(() => (
    <div className="pdv-body">
      {sortedBlocks.length === 0 ? (
        <div className="pdv-empty">
          <div className="pdv-empty-icon"><FileText size={32} aria-hidden="true" /></div>
          <div className="pdv-empty-text">
            这是一个空白文档。输入 <code>/</code> 触发命令，或点击上方按钮添加内容。
          </div>
        </div>
      ) : filteredSmartBlocks.length === 0 ? (
        <div className="pdv-empty">
          <div className="pdv-empty-icon"><SearchX size={32} aria-hidden="true" /></div>
          <div className="pdv-empty-text">
            当前筛选条件下没有匹配的任务，试试调整过滤条件。
          </div>
        </div>
      ) : (
        <DragDropContext onDragEnd={handleDragEnd}>
          <div className="pdv-layout-content">
            {groupedByDate.textBlocks.length > 0 && (
              <div className="pdv-text-blocks">
                {groupedByDate.textBlocks.map((block) => (
                  <TextBlockCard
                    key={block.id}
                    block={block}
                    onUpdate={handleUpdateTextBlock}
                    onDelete={handleDeleteTextBlock}
                    onSlashCommand={handleSlashCommandTrigger}
                  />
                ))}
              </div>
            )}
            {groupedByDate.groups.length > 0 && (
              <div className="pdv-kanban-board">
                {budgetedGroups.map(({ group, visibleCount }) => {
                  const isCollapsed = collapsedDates.has(group.key);
                  const duration = group.blocks.reduce((s, b) => s + (isQuantityTask(b.header) ? 0 : b.header.duration), 0);
                  const doneCount = group.blocks.filter(b => b.header.isCompleted).length;
                  const today = todayStr();
                  const isToday = groupByWeek
                    ? getMondayOfWeek(today) === group.key
                    : group.key === today;
                  return (
                    <div key={group.key} className="pdv-date-group">
                      <div
                        className={`pdv-date-header ${isToday ? 'pdv-date-header--today' : ''} ${groupByWeek ? 'pdv-date-header--week' : ''}`}
                        onClick={() => toggleDateCollapse(group.key)}
                      >
                        <span className="pdv-date-chevron">
                          {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                        </span>
                        <span className="pdv-date-icon">{group.icon || <CalendarDays size={14} aria-hidden="true" />}</span>
                        <span className="pdv-date-label">{group.label}</span>
                        {group.subLabel && (
                          <span className="pdv-date-sublabel">{group.subLabel}</span>
                        )}
                        <span className="pdv-date-summary">
                          {group.blocks.length}项任务{doneCount > 0 ? `，${doneCount}项已完成` : ''}
                          {duration > 0 ? `，共 ${duration} min` : ''}
                        </span>
                      </div>
                      {!isCollapsed && (
                        <Droppable droppableId={group.key}>
                          {(provided, snapshot) => (
                            <div
                              ref={provided.innerRef}
                              {...provided.droppableProps}
                              className={`pdv-date-tasks ${snapshot.isDraggingOver ? 'pdv-date-tasks--drag-over' : ''}`}
                            >
                              {group.blocks.map((block, idx) => (
                                <Draggable
                                  key={block.id}
                                  draggableId={`block-${block.id}`}
                                  index={idx}
                                >
                                  {(provided, snapshot) => (
                                    <div
                                      data-smart-block-id={block.id}
                                      ref={provided.innerRef}
                                      {...provided.draggableProps}
                                      {...provided.dragHandleProps}
                                      className={`${snapshot.isDragging ? 'pdv-drag-item--dragging' : ''} ${highlightedBlockId === block.id ? 'ring-2 ring-indigo-400 ring-offset-2 rounded-xl' : ''}`}
                                      style={{ ...provided.draggableProps.style, contentVisibility: 'auto', containIntrinsicSize: 'auto 96px' }}
                                    >
                                      {idx < visibleCount ? (
                                        <SmartTaskBlockCard
                                          parentTaskId={task.id}
                                          block={block}
                                          onUpdateHeader={handleUpdateHeader}
                                          onUpdateBody={handleUpdateBody}
                                          onDelete={handleDeleteBlock}
                                          onCommandError={setOperationError}
                                          expandOverride={expandAll}
                                        />
                                      ) : (
                                        <div className="stb-card" aria-hidden="true" style={{ minHeight: 64 }} />
                                      )}
                                    </div>
                                  )}
                                </Draggable>
                              ))}
                              {provided.placeholder}
                            </div>
                          )}
                        </Droppable>
                      )}
                    </div>
                  );
                })}
                {renderBudget < totalSmartCount && (
                  <button
                    type="button"
                    className="pdv-btn"
                    style={{ margin: '12px auto', display: 'block' }}
                    onClick={() => setRenderBudget((prev) => Math.min(prev + RENDER_CHUNK * 2, totalSmartCount))}
                  >
                    加载更多任务（剩余 {totalSmartCount - renderBudget} 项）
                  </button>
                )}
              </div>
            )}
          </div>
        </DragDropContext>
      )}
    </div>
  ), [
    sortedBlocks, filteredSmartBlocks, handleDragEnd, groupedByDate, handleUpdateTextBlock,
    handleDeleteTextBlock, handleSlashCommandTrigger, budgetedGroups, collapsedDates,
    groupByWeek, toggleDateCollapse, highlightedBlockId, task.id, handleUpdateHeader,
    handleUpdateBody, handleDeleteBlock, expandAll, renderBudget, totalSmartCount,
  ]);

  return (
    <aside className={`pdv-container ${isFullscreen ? 'pdv-container--fullscreen' : ''} ${groupDimension === 'node' ? 'pdv-container--node' : ''}`} ref={containerRef}>
      {/* ── 顶部导航栏 ── */}
      <header className="pdv-header">
        <button type="button" className="pdv-back" onClick={onClose} aria-label="关闭项目文档">
          <ArrowLeft size={18} />
        </button>
        <h2 className="pdv-title" title={currentTask.name}>
          <button type="button" className="pdv-title-button" aria-expanded={metaExpanded} onClick={() => setMetaExpanded(!metaExpanded)}>
            <span className="pdv-title-text">{currentTask.name}</span>
            <span className={`pdv-caret ${metaExpanded ? 'pdv-caret--open' : ''}`}>▾</span>
          </button>
        </h2>
        <div className="pdv-header-actions">
          {smartBlocks.length > 0 && (
            <div
              className="pdv-group-toggle"
              role="group"
              aria-label="项目任务分组维度"
              title={groupDimension === 'node' ? '按时间分组' : '按节点分组'}
            >
              <button type="button"
                className={`pdv-group-toggle-opt ${groupDimension === 'time' ? 'pdv-group-toggle-opt--active' : ''}`}
                onClick={() => setGroupDimension('time')}
                aria-pressed={groupDimension === 'time'}
                aria-label="按时间分组"
              >
                <CalendarDays size={14} aria-hidden="true" />
              </button>
              <button type="button"
                className={`pdv-group-toggle-opt ${groupDimension === 'node' ? 'pdv-group-toggle-opt--active' : ''}`}
                onClick={() => setGroupDimension('node')}
                aria-pressed={groupDimension === 'node'}
                aria-label="按节点分组"
              >
                <Network size={14} aria-hidden="true" />
              </button>
            </div>
          )}
          {smartBlocks.length > 0 && groupDimension === 'time' && (
            <button type="button"
              className={`pdv-group-toggle ${groupByWeek ? 'pdv-group-toggle--week' : ''}`}
              onClick={() => setGroupByWeek(prev => !prev)}
              title={groupByWeek ? '按日分组' : '按周分组'}
              aria-label={groupByWeek ? '切换为按日分组' : '切换为按周分组'}
            >
              <span className={`pdv-group-toggle-opt ${!groupByWeek ? 'pdv-group-toggle-opt--active' : ''}`}>日</span>
              <span className={`pdv-group-toggle-opt ${groupByWeek ? 'pdv-group-toggle-opt--active' : ''}`}>周</span>
            </button>
          )}
          <button
            type="button"
            className="pdv-btn"
            onClick={() => setIsFullscreen(!isFullscreen)}
            title={isFullscreen ? "退出全屏" : "全屏显示"}
          >
            {isFullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
          </button>

          <div className="pdv-expand-toggle">
            <button
              ref={moreButtonRef}
              type="button"
              className="pdv-btn"
              onClick={() => setShowExpandMenu(!showExpandMenu)}
              title="更多操作"
            >
              <MoreHorizontal size={16} />
            </button>
            {showExpandMenu && (
              <div className="pdv-expand-menu pdv-more-menu">
                {smartBlocks.length > 0 && (
                  <>
                    <div className="pdv-menu-group-title">展开控制</div>
                    <button
                      type="button"
                      className={`pdv-expand-option ${expandAll === null ? 'pdv-expand-option--active' : ''}`}
                      onClick={() => { setExpandAll(null); setShowExpandMenu(false); }}
                    >
                      默认展开
                    </button>
                    <button
                      type="button"
                      className={`pdv-expand-option ${expandAll === true ? 'pdv-expand-option--active' : ''}`}
                      onClick={() => { setExpandAll(true); setShowExpandMenu(false); }}
                    >
                      全部展开
                    </button>
                    <button
                      type="button"
                      className={`pdv-expand-option ${expandAll === false ? 'pdv-expand-option--active' : ''}`}
                      onClick={() => { setExpandAll(false); setShowExpandMenu(false); }}
                    >
                      全部折叠
                    </button>
                    <div className="pdv-menu-divider" />
                  </>
                )}
                
                <button
                  type="button"
                  className="pdv-expand-option pdv-expand-option--icon"
                  onClick={() => { setShowBatchImport(true); setShowExpandMenu(false); }}
                >
                  <FileSpreadsheet size={14} /> 批量导入
                </button>
                <button
                  type="button"
                  className="pdv-expand-option pdv-expand-option--icon"
                  onClick={() => { setBatchEditBaseline(smartBlocks); setShowExpandMenu(false); }}
                >
                  <ListTree size={14} /> 编辑任务详情
                </button>
                <button
                  type="button"
                  className="pdv-expand-option pdv-expand-option--icon"
                  onClick={() => { setShowProjectShift(true); setShowExpandMenu(false); }}
                >
                  <CalendarRange size={14} /> 批量调整排期
                </button>
              </div>
            )}
          </div>

          <div className="pdv-expand-toggle">
            <button
              type="button"
              className="pdv-btn pdv-btn--primary"
              onClick={() => openProjectTaskCreate({ taskId: task.id, source: 'project' })}
              title="添加任务卡片"
              aria-label="添加任务卡片"
            >
              <Plus size={16} />
            </button>
          </div>
        </div>
      </header>

      {operationError && (
        <div className="pdv-operation-error" role="alert">
          <span>{operationError}</span>
          <button type="button" onClick={() => setOperationError(null)} aria-label="关闭错误提示">×</button>
        </div>
      )}
      {shiftFeedback && (
        <div className="pdv-shift-feedback" role="status" aria-live="polite">
          <span>{shiftFeedback.text}</span>
          <button type="button" onClick={async () => {
            const undone = await useOperationHistory.getState().undo(shiftFeedback.operationId);
            if (undone) {
              setShiftFeedback(null);
              return;
            }
            const entry = useOperationHistory.getState().entries.find((item) => item.id === shiftFeedback.operationId);
            setOperationError(entry?.error ?? '无法撤销：项目或每日安排已经发生后续变化');
          }}>撤销</button>
          <button type="button" onClick={() => setShiftFeedback(null)} aria-label="关闭顺延提示">×</button>
        </div>
      )}

      {/* ── 元信息折叠区 ── */}
      {metaExpanded && (
        <div className="pdv-meta-panel">
          <div className="pdv-meta-row">
            <Calendar size={14} />
            <span>{currentTask.start} ~ {currentTask.end}</span>
            <span className="pdv-meta-chip">
              <Clock size={12} /> {diffDays(currentTask.end, currentTask.start) + 1} 天
            </span>
          </div>
          <TaskMetaEditor
            task={currentTask}
            onUpdate={handleUpdateTask}
            onDelete={onDeleteTask}
          />
        </div>
      )}

      <ProjectDocumentControls
        progress={progress}
        totalDuration={totalDuration}
        tags={uniqueTags}
        hideCompleted={hideCompleted}
        activeTag={activeTag}
        todayOnly={todayOnly}
        onToggleCompleted={() => setHideCompleted((value) => !value)}
        onToggleTag={(tag) => setActiveTag((value) => value === tag ? null : tag)}
        onToggleToday={() => setTodayOnly((value) => !value)}
      />

      {/* ── 文档主体：按日期分组 + 粘性表头 ── */}
      {documentBody}

      {/* ── Slash 命令菜单 ── */}
      {slashMenu && createPortal(
        <SlashCommandMenu
          position={slashMenu.position}
          onSelect={handleSlashSelect}
          onClose={() => setSlashMenu(null)}
        />,
        document.body,
      )}

      {/* ── 批量导入对话框（绑定当前项目，blocks 直接追加） ── */}
      {showBatchImport && createPortal(
        <BatchImportDialog
          fixedTask={currentTask}
          onClose={() => setShowBatchImport(false)}
          onConfirm={handleBatchImportConfirm}
        />,
        document.body,
      )}

      {/* ── 批量编辑对话框 ── */}
      {batchEditBaseline && createPortal(
        <BatchEditDialog
          task={currentTask}
          initialBlocks={batchEditBaseline}
          onClose={() => setBatchEditBaseline(null)}
          onConfirm={handleBatchEditConfirm}
        />,
        document.body,
      )}
      {showProjectShift && (
        <ProjectShiftDialog
          taskId={currentTask.id}
          taskName={currentTask.name}
          onClose={() => setShowProjectShift(false)}
          onApplied={setShiftFeedback}
          returnFocusRef={moreButtonRef}
        />
      )}
    </aside>
  );
};

export default ProjectDocumentView;
