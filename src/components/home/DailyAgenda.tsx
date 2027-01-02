import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BookOpenCheck, CalendarClock, CalendarDays, ChevronRight, MapPin, NotebookPen } from 'lucide-react';
import ScheduleEventDialog from '@/components/dailySchedule/ScheduleEventDialog';
import CalendarImportDialog from '@/components/dailySchedule/CalendarImportDialog';
import { durationMinutes } from '@/components/dailySchedule/conversion';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import type { TimeBlock } from '@/components/dailySchedule/types';
import type { HomeTask } from '@/domain/homeAgenda';
import { useEbbStore } from '@/ebb/store';
import { openProjectDocument, openReviewPlan, type DailyNavigationRequest } from '@/services/actionBridge';
import { requestProjectTaskCompletion } from '@/services/projectTaskCompletion';
import { requestManualReviewToggle } from '@/services/reviewCompletionCommands';
import type { Milestone } from '@/types';
import { isQuantityTask } from '@/utils/blocks';
import { diffDays, formatDate } from '@/utils/dateSafe';
import HomeEvents from './HomeEvents';
import { useHomeAgenda, useHomeReviewLabel } from './useHomeAgenda';
import styles from './HomeView.module.css';

const QuantityProgressDialog = lazy(() => import('@/components/dailySchedule/QuantityProgressDialog'));
const DailyReviewPlanner = lazy(() => import('@/ebb/components/DailyReviewPlanner'));

function relativeDay(date: string, today: string) {
  const days = diffDays(date, today);
  return days === 1 ? '明天' : days === 2 ? '后天' : formatDate(date, 'M月D日');
}

interface DailyAgendaProps {
  date: string;
  today: string;
  clock?: string;
  active?: boolean;
  /** 'events-only'：只渲染今日事件触发按钮与事件侧栏（手机端专用），不渲染任务面板 */
  variant?: 'full' | 'events-only';
  navigation?: DailyNavigationRequest | null;
  eventRail?: HTMLElement | null;
  onCollapseEvents?: () => void;
  onSelectDate: (date: string, eventId?: string) => void;
  onEditMilestone: (milestone: Milestone) => void;
  onOpenReview: () => void;
  reviewOpen: boolean;
}

function EventDrawer({ open, title, id, onClose, children }: {
  open: boolean;
  title: string;
  id: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    dialog.showModal();
    return () => { dialog.close(); };
  }, [open]);

  return <dialog ref={ref} id={id} className={styles.eventDrawer} aria-label={`${title}侧栏`}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    {children}
  </dialog>;
}

export default function DailyAgenda({
  date, today, clock, active = true, variant = 'full', navigation, eventRail, onCollapseEvents, onSelectDate, onEditMilestone, onOpenReview, reviewOpen,
}: DailyAgendaProps) {
  const { agenda, blocks, next, convertible, visibleReviews, settings, dailyReady, ready } = useHomeAgenda(date, today, active, clock);
  const reviewLabel = useHomeReviewLabel(date, today, active, reviewOpen);
  const [panel, setPanel] = useState<'tasks' | 'attention' | 'upcoming' | null>(null);
  const panelId = useId();
  const drawerId = useId();
  const eventTitle = date === today ? '今日事件' : '当日事件';
  const [eventDrawerOpen, setEventDrawerOpen] = useState(false);
  const [eventSelection, setEventSelection] = useState<{ date: string; id: string } | null>(null);
  const selectEventDetail = useCallback((id: string | null) => setEventSelection(id ? { date, id } : null), [date]);
  const [eventDraft, setEventDraft] = useState<{ date: string; block?: TimeBlock; times?: Pick<TimeBlock, 'startTime' | 'endTime'> } | null>(null);
  const [importDate, setImportDate] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ date: string; taskId: string; blockId: string } | null>(null);
  const [plannerDate, setPlannerDate] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busyTask, setBusyTask] = useState<string | null>(null);
  const pendingAction = useRef(false);
  const handledNavigation = useRef<number | undefined>(undefined);
  const drawerVisible = active && !eventRail && eventDrawerOpen && !eventDraft && !importDate;
  const progressTask = progress?.date === date ? agenda.tasks.find((row) => row.kind === 'project'
    && row.task.id === progress.taskId && row.block.id === progress.blockId) : undefined;
  const nextTime = next?.event && clock
    ? (next.ongoing ? `${next.event.endTime} 结束` : `还有 ${durationMinutes(clock, next.event.startTime)} 分钟`)
    : null;
  const previewEvent = next?.event ?? (date > today ? agenda.events[0]
    : agenda.events.reduce<TimeBlock | undefined>((latest, event) => (
      !latest || event.endTime > latest.endTime ? event : latest
    ), undefined));
  const previewMilestone = previewEvent ? undefined : agenda.dayMilestones[0];
  const previewName = previewEvent?.name ?? previewMilestone?.name;
  const previewTime = previewEvent && `${previewEvent.startTime}–${previewEvent.endTime}`;
  const previewStatus = next?.event ? next.ongoing ? '进行中' : '下一场'
    : previewEvent ? date <= today ? '已结束' : undefined : previewMilestone ? '里程碑' : undefined;
  const otherEvents = previewEvent ? agenda.events.length - 1 : agenda.dayMilestones.length - 1;
  const moreLabel = otherEvents > 0 ? `另有 ${otherEvents} ${previewEvent ? '场' : '项'}` : undefined;
  const previewLabel = [eventTitle, previewTime, previewName, previewStatus, previewEvent?.event?.location, nextTime, moreLabel]
    .filter(Boolean).join('，');

  useEffect(() => {
    if (!active || navigation?.date !== date || !navigation.eventId || handledNavigation.current === navigation.id) return;
    handledNavigation.current = navigation.id;
    if (!eventRail) setEventDrawerOpen(true);
  }, [active, date, eventRail, navigation]);

  useEffect(() => {
    if (!active || eventRail) setEventDrawerOpen(false);
  }, [active, eventRail]);

  function closeEventDrawer() {
    setEventDrawerOpen(false);
    if (!eventRail && navigation?.date === date && navigation.eventId) onSelectDate(date);
  }

  const eventHighlight = eventRail && next?.event && dailyReady && <section className={styles.eventHighlight} aria-label={next.ongoing ? '正在进行' : '下一场'}>
    <button type="button" className={styles.feature} aria-label={previewLabel} title={previewLabel}
      onClick={() => { if (next.event) onSelectDate(date, next.event.id); }}>
      <span className={styles.featureIcon}><CalendarClock size={17} /></span>
      <span className={styles.featureBody}>
        <span className={styles.featureStatus}>{next.ongoing ? '正在进行' : '下一场'} · {nextTime}</span>
        <strong>{next.event.name}</strong>
        <time dateTime={next.event.startTime}>{next.event.startTime}–{next.event.endTime}</time>
        {next.event.event?.location && <span className={styles.featureLocation}><MapPin size={12} />{next.event.event.location}</span>}
      </span>
    </button>
  </section>;
  const events = <HomeEvents key={date} events={agenda.events} blocks={blocks} convertible={convertible} milestones={agenda.dayMilestones}
    selectedEventId={eventSelection?.date === date ? eventSelection.id : undefined}
    onSelectEvent={selectEventDetail}
    title={eventTitle} clock={clock} ready={dailyReady} active={active && (Boolean(eventRail) || drawerVisible)}
    focusId={navigation?.date === date ? navigation.eventId : undefined} requestId={navigation?.id}
    onAddEvent={(times) => setEventDraft({ date, times })} onEditEvent={(block) => setEventDraft({ date, block })}
    onImport={() => setImportDate(date)}
    onEditMilestone={(milestone) => { closeEventDrawer(); onEditMilestone(milestone); }}
    onCollapse={eventRail ? onCollapseEvents : undefined}
    onClose={eventRail ? undefined : closeEventDrawer} />;

  const toggleTask = async (row: HomeTask) => {
    if (pendingAction.current) return;
    pendingAction.current = true;
    setBusyTask(row.key);
    setError('');
    try {
      if (row.kind === 'project') {
        const result = await requestProjectTaskCompletion(row.task.id, row.block.id, !row.completed);
        if (!result.ok && 'error' in result) setError(result.error);
      } else if (row.kind === 'review') {
        const result = await requestManualReviewToggle(row.review.id);
        if (!result.ok && !result.cancelled) setError(result.message ?? '无法更新复习轮次。');
      } else {
        const daily = useDailyScheduleStore.getState();
        const schedule = daily.schedules[date];
        const entry = (row.placement === 'block' ? schedule?.blocks : schedule?.items)
          ?.find((candidate) => candidate.id === row.id && candidate.source === 'free');
        if (!entry || ('event' in entry && entry.event)) {
          setError('这项安排已在其他位置修改。');
          return;
        }
        const patch = { completedDate: entry.completedDate === date ? undefined : date };
        if (row.placement === 'block') daily.updateTimeBlock(date, row.id, patch);
        else daily.updateScheduledItem(date, row.id, patch);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存这项安排。');
    } finally {
      pendingAction.current = false;
      setBusyTask(null);
    }
  };

  function openTask(row: HomeTask) {
    if (row.kind === 'project') openProjectDocument(row.task.id, row.block.id);
    else if (row.kind === 'review') openReviewPlan(row.review.id);
    else {
      const item = [...(document.getElementById('view-daily-schedule')
        ?.querySelectorAll<HTMLElement>('[data-schedule-item-id]') ?? [])]
        .find((element) => element.dataset.scheduleItemId === row.id);
      item?.querySelector('button')?.focus();
    }
  }

  function togglePanel(nextPanel: typeof panel) {
    setPanel((current) => current === nextPanel ? null : nextPanel);
  }

  if (variant === 'events-only') {
    return <>
      {!eventRail && <div className="phone-agenda-lite">
        <button type="button" className="phone-events-trigger" aria-label={previewLabel} title={previewLabel}
          aria-haspopup="dialog" aria-controls={drawerId} aria-expanded={drawerVisible}
          onClick={() => {
            setEventDrawerOpen(true);
            if (previewEvent) onSelectDate(date, previewEvent.id);
          }}>
          <span className="phone-events-trigger__icon"><CalendarClock size={16} aria-hidden="true" /></span>
          <span className="phone-events-trigger__body">
            <strong>{previewName ?? eventTitle}</strong>
            <span>{[previewTime, previewStatus, nextTime].filter(Boolean).join(' · ') || `${agenda.events.length} 场日程`}</span>
          </span>
          {moreLabel && <b className="phone-events-trigger__more">{moreLabel}</b>}
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      </div>}
      {eventRail ? createPortal(events, eventRail) : <EventDrawer id={drawerId} title={eventTitle}
        open={drawerVisible} onClose={closeEventDrawer}>{events}</EventDrawer>}
      {eventDraft && <ScheduleEventDialog date={eventDraft.date} block={eventDraft.block} initialTimes={eventDraft.times} onClose={() => setEventDraft(null)} />}
      {importDate && <CalendarImportDialog date={importDate} onClose={() => setImportDate(null)} />}
    </>;
  }

  return <><div className={styles.agenda}>
    {eventHighlight}
    <div className={styles.agendaBar}>
    <div className={styles.shortcuts} role="group" aria-label="计划概览">
      {!eventRail && <button type="button" className={styles.eventPreview}
        aria-label={previewLabel} title={previewLabel}
        aria-haspopup="dialog" aria-controls={drawerId} aria-expanded={drawerVisible}
        onClick={() => {
          setEventDrawerOpen(true);
          if (previewEvent) onSelectDate(date, previewEvent.id);
        }}>
        <CalendarClock size={15} aria-hidden="true" />
        {previewTime && <time className={styles.previewTime}>{previewTime}</time>}
        <span className={styles.previewName}>{previewName ?? eventTitle}</span>
        {previewStatus && <span className={styles.previewStatus}>{previewStatus}</span>}
        {moreLabel && <b className={styles.previewMore}>{moreLabel}</b>}
        <ChevronRight size={13} aria-hidden="true" />
      </button>}
      <button type="button" disabled={!ready} aria-expanded={panel === 'tasks'} aria-controls={panel === 'tasks' ? panelId : undefined}
        onClick={() => togglePanel('tasks')}>任务总览 <b>{ready ? `${agenda.completed}/${agenda.tasks.length}` : '…'}</b></button>
      <button type="button" disabled={!ready} aria-expanded={panel === 'attention'} aria-controls={panel === 'attention' ? panelId : undefined}
        onClick={() => togglePanel('attention')}>需要处理 <b>{ready ? agenda.attention.length : '…'}</b>
        {ready && agenda.deadlineGuidance.length > 0 && <small>有排期建议</small>}</button>
      <button type="button" disabled={!ready} aria-expanded={panel === 'upcoming'} aria-controls={panel === 'upcoming' ? panelId : undefined}
        onClick={() => togglePanel('upcoming')}>未来 7 天</button>
    </div>
    <div className={`${styles.shortcuts} ${styles.agendaActions}`} role="group" aria-label="计划操作">
      <button type="button" disabled={!ready} onClick={() => setPlannerDate(today)}><BookOpenCheck size={15} />
        {date === today ? '复习计划' : '今日复习计划'}{ready && agenda.remainingReviews > 0 && <b title={`约 ${agenda.reviewMinutes} 分钟`}>{agenda.remainingReviews} 轮</b>}
      </button>
      <button type="button" onClick={onOpenReview}><NotebookPen size={15} />{reviewLabel}</button>
    </div>
    </div>
    {error && <div className={styles.error} role="alert"><span>{error}</span><button type="button" className={styles.textButton} onClick={() => setError('')}>关闭</button></div>}
    {ready && panel === 'tasks' && <section id={panelId} className={styles.summaryPanel} aria-label="任务总览">
      <header className={styles.panelHeader}><h2>当天任务</h2><span aria-live="polite">{agenda.completed} / {agenda.tasks.length} 已完成</span></header>
      {agenda.tasks.map((row) => {
        const quantity = row.kind === 'project' && isQuantityTask(row.block.header);
        const label = <><strong>{row.title}</strong>
          <small>{row.placementLabel}{row.kind === 'project' ? ` · ${row.task.name}` : row.kind === 'review' ? ' · 复习' : ''}
            {row.minutes && !row.placementLabel.includes('–') ? ` · ${row.minutes} 分钟` : ''}</small></>;
        return <div className={styles.task} data-completed={row.completed || undefined} key={row.key}>
          {quantity
            ? <button type="button" className={styles.quantity} aria-label={`记录进度：${row.title}`}
                onClick={() => setProgress({ date, taskId: row.task.id, blockId: row.block.id })}>#</button>
            : <label className={styles.taskCheck}><input type="checkbox" aria-label={`完成：${row.title}`} checked={row.completed}
                disabled={busyTask !== null} onChange={() => void toggleTask(row)} /></label>}
          {row.kind === 'free' && row.placement === 'block'
            ? <div className={styles.taskLabel}>{label}</div>
            : <button type="button" className={styles.itemButton} onClick={() => openTask(row)}>{label}</button>}
        </div>;
      })}
      {!agenda.tasks.length && <p className={styles.empty}>当天还没有安排任务</p>}
    </section>}
    {ready && panel === 'attention' && <section id={panelId} className={styles.summaryPanel} aria-label="今天需要处理">
      <header className={styles.panelHeader}><h2>今天需要处理</h2></header>
      {agenda.attention.length > 0 ? <ul className={styles.attention}>{agenda.attention.map(({ task, block, reason, deadline }) => <li key={`${task.id}:${block.id}`}>
        <button type="button" className={styles.itemButton} onClick={() => openProjectDocument(task.id, block.id)}>
          <strong>{block.header.title}</strong><small>{reason === 'overdue' ? `已逾期 · ${formatDate(deadline, 'M月D日')}` : '今天到期 · 待排时段'}{block.header.frozenAt ? ' · 冷冻仓' : ''}</small>
        </button>
      </li>)}</ul> : <p className={styles.empty}>今天没有需要处理的任务</p>}
      {agenda.deadlineGuidance.length > 0 && <div className={styles.deadlineGuidance}>
        <h3>今日排期建议</h3>
        <p>按预计时长和距截止日的天数估算。</p>
        <ul className={styles.attention}>{agenda.deadlineGuidance.map(({ task, block, deadline, suggestedMinutes, plannedMinutes }) => (
          <li key={`${task.id}:${block.id}`}>
            <button type="button" className={styles.itemButton} onClick={() => openProjectDocument(task.id, block.id)}>
              <strong>{block.header.title}</strong>
              <small>{formatDate(deadline, 'M月D日')} 截止 · 今日建议 {suggestedMinutes} 分钟 · 已排 {plannedMinutes} 分钟</small>
            </button>
          </li>
        ))}</ul>
      </div>}
    </section>}
    {ready && panel === 'upcoming' && <section id={panelId} className={styles.summaryPanel} aria-label="未来 7 天">
      <header className={styles.panelHeader}><h2>近期关键日期</h2><span>从今天起</span></header>
      {agenda.upcoming.length > 0 ? <ul className={styles.upcoming}>{agenda.upcoming.map((entry) => <li key={`${entry.date}:${entry.kind}:${entry.kind === 'event' ? entry.block.id : entry.milestone.id}`}>
        <button type="button" className={styles.itemButton} onClick={() => {
          if (entry.kind === 'event') {
            setPanel(null);
            onSelectDate(entry.date, entry.block.id);
          } else onEditMilestone(entry.milestone);
        }}>
          <small><CalendarDays size={13} />{relativeDay(entry.date, today)}{entry.kind === 'event' ? ` · ${entry.block.startTime}` : ''}</small>
          <strong>{entry.kind === 'event' ? entry.block.name : entry.milestone.name}</strong>
        </button>
      </li>)}</ul> : <p className={styles.empty}>未来 7 天没有已记录的关键日期</p>}
    </section>}
  </div>
    {eventRail ? createPortal(events, eventRail) : <EventDrawer id={drawerId} title={eventTitle}
      open={drawerVisible} onClose={closeEventDrawer}>{events}</EventDrawer>}
    {eventDraft && <ScheduleEventDialog date={eventDraft.date} block={eventDraft.block} initialTimes={eventDraft.times} onClose={() => setEventDraft(null)} />}
    {importDate && <CalendarImportDialog date={importDate} onClose={() => setImportDate(null)} />}
    {progress && progressTask?.kind === 'project' && <Suspense fallback={<p role="status">正在打开进度记录…</p>}>
      <QuantityProgressDialog taskId={progress.taskId} block={progressTask.block} date={progress.date} onClose={() => setProgress(null)} />
    </Suspense>}
    {plannerDate && <Suspense fallback={<p role="status">正在打开复习计划…</p>}>
      <DailyReviewPlanner date={plannerDate} reviewTasks={visibleReviews} settings={settings} onClose={() => setPlannerDate(null)}
        onApply={(request) => useEbbStore.getState().applyDailyReviewPlan(request)} />
    </Suspense>}
  </>;
}
