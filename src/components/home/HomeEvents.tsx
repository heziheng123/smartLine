import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, Clock3, Flag, List, Plus, X } from 'lucide-react';
import { minutesToTime } from '@/components/dailySchedule/conversion';
import type { TimeBlock } from '@/components/dailySchedule/types';
import { buildHomeEventTimeline } from '@/domain/homeEventTimeline';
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
  convertible: TimeBlock[];
  milestones: Milestone[];
  title: string;
  clock?: string;
  ready: boolean;
  active: boolean;
  focusId?: string;
  requestId?: number;
  onAddEvent: () => void;
  onEditEvent: (event: TimeBlock) => void;
  onEditMilestone: (milestone: Milestone) => void;
  onClose?: () => void;
}

export default function HomeEvents({
  events, convertible, milestones, title, clock, ready, active, focusId, requestId, onAddEvent, onEditEvent, onEditMilestone, onClose,
}: HomeEventsProps) {
  const titleId = useId();
  const detailsId = useId();
  const [mode, setMode] = useState<EventMode>(readMode);
  const [selection, setSelection] = useState<string | null>(null);
  const selectedEvent = events.find((event) => event.id === selection);
  const detailRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const handledRequest = useRef<number | undefined>(undefined);
  const timeline = useMemo(() => mode === 'timeline' ? buildHomeEventTimeline(events, clock) : null, [clock, events, mode]);

  useEffect(() => {
    if (!active || requestId === undefined || handledRequest.current === requestId || !focusId || !ready) return;
    const trigger = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-event-id]') ?? [])]
      .find((button) => button.dataset.eventId === focusId);
    if (!trigger) return;
    handledRequest.current = requestId;
    triggerRef.current = trigger;
    setSelection(focusId);
    trigger.focus();
  }, [active, events, focusId, mode, ready, requestId]);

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
    setSelection(willOpen ? event.id : null);
    if (willOpen && revealDetails) {
      requestAnimationFrame(() => {
        detailRef.current?.focus({ preventScroll: true });
        detailRef.current?.scrollIntoView({ block: 'nearest' });
      });
    }
  };

  const closeDetails = () => {
    setSelection(null);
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
      </div>
      <div className={styles.eventActions}>
        <div className={styles.eventModes} role="group" aria-label={`${title}展示方式`}>
          <button type="button" aria-pressed={mode === 'list'} onClick={() => changeMode('list')}><List size={14} aria-hidden="true" />列表</button>
          <button type="button" aria-pressed={mode === 'timeline'} onClick={() => changeMode('timeline')}><Clock3 size={14} aria-hidden="true" />时间线</button>
        </div>
        <button type="button" className={`${styles.primary} ${styles.addEvent}`} onClick={onAddEvent} disabled={!ready}
          aria-label="新增事件" title="新增事件"><Plus size={15} aria-hidden="true" /><span>新增事件</span></button>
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
    {timeline && (() => {
      const duration = timeline.end - timeline.start;
      const position = (minute: number) => `${(minute - timeline.start) / duration * 100}%`;
      const compact = timeline.placements.filter((item) => item.end - item.start < 45 || item.laneCount > 2);
      return <div ref={listRef}>
        <div className={styles.eventTimeline} role="group" aria-label={`${title}时间线`}
          style={{ '--timeline-hours': duration / 60 } as CSSProperties}>
          <div className={styles.timeTrack}>
            {timeline.ticks.map((tick) => <div key={tick} className={styles.timeTick} data-edge={tick === timeline.start || tick === timeline.end || undefined}
              style={{ top: position(tick) }} aria-hidden="true"><time>{minutesToTime(tick)}</time></div>)}
            {Number.isFinite(timeline.now) && <div className={styles.currentTime} style={{ top: position(timeline.now) }}>
              <span>现在 {clock}</span>
            </div>}
            {timeline.placements.map(({ event, start, end, lane, laneCount }) => {
              const isCompact = end - start < 45 || laneCount > 2;
              const placement: CSSProperties = {
                top: position(start), height: `${(end - start) / duration * 100}%`,
                insetInlineStart: `${lane / laneCount * 100}%`,
                width: `max(1px, calc(${100 / laneCount}% - 3px))`,
              };
              return isCompact
                ? <div key={event.id} className={styles.timelineMarker} style={placement} aria-hidden="true"
                    data-ended={(clock && event.endTime <= clock) || undefined} />
                : <button key={event.id} type="button" className={styles.timelineEvent} style={placement} data-event-id={event.id}
                    data-ended={(clock && event.endTime <= clock) || undefined} data-ongoing={start <= timeline.now && timeline.now < end || undefined}
                    aria-expanded={selectedEvent?.id === event.id}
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
    {ready && !events.length && <p className={styles.empty}>{milestones.length ? '当天没有定时事件' : '当天没有固定事件'}</p>}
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
