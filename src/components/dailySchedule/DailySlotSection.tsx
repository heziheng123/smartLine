import React from 'react';
import { Draggable, Droppable } from '@hello-pangea/dnd';
import { ArchiveRestore, Check, GripVertical, Hash, MoreHorizontal, Plus, X } from 'lucide-react';
import type { ScheduledItem, TimeSlotConfig } from './types';
import TimeSlotIcon from './TimeSlotIcon';
import { droppableIdForSlot } from './dndIds';
import { resolveTaskCategoryTheme } from '@/utils/taskCategoryTheme';
import PlanningTaskIdentity from './PlanningTaskIdentity';

interface SlotStats {
  total: number;
  completed: number;
  totalDuration: number;
  availableMinutes: number;
}

export type PlanningSlotItem = ScheduledItem & { reviewOverdue?: boolean };

interface DailySlotSectionProps {
  config: TimeSlotConfig;
  items: PlanningSlotItem[];
  fixedEvents: React.ReactNode;
  stats: SlotStats;
  current: boolean;
  insertionIndex?: number;
  addingFree: boolean;
  freeItemName: string;
  freeItemDuration: number;
  freeInputRef: React.RefObject<HTMLInputElement>;
  getVirtualTime: (itemId: string) => string;
  isQuantitySource: (sourceId: string) => boolean;
  checkIsUnlinkedTask: (sourceId: string) => boolean;
  checkIsLinkedTask: (sourceId: string) => boolean;
  onOpenProjectSource: (sourceId: string) => void;
  onOpenParentProject: (sourceId: string) => void;
  onOpenProjectDocument: (sourceId: string) => void;
  onViewWeekPosition: (sourceId: string) => void;
  onViewKnowledgeNode: (sourceId: string) => void;
  onOpenReviewPlan: (sourceId: string) => void;
  onToggleItem: (itemId: string) => void;
  onRecordQuantityTarget: (itemId: string, target: number) => void;
  onRemoveItem: (itemId: string) => void;
  onReturnToBacklog: (itemId: string) => void;
  onStartAddFree: () => void;
  onPoolOpen: () => void;
  onFreeItemNameChange: (value: string) => void;
  onFreeItemDurationChange: (value: number) => void;
  onSubmitFree: () => void;
  onCancelFree: () => void;
}

const DailySlotSection: React.FC<DailySlotSectionProps> = ({
  config,
  items,
  fixedEvents,
  stats,
  current,
  insertionIndex,
  addingFree,
  freeItemName,
  freeItemDuration,
  freeInputRef,
  getVirtualTime,
  isQuantitySource,
  checkIsUnlinkedTask,
  checkIsLinkedTask,
  onOpenProjectSource,
  onOpenParentProject,
  onOpenProjectDocument,
  onViewWeekPosition,
  onViewKnowledgeNode,
  onOpenReviewPlan,
  onToggleItem,
  onRecordQuantityTarget,
  onRemoveItem,
  onReturnToBacklog,
  onStartAddFree,
  onFreeItemNameChange,
  onFreeItemDurationChange,
  onSubmitFree,
  onCancelFree,
  onPoolOpen,
}) => {
  const loadRatio = stats.totalDuration / Math.max(1, stats.availableMinutes);
  const loadState = stats.totalDuration === 0
    ? 'empty'
    : loadRatio > 1
      ? 'overload'
      : loadRatio > 0.72
        ? 'balanced'
        : 'open';
  const formatMinutes = (minutes: number) => {
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  };
  const remaining = stats.availableMinutes - stats.totalDuration;
  const loadLabel = remaining < 0 ? `超额 ${formatMinutes(-remaining)}` : `可再排 ${formatMinutes(remaining)}`;
  const firstPreciseIndex = items.findIndex((item) => item.id.startsWith('virtual-block-'));
  const lastInsertionIndex = firstPreciseIndex < 0 ? items.length : firstPreciseIndex;
  const insertion = insertionIndex === undefined ? undefined : Math.min(insertionIndex, lastInsertionIndex);

  return (
    <section className="ds-slot-section" data-current={current || undefined} aria-labelledby={`ds-slot-title-${config.slot}`}>
      <div className="ds-slot-header">
        <div className="ds-slot-title">
          <span className={`ds-slot-icon ds-slot-icon--${config.slot}`}><TimeSlotIcon slot={config.slot} /></span>
          <div className="ds-slot-name" id={`ds-slot-title-${config.slot}`}>
            <h3>{config.label}</h3>
            <span className="ds-slot-time">
            {String(config.startHour).padStart(2, '0')}:00 – {String(config.endHour).padStart(2, '0')}:00
            </span>
          </div>
          {current && <span className="ds-slot-current">当前时段</span>}
        </div>
        <div className="ds-slot-capacity" aria-label={`${config.label}已安排 ${formatMinutes(stats.totalDuration)}，可规划 ${formatMinutes(stats.availableMinutes)}，${loadLabel}`}>
          <div className="ds-slot-capacity-copy">
            <span className="ds-slot-capacity-count" title="已完成 / 已安排">{stats.completed}/{stats.total} 项</span>
            <span>占用 {formatMinutes(stats.totalDuration)}</span>
          </div>
          <span className="ds-slot-capacity-track" aria-hidden="true">
            <span
              className={`ds-slot-capacity-fill ds-slot-capacity-fill--${loadState}`}
              style={{ width: `${Math.min(100, Math.round(loadRatio * 100))}%` }}
            />
          </span>
          <span className={`ds-slot-load-badge ds-slot-load-badge--${loadState}`}>{loadLabel}</span>
        </div>
      </div>
      {fixedEvents}
      <Droppable droppableId={droppableIdForSlot(config.slot)}>
        {(provided, snapshot) => (
          <div
            ref={provided.innerRef}
            {...provided.droppableProps}
            data-testid={`daily-slot-${config.slot}`}
            className={`ds-slot-dropzone ${snapshot.isDraggingOver ? 'ds-slot-dropzone--active' : ''} ${items.length === 0 ? 'ds-slot-dropzone--empty' : ''}`}
          >
            {items.length === 0 && <div className="ds-slot-drop-hint">
              <span>{snapshot.isDraggingOver ? `放到${config.label}` : fixedEvents ? '暂无任务' : '暂无安排'}</span>
              <small>可将任务拖到这里</small>
            </div>}
            {items.map((item, index) => {
              const quantity = isQuantitySource(item.sourceId);
              const unlinked = checkIsUnlinkedTask(item.sourceId);
              const virtual = item.id.startsWith('virtual-block-');
              const duration = virtual ? getVirtualTime(item.id) : item.duration || item.source === 'review' ? `${item.duration ?? 30} 分钟` : '';
              const category = item.source === 'review' ? (item.detail || '复习') : item.detail || (item.source === 'free' ? '生活安排' : '项目');
              const metadata = [category, duration].filter(Boolean).join(' · ');
              const quantityPercent = Math.min(100, Math.round((item.quantityCompleted ?? 0) / Math.max(1, item.quantityTotal ?? 1) * 100));
              return (
                <Draggable key={item.id} draggableId={item.id} index={index} isDragDisabled={virtual}>
                  {(provided, snapshot) => (
                    <div
                      ref={provided.innerRef}
                      {...provided.draggableProps}
                      data-schedule-item-id={item.id}
                      data-work-position={item.id}
                      data-insert-before={snapshot.isDragging ? undefined : insertion === index || undefined}
                      data-item-kind={quantity ? 'quantity' : item.source}
                      className={`ds-item ${quantity ? 'ds-item--quantity' : ''} ${item.completed ? 'ds-item--completed' : ''} ${snapshot.isDragging ? 'ds-item--dragging' : ''} ${virtual ? 'ds-item--virtual' : ''} ${unlinked ? 'ds-item--unlinked' : ''} ${item.source === 'free' ? 'ds-item--free' : ''}`}
                      style={provided.draggableProps.style}
                      onClick={() => { if (item.source === 'project') onOpenProjectSource(item.sourceId); }}
                    >
                      <span className="ds-task-accent" aria-hidden="true" style={quantity || item.source === 'review' ? undefined : { backgroundColor: resolveTaskCategoryTheme(item.categoryColor, item.source).accentColor }} />
                      {virtual ? <span className="ds-item-grip" aria-hidden="true" /> : <div className="ds-item-grip" {...provided.dragHandleProps}><GripVertical size={13} /></div>}
                      {quantity ? <span className="ds-item-quantity-symbol" aria-label="数量任务"><Hash size={14} /></span> : (
                        <button type="button" className={`ds-item-check ${item.completed ? 'ds-item-check--done' : ''}`} onClick={(event) => { event.stopPropagation(); onToggleItem(item.id); }} aria-label={item.completed ? `取消完成：${item.name}` : `完成：${item.name}`}>
                          <Check size={13} />
                        </button>
                      )}
                      <div className="ds-item-content">
                        <PlanningTaskIdentity title={item.name} titleClass="ds-item-name" metadata={<>
                          <span title={metadata}>{metadata}</span>
                          {item.reviewOverdue && <span className="ds-review-overdue">已逾期</span>}
                        </>}
                          linkState={item.source === 'free' ? undefined : unlinked ? 'unlinked' : checkIsLinkedTask(item.sourceId) ? 'linked' : undefined}
                          onOpen={item.source === 'project' ? () => onOpenProjectSource(item.sourceId) : undefined} />
                      </div>
                      {quantity && (
                        <div
                          className={`ds-item-quantity-inline ds-item-quantity-inline--${item.quantityState ?? 'unrecorded'}`}
                          title={`今日 ${item.quantityActual ?? 0}${item.quantityTarget !== undefined ? `/${item.quantityTarget}` : ''} ${item.quantityUnit} · 总进度 ${item.quantityCompleted ?? 0}/${item.quantityTotal ?? 0} ${item.quantityUnit} · 剩余 ${Math.max(0, (item.quantityTotal ?? 0) - (item.quantityCompleted ?? 0))} ${item.quantityUnit}`}
                        >
                          <span className="ds-item-quantity-metric ds-item-quantity-metric--today"><Hash size={11} />今日 <strong>{item.quantityActual ?? 0}{item.quantityTarget !== undefined ? `/${item.quantityTarget}` : ''} {item.quantityUnit}</strong></span>
                          <span className="ds-item-quantity-metric ds-item-quantity-metric--total">总 <strong>{item.quantityCompleted ?? 0}/{item.quantityTotal ?? 0} {item.quantityUnit}</strong></span>
                          <span className="ds-item-quantity-mini-progress" role="progressbar" aria-label="数量任务累计进度" aria-valuenow={quantityPercent}><span style={{ width: `${quantityPercent}%` }} /></span>
                          {item.quantityTarget !== undefined && (item.quantityActual ?? 0) < item.quantityTarget && (
                            <button
                              type="button"
                              className="ds-item-quantity-quick"
                              aria-label={(item.quantityActual ?? 0) > 0 ? `补到 ${item.quantityTarget} ${item.quantityUnit}` : `按目标记录 ${item.quantityTarget} ${item.quantityUnit}`}
                              title={(item.quantityActual ?? 0) > 0 ? `补到 ${item.quantityTarget} ${item.quantityUnit}` : `按目标记录 ${item.quantityTarget} ${item.quantityUnit}`}
                              onClick={(event) => { event.stopPropagation(); onRecordQuantityTarget(item.id, item.quantityTarget!); }}
                            >
                              {(item.quantityActual ?? 0) > 0 ? `补${Math.max(0, item.quantityTarget - (item.quantityActual ?? 0))}` : `+${item.quantityTarget}`}
                            </button>
                          )}
                          <button
                            type="button"
                            className="ds-item-quantity-edit"
                            aria-label={(item.quantityActual ?? 0) > 0 ? '编辑记录' : '自定义数量'}
                            title={(item.quantityActual ?? 0) > 0 ? '编辑今日数量' : '记录今日数量'}
                            onClick={(event) => { event.stopPropagation(); onToggleItem(item.id); }}
                          >
                            {(item.quantityActual ?? 0) > 0 ? '编辑' : '记录'}
                          </button>
                        </div>
                      )}
                      <div className="ds-item-actions">
                      {item.source === 'project' && (
                        <details className="ds-item-menu" onClick={(event) => event.stopPropagation()}>
                          <summary aria-label={`任务菜单：${item.name}`} title="任务菜单">
                            <MoreHorizontal size={14} />
                          </summary>
                          <div role="menu">
                            <button type="button" role="menuitem" onClick={() => onOpenParentProject(item.sourceId)}>
                              打开所属项目
                            </button>
                            <button type="button" role="menuitem" onClick={() => onOpenProjectDocument(item.sourceId)}>
                              查看项目文档
                            </button>
                            <button type="button" role="menuitem" onClick={() => onViewWeekPosition(item.sourceId)}>
                              查看本周位置
                            </button>
                            {!quantity && !item.completed && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={(event) => {
                                event.stopPropagation();
                                onReturnToBacklog(item.id);
                              }}
                            >
                              <ArchiveRestore size={13} />移回待排期箱
                            </button>
                            )}
                          </div>
                        </details>
                      )}
                      {item.source === 'review' && (
                        <details className="ds-item-menu" onClick={(event) => event.stopPropagation()}>
                          <summary aria-label={`复习任务菜单：${item.name}`} title="复习任务菜单">
                            <MoreHorizontal size={14} />
                          </summary>
                          <div role="menu">
                            <button type="button" role="menuitem" onClick={() => onViewKnowledgeNode(item.sourceId)}>
                              查看知识节点
                            </button>
                            <button type="button" role="menuitem" onClick={() => onOpenReviewPlan(item.sourceId)}>
                              打开复习计划
                            </button>
                          </div>
                        </details>
                      )}
                      <button type="button" className="ds-item-delete" onClick={(event) => { event.stopPropagation(); onRemoveItem(item.id); }} aria-label={`移出安排：${item.name}`}><X size={13} /></button>
                      </div>
                    </div>
                  )}
                </Draggable>
              );
            })}
            {provided.placeholder}
            {items.length > 0 && insertion === items.length && <span className="ds-insertion-end" aria-hidden="true" />}
            {addingFree ? (
              <div
                className="ds-slot-add-free-input-wrap"
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onSubmitFree();
                }}
              >
                <input
                  ref={freeInputRef}
                  type="text"
                  className="ds-slot-add-free-input"
                  placeholder="输入生活安排..."
                  value={freeItemName}
                  onChange={(event) => onFreeItemNameChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') onSubmitFree();
                    if (event.key === 'Escape') onCancelFree();
                  }}
                />
                <select
                  className="ds-slot-add-free-duration"
                  value={freeItemDuration}
                  aria-label="生活安排预计时长"
                  onChange={(event) => onFreeItemDurationChange(Number(event.target.value))}
                >
                  {[15, 30, 45, 60, 90].map((value) => <option key={value} value={value}>{value} 分钟</option>)}
                </select>
              </div>
            ) : (
              <div className="ds-slot-add-actions">
                <button type="button" className="ds-slot-empty-add" onClick={onPoolOpen} aria-label={`${config.label}从任务池选择事项`}><Plus size={14} />添加事项</button>
                <button type="button" className="ds-slot-add-free-btn" onClick={onStartAddFree}>添加生活安排</button>
              </div>
            )}
          </div>
        )}
      </Droppable>
    </section>
  );
};

export default React.memo(DailySlotSection);
