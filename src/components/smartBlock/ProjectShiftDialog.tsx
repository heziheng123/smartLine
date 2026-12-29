import React, { useDeferredValue, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertTriangle, CalendarRange, X } from 'lucide-react';
import { previewProjectShift, resolveShiftProject, shiftProjectSchedule } from '@/services/projectShiftCommands';
import { useTimelineStore } from '@/store';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';

interface ProjectShiftDialogProps {
  taskId: string;
  taskName: string;
  onClose: () => void;
  onApplied: (result: { text: string; operationId: string }) => void;
  returnFocusRef: React.RefObject<HTMLButtonElement>;
}

const actionLabel = (days: number) => days > 0 ? `顺延 ${days} 天` : `提前 ${Math.abs(days)} 天`;
type TaskSort = 'date-asc' | 'date-desc' | 'original';

const ProjectShiftDialog: React.FC<ProjectShiftDialogProps> = ({ taskId, taskName, onClose, onApplied, returnFocusRef }) => {
  const [daysInput, setDaysInput] = useState('1');
  const [days, setDays] = useState(1);
  const [isPending, startTransition] = useTransition();
  const [selectedBlockIds, setSelectedBlockIds] = useState<string[] | null>(null);
  const [taskSort, setTaskSort] = useState<TaskSort>('date-asc');
  const [taskQuery, setTaskQuery] = useState('');
  const [error, setError] = useState('');
  const listParentRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  const task = useTimelineStore((state) => resolveShiftProject(taskId, state));
  const schedules = useDailyScheduleStore((state) => state.schedules);
  onCloseRef.current = onClose;
  useEffect(() => {
    const dialog = dialogRef.current;
    const returnFocus = returnFocusRef.current;
    (searchRef.current ?? dialog)?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !dialog) return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary')]
        .filter((element) => element.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (document.activeElement === dialog || !dialog.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      returnFocus?.focus();
    };
  }, [returnFocusRef]);
  // 天数输入防抖：输入不堵，预览在 transition 中计算
  const changeDays = (value: number) => {
    const clamped = Number.isFinite(value) ? Math.max(-365, Math.min(365, Math.trunc(value))) : 1;
    setDaysInput(String(clamped || 1));
    setError('');
    startTransition(() => setDays(clamped || 1));
  };
  // 全量候选只算一次骨架（selected==null 时复用为预览，避免双重全量计算）
  const basePreviewState = useMemo(() => {
    if (!task) return { preview: null, error: '项目已经不存在，请刷新后重试' };
    try {
      return { preview: previewProjectShift(taskId, days, undefined, { task, schedules }), error: '' };
    } catch (cause) {
      return { preview: null, error: cause instanceof Error ? cause.message : '无法读取项目任务' };
    }
  }, [days, taskId, task, schedules]);
  const candidates = useMemo(() => basePreviewState.preview?.project.tasks ?? [], [basePreviewState]);
  const visibleCandidates = useMemo(() => {
    const query = taskQuery.trim().toLocaleLowerCase();
    const matching = candidates.filter((task) => task.title.toLocaleLowerCase().includes(query));
    if (taskSort === 'original') return matching;
    return matching.map((task, index) => ({ task, index }))
      .sort((a, b) => (taskSort === 'date-asc'
        ? a.task.fromDate.localeCompare(b.task.fromDate)
        : b.task.fromDate.localeCompare(a.task.fromDate)) || a.index - b.index)
      .map(({ task }) => task);
  }, [candidates, taskQuery, taskSort]);
  const selectedSet = useMemo(
    () => {
      const previous = selectedBlockIds && new Set(selectedBlockIds);
      return new Set(candidates.filter((task) => !previous || previous.has(task.blockId)).map((task) => task.blockId));
    },
    [selectedBlockIds, candidates],
  );
  const selectedIds = useMemo(() => [...selectedSet], [selectedSet]);
  const selected = useDeferredValue(selectedIds);
  const previewPending = selected !== selectedIds || isPending;
  const previewState = useMemo(() => {
    if (selectedBlockIds === null || !task) return basePreviewState;
    try {
      return { preview: previewProjectShift(taskId, days, selected, { task, schedules }), error: '' };
    } catch (cause) {
      return { preview: null, error: cause instanceof Error ? cause.message : '无法生成调整预览' };
    }
  }, [basePreviewState, days, selected, selectedBlockIds, taskId, task, schedules]);
  const preview = previewState.preview;
  // O(1) 查表替代渲染期 find
  const nextByBlockId = useMemo(() => {
    const map = new Map<string, (typeof candidates)[number]>();
    for (const item of preview?.project.tasks ?? []) map.set(item.blockId, item);
    return map;
  }, [preview]);
  const selectedCount = selectedSet.size;
  const visibleSelectedCount = visibleCandidates.filter((task) => selectedSet.has(task.blockId)).length;
  const deadlineRisks = preview?.project.tasks.filter((task) => task.exceedsDeadline) ?? [];
  const impactTitle = deadlineRisks.length > 0
    ? (preview?.daily.collisionFallbacks ? '截止风险与时间冲突' : '截止风险')
    : '时间冲突';
  const movedDailyCount = preview
    ? preview.daily.movedSlotItems + preview.daily.movedTimeBlocks + preview.daily.collisionFallbacks
    : 0;
  const allSelected = candidates.length > 0 && selectedCount === candidates.length;

  const toggleTask = (blockId: string) => {
    setSelectedBlockIds((current) => {
      const next = new Set(current ?? candidates.map((task) => task.blockId));
      if (next.has(blockId)) next.delete(blockId);
      else next.add(blockId);
      return [...next];
    });
  };

  const toggleAll = () => setSelectedBlockIds(allSelected ? [] : candidates.map((task) => task.blockId));
  const toggleVisible = () => setSelectedBlockIds((current) => {
    const next = new Set(current ?? candidates.map((task) => task.blockId));
    if (visibleCandidates.every((task) => next.has(task.blockId))) {
      visibleCandidates.forEach((task) => next.delete(task.blockId));
    } else {
      visibleCandidates.forEach((task) => next.add(task.blockId));
    }
    return [...next];
  });

  const apply = () => {
    if (!preview) return;
    const result = shiftProjectSchedule(taskId, days, [...selectedSet], { task: preview.project.previousTask, schedules });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    const collisions = result.preview.daily.collisionFallbacks;
    const action = days > 0 ? '顺延' : '提前';
    onApplied({
      text: `已${action} ${result.preview.project.tasks.length} 个任务和 ${result.preview.daily.movedSlotItems + result.preview.daily.movedTimeBlocks + collisions} 个每日安排${collisions > 0 ? `，${collisions} 个冲突时间块已放入时段` : ''}`,
      operationId: result.operationId,
    });
    onClose();
  };

  return createPortal(
    <div className="psd-overlay" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section ref={dialogRef} className="psd-dialog" role="dialog" aria-modal="true" aria-label="批量调整排期" tabIndex={-1}>
        <header className="psd-header">
          <div>
            <span><CalendarRange size={15} />批量调整排期</span>
            <h2 title={taskName}>{taskName}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭批量调整排期"><X size={18} /></button>
        </header>

        <div className="psd-body">
          <section className="psd-adjustment" aria-label="调整天数">
            <span>调整日期</span>
            <div className="psd-presets" role="group" aria-label="调整天数">
              {[-7, -3, -1, 1, 3, 7].map((value) => (
                <button type="button" key={value} className={days === value ? 'is-active' : ''} onClick={() => changeDays(value)}>
                  {actionLabel(value)}
                </button>
              ))}
              <label>
                自定义
                <input
                  type="number"
                  min={-365}
                  max={365}
                  value={daysInput}
                  aria-label="自定义调整天数"
                  onChange={(event) => {
                    setDaysInput(event.target.value);
                    changeDays(Number(event.target.value));
                  }}
                />
                天
              </label>
            </div>
          </section>

          <section className="psd-task-section" aria-label="选择要调整的任务">
            <div className="psd-task-section-header">
              <div className="psd-task-heading"><strong>选择任务</strong><small>已选 {selectedCount} / {candidates.length} 个可调整任务{previewPending ? ' · 预览更新中…' : ''}</small></div>
              <div className="psd-task-controls">
                {candidates.length > 0 && <>
                  <input
                    ref={searchRef}
                    type="search"
                    aria-label="查找任务"
                    placeholder="查找任务标题"
                    value={taskQuery}
                    onChange={(event) => {
                      setTaskQuery(event.target.value);
                      listParentRef.current?.scrollTo({ top: 0 });
                    }}
                  />
                  <select
                    aria-label="任务排序"
                    value={taskSort}
                    onChange={(event) => {
                      setTaskSort(event.target.value as TaskSort);
                      listParentRef.current?.scrollTo({ top: 0 });
                    }}
                  >
                    <option value="date-asc">日期升序</option>
                    <option value="date-desc">日期降序</option>
                    <option value="original">原始顺序</option>
                  </select>
                </>}
                {taskQuery.trim() && <small>匹配 {visibleCandidates.length} 项 · 已选 {visibleSelectedCount} 项</small>}
                {taskQuery.trim() && visibleCandidates.length > 0 && (
                  <button type="button" onClick={toggleVisible}>
                    {visibleSelectedCount === visibleCandidates.length ? '取消选择结果' : '选择当前结果'}
                  </button>
                )}
                <button type="button" onClick={toggleAll} disabled={candidates.length === 0}>
                  {taskQuery.trim() ? (allSelected ? '取消全选全部' : '全选全部') : (allSelected ? '取消全选' : '全选')}
                </button>
              </div>
            </div>
            {candidates.length === 0 ? (
              <p className="psd-empty">没有可调整的任务。已完成、未排期及数量任务会保留原状。</p>
            ) : visibleCandidates.length === 0 ? (
              <p className="psd-empty">没有匹配的任务，已选任务仍会保留。</p>
            ) : (
              <ShiftTaskList
                candidates={visibleCandidates}
                selectedSet={selectedSet}
                nextByBlockId={nextByBlockId}
                onToggle={toggleTask}
                listParentRef={listParentRef}
              />
            )}
          </section>

          {preview && (preview.daily.collisionFallbacks > 0 || deadlineRisks.length > 0) && (
            <details className="psd-impact-details">
              <summary>查看{impactTitle}（{deadlineRisks.length + preview.daily.collisionFallbacks} 项）</summary>
              <div>
                {preview.daily.collisionFallbacks > 0 && <div className="psd-warning"><AlertTriangle size={15} />{preview.daily.collisionFallbacks} 个时间块在新日期发生冲突，将保留在对应的上午、下午或晚上时段。</div>}
                {deadlineRisks.length > 0 && (
                  <div className="psd-risk-list">
                    <strong><AlertTriangle size={15} />调整后晚于截止日期</strong>
                    {deadlineRisks.slice(0, 5).map((task) => <div key={task.blockId}><span>{task.title}</span><em>{task.toDate} ＞ {task.deadline}</em></div>)}
                    {deadlineRisks.length > 5 && <small>另有 {deadlineRisks.length - 5} 个任务</small>}
                  </div>
                )}
              </div>
            </details>
          )}
          {(error || previewState.error) && <div className="psd-error" role="alert">{error || previewState.error}</div>}
        </div>

        <footer className="psd-footer">
          {preview && (
            <>
              <div className="psd-summary" aria-label="批量调整预览">
                <div><strong>{preview.project.tasks.length}</strong><span>个任务将{days > 0 ? '顺延' : '提前'}</span></div>
                <div><strong>{movedDailyCount}</strong><span>个每日安排将移动</span></div>
                <div className={deadlineRisks.length > 0 ? 'is-warning' : ''}><strong>{deadlineRisks.length}</strong><span>个截止日期风险</span></div>
              </div>
              <div className="psd-project-impact">
                <span>项目日期</span>
                <span className="psd-impact-range">{preview.project.previousTask.start}—{preview.project.previousTask.end}</span>
                {preview.project.projectRangeMoved
                  ? <><span aria-hidden="true">→</span><span className="psd-impact-range is-new">{preview.project.shiftedStart}—{preview.project.shiftedEnd}</span></>
                  : <strong>保持不变</strong>}
              </div>
            </>
          )}
          <div className="psd-footer-actions">
            <span>确认后可立即撤销本次调整</span>
            <div>
              <button type="button" onClick={onClose}>取消</button>
              <button type="button" className="is-primary" disabled={!preview || previewPending || selectedCount === 0} onClick={apply}>确认{actionLabel(days)}</button>
            </div>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
};

type ShiftCandidate = { blockId: string; title: string; fromDate: string; toDate: string };

function ShiftTaskList({ candidates, selectedSet, nextByBlockId, onToggle, listParentRef }: {
  candidates: ShiftCandidate[];
  selectedSet: Set<string>;
  nextByBlockId: Map<string, { toDate: string; deadline?: string; exceedsDeadline?: boolean }>;
  onToggle: (blockId: string) => void;
  listParentRef: React.RefObject<HTMLDivElement>;
}) {
  const rowVirtualizer = useVirtualizer({
    count: candidates.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => 52,
    overscan: 8,
  });
  return (
    <div ref={listParentRef} className="psd-task-list">
      <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
          const task = candidates[virtualRow.index];
          const checked = selectedSet.has(task.blockId);
          const next = nextByBlockId.get(task.blockId);
          return (
            <label
              key={task.blockId}
              className={checked ? 'is-selected' : ''}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${virtualRow.start}px)` }}
            >
              <input type="checkbox" checked={checked} onChange={() => onToggle(task.blockId)} />
              <span className="psd-task-copy">
                <strong title={task.title}>{task.title}</strong>
                <small className="psd-task-date">
                  <time dateTime={task.fromDate}>{task.fromDate}</time>
                  {checked ? <> <span aria-hidden="true">→</span> <time className="psd-task-next" dateTime={next?.toDate ?? task.toDate}>{next?.toDate ?? task.toDate}</time></> : <span className="psd-task-unchanged">（不调整）</span>}
                </small>
              </span>
              {checked && next?.exceedsDeadline && <em>超过截止 {next.deadline}</em>}
            </label>
          );
        })}
      </div>
    </div>
  );
}

export default ProjectShiftDialog;
