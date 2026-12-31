import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { CalendarDays, ChevronDown, Clock3, Flag, List, PanelLeftClose, Plus, Upload, X } from 'lucide-react';
import { minutesToTime, snapToQuarter, timeToMinutes } from '@/components/dailySchedule/conversion';
import type { TimeBlock } from '@/components/dailySchedule/types';
import { buildHomeEventTimeline, getEventTimelineGaps } from '@/domain/homeEventTimeline';
import type { Milestone } from '@/types';
import styles from './HomeView.module.css';

const VIEW_KEY = 'smartline-home-event-view';
type EventMode = 'list' | 'timeline';

function readMode(): EventMode {
  try {
    return localStorage.getItem(VIEW_KEY) === 'timeline' ? 'timeline' : 'list';
  } catch {
    return 'list';
  }
}

interface HomeEventsProps {
  events: TimeBlock[];
  blocks?: TimeBlock[];
  selectedEventId?: string;
  onSelectEvent: (id: string | null) => void;
  convertible: TimeBlock[];
  milestones: Milestone[];
  title: string;
  clock?: string;
  ready: boolean;
  active: boolean;
  focusId?: string;
  requestId?: number;
  onAddEvent: (times?: Pick<TimeBlock, 'startTime' | 'endTime'>) => void;
  onImport: () => void;
  onEditEvent: (event: TimeBlock) => void;
  onEditMilestone: (milestone: Milestone) => void;
  onClose?: () => void;
  onCollapse?: () => void;
}

export default function HomeEvents({
  events, blocks = events, selectedEventId, onSelectEvent, convertible, milestones, title, clock, ready, active, focusId, requestId, onAddEvent, onImport, onEditEvent, onEditMilestone, onClose, onCollapse,
}: HomeEventsProps) {
  const titleId = useId();
  const detailsId = useId();
  const [mode, setMode] = useState<EventMode>(readMode);
  const selectedEvent = events.find((event) => event.id === selectedEventId);
  const detailRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const handledRequest = useRef<number | undefined>(undefined);
  const timeline = useMemo(() => {
    if (mode !== 'timeline' || !ready) return null;
    const occupied = buildHomeEventTimeline(blocks, clock);
    return occupied ?? { start: 480, end: 1200, now: timeToMinutes(clock), ticks: [480, 600, 720, 840, 960, 1080, 1200], placements: [] };
  }, [blocks, clock, mode, ready]);
  const gaps = useMemo(() => timeline ? getEventTimelineGaps(blocks, timeline.start, timeline.end) : [], [blocks, timeline]);

  useEffect(() => {
    if (!active || requestId === undefined || handledRequest.current === requestId || !focusId || !ready) return;
    const trigger = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-event-id]') ?? [])]
      .find((button) => button.dataset.eventId === focusId);
    if (!trigger) return;
    handledRequest.current = requestId;
    triggerRef.current = trigger;
    onSelectEvent(focusId);
    trigger.focus();
  }, [active, events, focusId, mode, onSelectEvent, ready, requestId]);

  const changeMode = (nextMode: EventMode) => {
    setMode(nextMode);
    try {
      localStorage.setItem(VIEW_KEY, nextMode);
    } catch {
      // The current session can still switch between views.
    }
  };

  const selectEvent = (event: TimeBlock, trigger: HTMLButtonElement, revealDetails = false) => {
    triggerRef.current = trigger;
    const willOpen = selectedEvent?.id !== event.id;
    onSelectEvent(willOpen ? event.id : null);
    if (willOpen && revealDetails) {
      requestAnimationFrame(() => {
        detailRef.current?.focus({ preventScroll: true });
        detailRef.current?.scrollIntoView({ block: 'nearest' });
      });
    }
  };

  const closeDetails = () => {
    onSelectEvent(null);
    const trigger = triggerRef.current?.isConnected ? triggerRef.current
      : [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-event-id]') ?? [])]
          .find((button) => button.dataset.eventId === selectedEvent?.id);
    trigger?.focus();
  };

  const details = selectedEvent && <div id={detailsId} ref={detailRef} className={styles.eventDetails} tabIndex={-1}
    role="region" aria-label={`${selectedEvent.name}详情`}>
    {mode === 'timeline' && <div className={styles.eventDetailTitle}>
      <strong>{selectedEvent.name}</strong>
      <button type="button" className={styles.textButton} onClick={closeDetails}>收起</button>
    </div>}
    {mode === 'timeline' && <small>{selectedEvent.startTime}–{selectedEvent.endTime}{selectedEvent.event?.location ? ` · ${selectedEvent.event.location}` : ''}</small>}
    {mode === 'list' && selectedEvent.event?.location && <small className={styles.compactLocation}>{selectedEvent.event.location}</small>}
    {selectedEvent.detail && <p>{selectedEvent.detail}</p>}
    {(selectedEvent.occurrence || selectedEvent.event?.reminderMinutes !== undefined) && <small>
      {selectedEvent.occurrence && '重复事件'}
      {selectedEvent.occurrence && selectedEvent.event?.reminderMinutes !== undefined && ' · '}
      {selectedEvent.event?.reminderMinutes === 0 ? '开始时提醒'
        : selectedEvent.event?.reminderMinutes === 1440 ? '提前 1 天提醒'
          : selectedEvent.event?.reminderMinutes ? `提前 ${selectedEvent.event.reminderMinutes} 分钟提醒` : ''}
    </small>}
    <button type="button" className={styles.textButton} onClick={() => onEditEvent(selectedEvent)}>编辑事件</button>
  </div>;

  function renderEventRow(event: TimeBlock, key = event.id) {
    const isSelected = selectedEvent?.id === event.id;
    return <div className={styles.event} key={key} data-ended={(clock && event.endTime <= clock) || undefined}>
      <button type="button" className={styles.eventRow} aria-expanded={isSelected}
        aria-controls={isSelected ? detailsId : undefined} data-event-id={event.id}
        onClick={(click) => selectEvent(event, click.currentTarget, mode === 'timeline')}>
        <span className={styles.eventTime}>{event.startTime}<small>{event.endTime}</small></span>
        <span className={styles.eventDot} aria-hidden="true" />
        <span className={styles.eventName}><strong>{event.name}</strong>{event.event?.location && <small className={styles.rowLocation}>{event.event.location}</small>}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {mode === 'list' && isSelected && details}
    </div>;
  }

  return <section className={styles.panel} aria-labelledby={titleId}>
    <header className={styles.eventsHeader}>
      <div className={styles.panelHeader}>
        <div><h2 id={titleId}>{title}</h2>
          <small>{ready ? <>{events.length} 场{milestones.length > 0 ? ` · ${milestones.length} 项里程碑` : ''}</> : '加载中'}</small></div>
        {onClose && <button type="button" className={styles.closeDrawer} onClick={onClose} aria-label="关闭事件侧栏"><X size={16} /></button>}
        {onCollapse && <button type="button" className={styles.collapseRail} onClick={onCollapse} aria-label="收起事件栏" title="收起事件栏"><PanelLeftClose size={16} /></button>}
      </div>
      <div className={styles.eventActions}>
        <div className={styles.eventModes} role="group" aria-label={`${title}展示方式`}>
          <button type="button" aria-pressed={mode === 'list'} onClick={() => changeMode('list')}><List size={14} aria-hidden="true" />列表</button>
          <button type="button" aria-pressed={mode === 'timeline'} onClick={() => changeMode('timeline')}><Clock3 size={14} aria-hidden="true" />时间线</button>
        </div>
        <div className={styles.eventCommands}>
          <button type="button" className={styles.importCalendar} onClick={onImport} disabled={!ready}
            aria-label="导入外部日历" title="导入外部日历"><Upload size={15} aria-hidden="true" /></button>
          <button type="button" className={`${styles.primary} ${styles.addEvent}`} onClick={() => onAddEvent()} disabled={!ready}
            aria-label="新增事件" title="新增事件"><Plus size={15} aria-hidden="true" /><span>新增事件</span></button>
        </div>
      </div>
    </header>
    <div className={styles.eventScroll}>
    {milestones.map((milestone) => <div className={styles.milestone} key={milestone.id}>
      <span>全天</span><Flag size={15} aria-hidden="true" />
      <button type="button" className={styles.itemButton} onClick={() => onEditMilestone(milestone)}>
        <strong>{milestone.name}</strong><small>项目里程碑</small>
      </button>
    </div>)}
    {mode === 'list' && <div ref={listRef}>{events.map((event) => renderEventRow(event))}</div>}
    {ready && !events.length && mode === 'list' && <div className={styles.eventEmpty}>
      <CalendarDays size={19} aria-hidden="true" />
      <strong>{milestones.length ? '当天没有定时事件' : '当天没有固定事件'}</strong>
      <button type="button" className={styles.textButton} onClick={() => onAddEvent()}>添加固定事件</button>
    </div>}
    {timeline && (() => {
      const duration = timeline.end - timeline.start;
      const position = (minute: number) => `${(minute - timeline.start) / duration * 100}%`;
      const eventIds = new Set(events.map(({ id }) => id));
      const compact = timeline.placements.filter(({ event, start, end, laneCount }) => eventIds.has(event.id) && (end - start < 30 || laneCount > 2));
      return <div ref={listRef}>
        <div className={styles.timelineKey}><span><i />固定事件</span><span><i />空闲可新增</span></div>
        <div className={styles.eventTimeline} data-empty={!timeline.placements.length || undefined} role="group" aria-label={`${title}时间线`}
          style={{ '--timeline-hours': duration / 60 } as CSSProperties}>
          <div className={styles.timeTrack}>
            {timeline.ticks.map((tick) => <div key={tick} className={styles.timeTick} data-edge={tick === timeline.start || tick === timeline.end || undefined}
              style={{ top: position(tick) }} aria-hidden="true"><time>{minutesToTime(tick)}</time></div>)}
            {gaps.map(({ start, end }) => {
              const lastMinute = Math.min(1439, end);
              if (lastMinute - start < 15) return null;
              const label = `${minutesToTime(start)}–${minutesToTime(end)} 空闲`;
              return <button type="button" key={start} className={styles.timelineGap}
                style={{ top: position(start), height: `${(end - start) / duration * 100}%` }}
                title={label} aria-label={`${label}，新增事件`} onClick={(click) => {
                  const rect = click.currentTarget.getBoundingClientRect();
                  const clickedMinute = start + (click.clientY - rect.top) / Math.max(1, rect.height) * (end - start);
                  const length = Math.min(30, lastMinute - start);
                  const from = click.detail ? Math.max(start, Math.min(lastMinute - length, snapToQuarter(clickedMinute))) : start;
                  onAddEvent({ startTime: minutesToTime(from), endTime: minutesToTime(from + length) });
                }}><Plus size={13} aria-hidden="true" />{end - start >= 45 && <span>空闲</span>}</button>;
            })}
            {timeline.now >= timeline.start && timeline.now <= timeline.end && <div className={styles.currentTime} style={{ top: position(timeline.now) }}>
              <span>现在 {clock}</span>
            </div>}
            {timeline.placements.map(({ event, start, end, lane, laneCount }) => {
              const isCompact = end - start < 30 || laneCount > 2;
              const placement: CSSProperties = {
                top: position(start), height: `${(end - start) / duration * 100}%`,
                insetInlineStart: `${lane / laneCount * 100}%`,
                width: `max(1px, calc(${100 / laneCount}% - 3px))`,
              };
              if (!eventIds.has(event.id)) return <div key={event.id} className={styles.timelineOccupied} style={placement}
                title={`${event.startTime}–${event.endTime} ${event.name}`} aria-label={`${event.startTime}–${event.endTime} 已占用，${event.name}`}>
                {end - start >= 45 && <span>{event.name}</span>}
              </div>;
              return isCompact
                ? <div key={event.id} className={styles.timelineMarker} style={placement} aria-hidden="true"
                    data-ended={(clock && event.endTime <= clock) || undefined} />
                : <button key={event.id} type="button" className={styles.timelineEvent} style={placement} data-event-id={event.id} data-short={end - start < 45 || undefined}
                    data-ended={(clock && event.endTime <= clock) || undefined} data-ongoing={start <= timeline.now && timeline.now < end || undefined}
                    aria-expanded={selectedEvent?.id === event.id} title={`${event.startTime}–${event.endTime} ${event.name}`}
                    aria-controls={selectedEvent?.id === event.id ? detailsId : undefined}
                    onClick={(click) => selectEvent(event, click.currentTarget, true)}>
                    <time>{event.startTime}–{event.endTime}</time>
                    <strong>{event.name}</strong>
                    {event.event?.location && end - start >= 60 && <small>{event.event.location}</small>}
                  </button>;
            })}
          </div>
        </div>
        {compact.length > 0 && <div className={styles.compactEvents} aria-label="短事件与密集时段">
          <small>短事件与密集时段</small>
          {compact.map(({ event }) => renderEventRow(event))}
        </div>}
        {details}
      </div>;
    })()}
    {ready && convertible.length > 0 && <details className={styles.convert}>
      <summary>将自由时间块标记为事件</summary>
      <ul>{convertible.map((block) => <li key={block.id}>
        <span>{block.startTime}–{block.endTime} · {block.name}</span>
        <button type="button" className={styles.textButton} onClick={() => onEditEvent(block)}>标记为事件</button>
      </li>)}</ul>
    </details>}
    </div>
  </section>;
}
