import React from 'react';
import { Draggable, Droppable } from '@hello-pangea/dnd';
import { ArrowDownWideNarrow, ChevronDown, Clock3, GripVertical, ListChecks, ListTodo, PanelRightClose, PanelRightOpen, Search, X } from 'lucide-react';
import type { TaskSource, TimeSlot } from './types';
import { DROPPABLE_COMPACT_POOL, DROPPABLE_POOL, DROPPABLE_POOL_CONTAINER, DROPPABLE_REVIEW_POOL, DROPPABLE_VOCABULARY_POOL } from './dndIds';
import { resolveTaskCategoryTheme } from '@/utils/taskCategoryTheme';
import { isQuantityTask } from '@/utils/blocks';
import BacklogTaskList from '@/components/smartBlock/BacklogTaskList';
import type { BacklogTask } from '@/domain/taskBacklog';
import PlanningTaskIdentity from './PlanningTaskIdentity';
import { usePlanningPosition } from './usePlanningPosition';

export interface DailyPoolItem {
  id: string;
  name: string;
  source: TaskSource;
  color?: string;
  categoryColor?: string;
  detail?: string;
  duration?: number;
  sourceId: string;
  taskKind?: 'standard' | 'vocabulary' | 'quantity';
  /** 复习任务专用：当前轮次 */
  round?: number;
  /** 复习任务专用：总轮次数 */
  totalRounds?: number;
  /** 复习任务专用：分类标签 */
  categoryLabel?: string;
  quantityActual?: number;
  quantityTarget?: number;
  quantityTotal?: number;
  quantityCompleted?: number;
  quantityUnit?: string;
  quantityState?: 'unrecorded' | 'in-progress' | 'achieved' | 'recorded';
  timingLabel?: string;
  urgency?: 'overdue' | 'due' | 'normal';
}

export interface CompletedDailyPoolItem {
  id: string;
  name: string;
  source: TaskSource;
  sourceId: string;
  taskKind?: 'standard' | 'vocabulary' | 'quantity';
  detail?: string;
  color?: string;
  categoryColor?: string;
}

type PoolFilter = 'all' | 'project' | 'review' | 'quantity';

interface DailyTaskPoolProps {
  open: boolean;
  compact: boolean;
  searchRequest: number;
  filter: PoolFilter;
  items: DailyPoolItem[];
  completedItems: CompletedDailyPoolItem[];
  backlogItems: BacklogTask[];
  selectedDate: string;
  showCompleted: boolean;
  checkIsUnlinkedTask: (sourceId: string) => boolean;
  checkIsLinkedTask: (sourceId: string) => boolean;
  onOpenChange: (open: boolean) => void;
  onFilterChange: (filter: PoolFilter) => void;
  onShowCompletedChange: (show: boolean) => void;
  onOpenProjectSource: (sourceId: string) => void;
  onUndoCompleted: (source: TaskSource, sourceId: string) => void;
  onScheduleBacklog: (task: BacklogTask, date: string) => boolean | Promise<boolean>;
  onScheduleSelection: (ids: ReadonlySet<string>, slot: TimeSlot) => void;
  onOpenBacklogTask: (task: BacklogTask) => void;
}

interface PoolGroupProps {
  title: string;
  dotClass: string;
  droppableId: string;
  items: DailyPoolItem[];
  collapsed: boolean;
  selection: ReadonlySet<string> | null;
  onCollapse: () => void;
  onSelect: (id: string) => void;
  checkIsUnlinkedTask: (sourceId: string) => boolean;
  checkIsLinkedTask: (sourceId: string) => boolean;
  onOpenProjectSource: (sourceId: string) => void;
}

const PoolGroup: React.FC<PoolGroupProps> = ({
  title,
  dotClass,
  droppableId,
  items,
  collapsed,
  selection,
  onCollapse,
  onSelect,
  checkIsUnlinkedTask,
  checkIsLinkedTask,
  onOpenProjectSource,
}) => {
  if (items.length === 0) return null;
  return (
    <section className="ds-pool-group">
      <button type="button" className="ds-pool-group-header" aria-expanded={!collapsed}
        aria-controls={`group-${droppableId}`} onClick={onCollapse}>
        <ChevronDown size={13} className="ds-pool-group-chevron" aria-hidden="true" />
        <div className={`ds-pool-group-dot ${dotClass}`} />
        <span className="ds-pool-group-label">{title}</span>
        <span className="ds-pool-group-count">{items.length}</span>
      </button>
      <Droppable droppableId={droppableId}>
        {(provided) => (
          <div id={`group-${droppableId}`} ref={provided.innerRef} {...provided.droppableProps} className="ds-pool-list">
            {!collapsed && items.map((item, index) => (
              <Draggable key={item.id} draggableId={item.id} index={index} isDragDisabled={selection !== null}>
                {(provided, snapshot) => {
                  const unlinked = checkIsUnlinkedTask(item.sourceId);
                  const quantity = isQuantityTask({ taskKind: item.taskKind });
                  const reviewRound = item.round !== undefined && item.totalRounds !== undefined
                    ? `第 ${item.round}/${item.totalRounds} 轮` : '';
                  const durationText = quantity ? `每日投入 ${item.duration ?? 30} 分钟`
                    : item.duration !== undefined ? `${item.duration} 分钟` : '';
                  const info = [
                    item.source === 'review' ? item.categoryLabel : item.detail,
                    reviewRound,
                  ].filter(Boolean).join(' · ');
                  const unit = item.quantityUnit ? ` ${item.quantityUnit}` : '';
                  const done = item.quantityCompleted ?? 0;
                  const total = item.quantityTotal ?? 0;
                  const target = item.quantityTarget;
                  const timing = item.timingLabel && <span className={`ds-pool-timing ds-pool-timing--${item.urgency ?? 'normal'}`}>{item.timingLabel}</span>;
                  return (
                    <div
                      ref={provided.innerRef}
                      {...provided.draggableProps}
                      {...provided.dragHandleProps}
                      data-work-position={item.id}
                      data-selected={selection?.has(item.id) || undefined}
                      className={`ds-pool-item ${snapshot.isDragging ? 'ds-pool-item--dragging' : ''} ${unlinked ? 'ds-pool-item--unlinked' : ''}`}
                      style={provided.draggableProps.style}
                      onClick={() => {
                        if (selection) onSelect(item.id);
                        else if (item.source === 'project') onOpenProjectSource(item.sourceId);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' || item.source !== 'project' || snapshot.isDragging) return;
                        event.preventDefault();
                        onOpenProjectSource(item.sourceId);
                      }}
                    >
                      {selection ? <input type="checkbox" className="ds-pool-select-item" checked={selection.has(item.id)}
                        aria-label={`选择：${item.name}`} onClick={(event) => event.stopPropagation()} onChange={() => onSelect(item.id)} />
                        : <GripVertical className="ds-pool-grip" size={13} aria-hidden="true" />}
                      <span className="ds-task-accent" aria-hidden="true" style={{ backgroundColor: resolveTaskCategoryTheme(item.categoryColor, item.source).accentColor }} />
                      <PlanningTaskIdentity title={item.name} titleClass="ds-pool-item-name"
                        linkState={item.source !== 'project' ? undefined : unlinked ? 'unlinked' : checkIsLinkedTask(item.sourceId) ? 'linked' : undefined}
                        metadata={<>
                          {info && <span title={info}>{info}</span>}
                          {(durationText || timing) && <div className="ds-pool-card-footer">
                            {durationText && <span className="ds-pool-card-duration"><Clock3 size={12} aria-hidden="true" />{durationText}</span>}
                            {timing}
                          </div>}
                          {quantity && <span className="ds-pool-quantity-summary">
                            <span>总进度 {done}/{total}{unit}</span>
                            <span>剩余 {Math.max(0, total - done)}{unit}</span>
                            {target !== undefined && <span>今日目标 {target}{unit}</span>}
                          </span>}
                        </>} />
                    </div>
                  );
                }}
              </Draggable>
            ))}
            {provided.placeholder}
          </div>
        )}
      </Droppable>
    </section>
  );
};

const DailyTaskPool: React.FC<DailyTaskPoolProps> = ({
  open,
  compact,
  searchRequest,
  filter,
  items,
  completedItems,
  backlogItems,
  selectedDate,
  showCompleted,
  checkIsUnlinkedTask,
  checkIsLinkedTask,
  onOpenChange,
  onFilterChange,
  onShowCompletedChange,
  onOpenProjectSource,
  onUndoCompleted,
  onScheduleBacklog,
  onScheduleSelection,
  onOpenBacklogTask,
}) => {
  const [activeTab, setActiveTab] = React.useState<'today' | 'backlog'>('today');
  const [query, setQuery] = React.useState('');
  const deferredQuery = React.useDeferredValue(query);
  const [sort, setSort] = React.useState('priority');
  const [collapsedGroups, setCollapsedGroups] = React.useState<ReadonlySet<string>>(new Set());
  const [batch, setBatch] = React.useState<{ date: string; ids: ReadonlySet<string> } | null>(null);
  const [targetSlot, setTargetSlot] = React.useState<TimeSlot>('morning');
  const selection = batch?.date === selectedDate ? batch.ids : null;
  const selectedCount = selection ? items.filter((item) => selection.has(item.id)).length : 0;
  const toggleSelection = (id: string) => {
    const ids = new Set(selection);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    setBatch({ date: selectedDate, ids });
  };
  const searchRef = React.useRef<HTMLInputElement>(null);
  const poolTrigger = React.useRef<HTMLButtonElement>(null);
  const poolExpand = React.useRef<HTMLButtonElement>(null);
  const poolTabs = React.useRef<HTMLDivElement>(null);
  const poolScrollRef = React.useRef<HTMLDivElement>(null);
  const lastFocusedTask = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (!searchRequest) return;
    setActiveTab('today');
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [searchRequest]);
  const changeVisibility = (next: boolean) => {
    onOpenChange(next);
    requestAnimationFrame(() => {
      if (next) {
        const scroll = poolScrollRef.current;
        const focusedRow = [...(scroll?.querySelectorAll<HTMLElement>('[data-work-position]') ?? [])]
          .find((row) => row.dataset.workPosition === lastFocusedTask.current);
        const target = focusedRow?.matches('[tabindex="0"]') ? focusedRow
          : focusedRow?.querySelector<HTMLElement>('button, input');
        const viewport = scroll && getComputedStyle(scroll).overflowY === 'visible' ? scroll.parentElement : scroll;
        const bounds = viewport?.getBoundingClientRect();
        const targetBox = target?.getBoundingClientRect();
        if (target && targetBox && bounds && targetBox.top >= bounds.top && targetBox.bottom <= bounds.bottom) {
          target.focus({ preventScroll: true });
          return;
        }
        (searchRef.current ?? poolTabs.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]'))?.focus();
      } else {
        const control = poolTrigger.current?.getClientRects().length ? poolTrigger.current : poolExpand.current;
        control?.focus();
      }
    });
  };
  const terms = deferredQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visibleItems = items.filter((item) => {
    const quantity = isQuantityTask({ taskKind: item.taskKind });
    if (filter !== 'all' && (filter === 'quantity' ? !quantity : quantity || item.source !== filter)) return false;
    const label = [item.name, item.detail, item.categoryLabel, item.timingLabel].filter(Boolean).join(' ').toLocaleLowerCase();
    return terms.every((term) => label.includes(term));
  });
  if (sort === 'duration') visibleItems.sort((a, b) => (a.duration ?? 30) - (b.duration ?? 30));
  if (sort === 'name') visibleItems.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const visibleCompleted = completedItems.filter((item) => terms.every((term) => `${item.name} ${item.detail ?? ''}`.toLocaleLowerCase().includes(term)));
  const groups = [
    { id: DROPPABLE_POOL, title: '项目任务', style: 'project', items: visibleItems.filter((item) => item.source === 'project' && !isQuantityTask(item)) },
    { id: DROPPABLE_REVIEW_POOL, title: '复习任务', style: 'review', items: visibleItems.filter((item) => item.source === 'review') },
    { id: DROPPABLE_VOCABULARY_POOL, title: '数量任务', style: 'quantity', items: visibleItems.filter(isQuantityTask) },
  ];
  const totalAvailable = items.length;
  const visibleRowCount = groups.reduce((sum, group) => sum + (collapsedGroups.has(group.id) ? 0 : group.items.length), 0)
    + (showCompleted ? visibleCompleted.length : 0);
  usePlanningPosition(poolScrollRef, open, JSON.stringify([selectedDate, activeTab, deferredQuery, filter, sort]),
    activeTab === 'backlog' ? backlogItems.length : visibleRowCount);

  return (
    <>
      {compact && <Droppable droppableId={DROPPABLE_COMPACT_POOL} isDropDisabled={open}>
        {(provided, snapshot) => <div className="ds-task-pool-trigger-zone" ref={provided.innerRef} {...provided.droppableProps}>
          <button ref={poolTrigger} type="button" className="ds-task-pool-trigger" data-drop-target={snapshot.isDraggingOver || undefined}
            onClick={() => changeVisibility(true)} aria-expanded={open} aria-controls="daily-task-pool">
            <ListTodo size={17} />
            <span>任务池</span>
            <strong>{totalAvailable}</strong>
          </button>
          <div className="ds-task-pool-trigger-placeholder" aria-hidden="true">{provided.placeholder}</div>
        </div>}
      </Droppable>}
      {compact && open && <button type="button" className="ds-task-pool-backdrop" onClick={() => changeVisibility(false)} aria-label="关闭任务池" />}
      <Droppable droppableId={DROPPABLE_POOL_CONTAINER} isDropDisabled={compact && !open}>
        {(provided, snapshot) => (
          <aside
            id="daily-task-pool"
            ref={provided.innerRef}
            {...provided.droppableProps}
            onFocusCapture={(event) => {
              const row = (event.target as HTMLElement).closest<HTMLElement>('[data-work-position]');
              if (row) lastFocusedTask.current = row.dataset.workPosition;
              else if (event.target === searchRef.current) lastFocusedTask.current = undefined;
            }}
            className={`ds-right ${open ? 'ds-right--open' : 'ds-right--collapsed'} ${snapshot.isDraggingOver ? 'ds-right--drop-target' : ''}`}
            aria-label="待安排任务池"
          >
            <div className="ds-pool-collapsed-rail">
              <button ref={poolExpand} type="button" onClick={() => changeVisibility(true)} aria-label={`展开任务池，${totalAvailable} 个待安排任务`}>
                <PanelRightOpen size={18} />
                <strong>{totalAvailable}</strong>
                <span>任务池</span>
              </button>
            </div>
            <div className="ds-pool-content">
              <div className="ds-pool-header">
                <div className="ds-pool-heading">
                  <ListTodo size={17} />
                  <h2 className="ds-pool-title">任务池</h2>
                  <span className="ds-pool-total">{totalAvailable} 个待安排</span>
                </div>
                <button type="button" className="ds-pool-collapse-btn" onClick={() => changeVisibility(false)} aria-label="收起任务池">
                  <PanelRightClose className="ds-pool-collapse-desktop" size={17} />
                  <ChevronDown className="ds-pool-collapse-mobile" size={18} />
                </button>
              </div>
              <div ref={poolTabs} className="ds-pool-tabs" role="tablist" aria-label="任务池类型">
                <button type="button" role="tab" aria-selected={activeTab === 'today'} className={activeTab === 'today' ? 'is-active' : ''} onClick={() => setActiveTab('today')}>
                  待安排 <span>{totalAvailable}</span>
                </button>
                <button type="button" role="tab" aria-selected={activeTab === 'backlog'} className={activeTab === 'backlog' ? 'is-active' : ''} onClick={() => setActiveTab('backlog')}>
                  待排期箱 <span>{backlogItems.length}</span>
                </button>
              </div>
              {activeTab === 'today' && (
                <div className="ds-pool-tools">
                  <div className="ds-pool-search">
                    <Search size={15} aria-hidden="true" />
                    <input ref={searchRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索待安排任务" aria-label="搜索待安排任务" />
                    {query && <button type="button" onClick={() => { setQuery(''); searchRef.current?.focus(); }} aria-label="清除任务搜索"><X size={14} /></button>}
                  </div>
                  <div className="ds-pool-filters" role="group" aria-label="任务池筛选">
                  {(['all', 'project', 'review', 'quantity'] as const).map((value) => (
                    <button key={value} type="button" aria-pressed={filter === value} className={`ds-filter-btn ${filter === value ? 'ds-filter-btn--active' : ''}`} onClick={() => onFilterChange(value)}>
                      {value === 'all' ? '全部' : value === 'project' ? '项目' : value === 'review' ? '复习' : '数量'}
                    </button>
                  ))}
                  {(query.trim() || filter !== 'all') && <span className="ds-pool-filter-count" role="status">{visibleItems.length} 项</span>}
                  </div>
                  <div className="ds-pool-options">
                    <label><ArrowDownWideNarrow size={14} aria-hidden="true" />
                      <select aria-label="待安排任务排序" value={sort} onChange={(event) => setSort(event.target.value)}>
                        <option value="priority">紧急程度</option><option value="duration">预计时长</option><option value="name">任务名称</option>
                      </select>
                    </label>
                    <button type="button" aria-pressed={selection !== null} disabled={totalAvailable === 0}
                      onClick={() => setBatch(selection ? null : { date: selectedDate, ids: new Set() })}>
                      <ListChecks size={14} />{selection ? '取消选择' : '批量安排'}
                    </button>
                  </div>
                </div>
              )}
              <div ref={poolScrollRef} className="ds-pool-scroll">
                {activeTab === 'backlog' ? (
                  <BacklogTaskList
                    tasks={backlogItems}
                    mode="pangea"
                    compact
                    defaultDate={selectedDate}
                    onSchedule={onScheduleBacklog}
                    onOpenTask={onOpenBacklogTask}
                  />
                ) : (
                  <>
                    {groups.map((group) => <PoolGroup key={group.id} title={group.title} dotClass={`ds-pool-group-dot--${group.style}`}
                      droppableId={group.id} items={group.items} selection={selection} collapsed={collapsedGroups.has(group.id)} onSelect={toggleSelection}
                      onCollapse={() => setCollapsedGroups((current) => {
                        const next = new Set(current);
                        if (next.has(group.id)) next.delete(group.id);
                        else next.add(group.id);
                        return next;
                      })}
                      checkIsUnlinkedTask={checkIsUnlinkedTask} checkIsLinkedTask={checkIsLinkedTask} onOpenProjectSource={onOpenProjectSource} />)}
                    {visibleItems.length === 0 && (
                      <div className="ds-pool-empty">
                        <strong>{items.length === 0 ? '暂无待安排任务' : '没有匹配的任务'}</strong>
                        {query && <button type="button" onClick={() => { setQuery(''); searchRef.current?.focus(); }}>清除搜索</button>}
                      </div>
                    )}
                    {visibleCompleted.length > 0 && (
                      <section className="ds-pool-group ds-pool-group--completed">
                        <button type="button" className="ds-pool-completed-toggle" onClick={() => onShowCompletedChange(!showCompleted)} aria-expanded={showCompleted}>
                          <span>今日已完成</span>
                          <span className="ds-pool-group-count">{visibleCompleted.length}</span>
                          <span>{showCompleted ? '收起' : '展开'}</span>
                        </button>
                        {showCompleted && (
                          <div className="ds-pool-list">
                            {visibleCompleted.map((item) => (
                              <div
                                key={item.id}
                                data-work-position={item.id}
                                className="ds-pool-item ds-pool-item--completed"
                              >
                                {item.source === 'project' ? (
                                  <button type="button" className="ds-pool-item-open" onClick={() => onOpenProjectSource(item.sourceId)}>
                                    <span className="ds-pool-item-content">
                                      <span className="ds-pool-item-name" title={item.name}>{item.name}</span>
                                      {item.detail && <span className="ds-pool-item-detail">{item.detail}</span>}
                                    </span>
                                  </button>
                                ) : (
                                  <div className="ds-pool-item-content">
                                    <span className="ds-pool-item-name" title={item.name}>{item.name}</span>
                                    {item.detail && <span className="ds-pool-item-detail">{item.detail}</span>}
                                  </div>
                                )}
                                <button type="button" className="ds-pool-undo-btn" onClick={(event) => { event.stopPropagation(); onUndoCompleted(item.source, item.sourceId); }}>撤销</button>
                              </div>
                            ))}
                          </div>
                        )}
                      </section>
                    )}
                  </>
                )}
                {provided.placeholder}
              </div>
              {activeTab === 'today' && selection && <div className="ds-pool-batch">
                <span aria-live="polite">已选 {selectedCount} 项</span>
                <select value={targetSlot} aria-label="批量安排时段" onChange={(event) => setTargetSlot(event.target.value as TimeSlot)}>
                  <option value="morning">上午</option><option value="afternoon">下午</option><option value="evening">晚上</option>
                </select>
                <button type="button" disabled={selectedCount === 0} onClick={() => {
                  onScheduleSelection(selection, targetSlot);
                  setBatch(null);
                }}>安排所选任务</button>
              </div>}
            </div>
          </aside>
        )}
      </Droppable>
    </>
  );
};

export default React.memo(DailyTaskPool);
