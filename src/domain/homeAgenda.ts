import { durationMinutes, parseSourceId, timeToMinutes } from '@/components/dailySchedule/conversion';
import { getProjectBlockSourceId, getReviewSourceId } from '@/components/dailySchedule/sourceIds';
import type { DaySchedule, ScheduledItem, TimeBlock, TimeSlot, TimeSlotConfig } from '@/components/dailySchedule/types';
import { isTaskAvailableOnDate } from '@/domain/taskRules';
import { reviewTasksForDate } from '@/domain/dailyTaskProjection';
import { getDailyReviewCandidates } from '@/ebb/dailyReviewPlanning';
import { getReviewRoundDuration } from '@/ebb/duration';
import type { ReviewTask } from '@/ebb/types';
import type { Milestone, SmartTaskBlock, Task } from '@/types';
import { getQuantityDailyStatus, getSmartTaskBlocks, getValidGraphNodeIds, isQuantityTask } from '@/utils/blocks';
import { addDays, diffDays, isValidCalendarDate } from '@/utils/dateSafe';
import { calendarDay } from './calendarEvents';

type ProjectRow = { kind: 'project'; task: Task; block: SmartTaskBlock };
type ReviewRow = { kind: 'review'; review: ReviewTask };
type FreeRow = { kind: 'free'; id: string; placement: 'item' | 'block' };
export type HomeTask = (ProjectRow | ReviewRow | FreeRow) & {
  key: string;
  title: string;
  completed: boolean;
  placementLabel: string;
  minutes?: number;
};

export type HomeEvent = { date: string } & (
  | { kind: 'event'; block: TimeBlock }
  | { kind: 'milestone'; milestone: Milestone }
);

type AttentionRow = ProjectRow & { reason: 'overdue' | 'due-today'; deadline: string };

interface HomeAgendaInput {
  date: string;
  today?: string;
  tasks: Task[];
  milestones: Milestone[];
  schedules: Record<string, DaySchedule>;
  reviews: ReviewTask[];
  archivedNodeIds: ReadonlySet<string>;
  slots: TimeSlotConfig[];
}

export function listScheduleEvents(day: DaySchedule | undefined): TimeBlock[] {
  return (day?.blocks ?? []).filter((block) => block.source === 'free' && block.event)
    .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.endTime.localeCompare(b.endTime) || a.id.localeCompare(b.id));
}

export function groupScheduleEvents(day: DaySchedule | undefined, slots: TimeSlotConfig[]) {
  const groups: Record<TimeSlot | 'outside', TimeBlock[]> = { morning: [], afternoon: [], evening: [], outside: [] };
  for (const event of listScheduleEvents(day)) {
    const start = timeToMinutes(event.startTime);
    const slot = slots.find((config) => start >= config.startHour * 60 && start < config.endHour * 60);
    groups[slot?.slot ?? 'outside'].push(event);
  }
  return groups;
}

export function nextHomeEvent(events: TimeBlock[], now: string) {
  const inProgress = events.find((event) => event.startTime <= now && now < event.endTime);
  return inProgress ? { event: inProgress, ongoing: true }
    : { event: events.find((event) => event.startTime > now), ongoing: false };
}

function canonicalSourceKey(entry: ScheduledItem | TimeBlock): string {
  if (entry.source === 'free') return `free:${entry.id}`;
  const parsed = parseSourceId(entry.sourceId);
  if (parsed?.source === 'project' && parsed.blockId) return getProjectBlockSourceId(parsed.parentTaskId, parsed.blockId);
  return entry.sourceId;
}

export function buildHomeAgenda({ date, today = date, tasks, milestones, schedules, reviews, archivedNodeIds, slots }: HomeAgendaInput) {
  const day = calendarDay(schedules, date);
  const slotLabels = new Map(slots.map((slot) => [slot.slot, slot.label]));
  const projectByKey = new Map<string, ProjectRow>();
  for (const task of tasks) {
    for (const block of getSmartTaskBlocks(task.blocks ?? [])) {
      const header = block.header;
      if (header.isArchived || getValidGraphNodeIds(header).some((id) => archivedNodeIds.has(id))) continue;
      projectByKey.set(getProjectBlockSourceId(task.id, block.id), { kind: 'project', task, block });
    }
  }
  const visibleReviews = reviews.filter((review) => !review.isArchived
    && (!review.graphNodeId || !archivedNodeIds.has(review.graphNodeId)));
  const reviewByKey = new Map(visibleReviews.map((review) => [getReviewSourceId(review.id), review]));
  const rows = new Map<string, HomeTask>();
  const placedKeys = new Set<string>();

  function addPlaced(entry: ScheduledItem | TimeBlock) {
    const key = canonicalSourceKey(entry);
    if (placedKeys.has(key)) return;
    placedKeys.add(key);
    const timed = 'startTime' in entry;
    const placementLabel = timed ? `${entry.startTime}–${entry.endTime}` : slotLabels.get(entry.timeSlot) ?? '已安排';
    const minutes = timed ? durationMinutes(entry.startTime, entry.endTime) : entry.duration;
    if (entry.source === 'free') {
      rows.set(key, { kind: 'free', id: entry.id, placement: timed ? 'block' : 'item', key,
        title: entry.name, completed: entry.completedDate === date, placementLabel, minutes });
    } else if (entry.source === 'project') {
      const project = projectByKey.get(key);
      if (project && !project.block.header.frozenAt) addProject(key, project, placementLabel, minutes);
    } else {
      const review = reviewByKey.get(key);
      if (review) addReview(key, review, placementLabel, minutes);
    }
  }

  function addProject(key: string, project: ProjectRow, placementLabel: string, minutes?: number) {
    const { header } = project.block;
    const quantity = isQuantityTask(header);
    const status = quantity ? getQuantityDailyStatus(header, date).state : null;
    rows.set(key, { ...project, key, title: header.title, placementLabel, minutes: minutes ?? header.duration,
      completed: quantity ? status === 'recorded' || status === 'achieved' : header.isCompleted });
  }

  function addReview(key: string, review: ReviewTask, placementLabel: string, minutes?: number) {
    rows.set(key, { kind: 'review', review, key, title: review.topicName, completed: review.isCompleted,
      placementLabel, minutes: minutes ?? getReviewRoundDuration(review) });
  }

  [...(day?.blocks ?? [])].sort((a, b) => a.startTime.localeCompare(b.startTime))
    .filter((block) => !block.event).forEach(addPlaced);
  for (const slot of slots) {
    (day?.items ?? []).filter((item) => item.timeSlot === slot.slot)
      .sort((a, b) => a.order - b.order).forEach(addPlaced);
  }

  const todaySchedule = schedules[today];
  const end = addDays(today, 7);
  const placedTodayKeys = date === today ? placedKeys : new Set([
    ...(todaySchedule?.items ?? []),
    ...(todaySchedule?.blocks ?? []).filter((block) => !block.event),
  ].map(canonicalSourceKey));
  const attention: AttentionRow[] = [];
  const deadlineGuidance: Array<ProjectRow & { deadline: string; suggestedMinutes: number; plannedMinutes: number }> = [];
  const plannedProjectMinutes = new Map<string, number>();
  for (const block of todaySchedule?.blocks ?? []) {
    if (block.source !== 'project' || block.event) continue;
    const key = canonicalSourceKey(block);
    plannedProjectMinutes.set(key, (plannedProjectMinutes.get(key) ?? 0) + durationMinutes(block.startTime, block.endTime));
  }
  for (const item of todaySchedule?.items ?? []) {
    if (item.source !== 'project') continue;
    const key = canonicalSourceKey(item);
    if (!plannedProjectMinutes.has(key)) plannedProjectMinutes.set(key, item.duration ?? 30);
  }
  for (const [key, project] of projectByKey) {
    const { header } = project.block;
    const due = header.deadline;
    if (!header.isCompleted && due && isValidCalendarDate(due)) {
      if (due < today) attention.push({ ...project, reason: 'overdue', deadline: due });
      else if (due === today && !placedTodayKeys.has(key)) attention.push({ ...project, reason: 'due-today', deadline: due });
      const estimate = header.duration;
      if (due >= today && due <= end && !header.frozenAt && !isQuantityTask(header)
        && estimate !== undefined && Number.isFinite(estimate) && estimate > 0) {
        const suggestedMinutes = Math.ceil(estimate / (diffDays(due, today) + 1));
        const plannedMinutes = plannedProjectMinutes.get(key) ?? 0;
        if (plannedMinutes < suggestedMinutes) deadlineGuidance.push({ ...project, deadline: due, suggestedMinutes, plannedMinutes });
      }
    }
    if (placedKeys.has(key) || header.frozenAt) continue;
    const dailyQuantity = isQuantityTask(header) && isTaskAvailableOnDate(header, date);
    if (header.date === date || due === date || header.completedDate === date || dailyQuantity) {
      addProject(key, project, '待排时段');
    }
  }
  attention.sort((a, b) => a.deadline.localeCompare(b.deadline));
  deadlineGuidance.sort((a, b) => a.deadline.localeCompare(b.deadline));

  const dayReviews = reviewTasksForDate(visibleReviews, date, today);
  for (const review of [...dayReviews.pending, ...dayReviews.completed]) {
    const key = getReviewSourceId(review.id);
    if (!placedKeys.has(key)) addReview(key, review, '待排时段');
  }

  const upcoming: HomeEvent[] = [];
  const dayMilestones: Milestone[] = [];
  for (const milestone of milestones) {
    if (milestone.date === date) dayMilestones.push(milestone);
    if (milestone.date > today && milestone.date <= end) upcoming.push({ kind: 'milestone', date: milestone.date, milestone });
  }
  for (let offset = 1; offset <= 7; offset += 1) {
    const futureDate = addDays(today, offset);
    listScheduleEvents(calendarDay(schedules, futureDate)).forEach((block) => upcoming.push({ kind: 'event', date: futureDate, block }));
  }
  upcoming.sort((a, b) => a.date.localeCompare(b.date)
    || (a.kind === 'event' ? a.block.startTime : '').localeCompare(b.kind === 'event' ? b.block.startTime : ''));
  const remainingReviews = getDailyReviewCandidates(visibleReviews, today)
    .filter((candidate) => candidate.dueDate <= today || placedTodayKeys.has(getReviewSourceId(candidate.taskId)));
  return {
    events: listScheduleEvents(day),
    blocks: day.blocks,
    dayMilestones,
    upcoming: upcoming.slice(0, 3),
    tasks: [...rows.values()],
    attention,
    deadlineGuidance,
    completed: [...rows.values()].filter((row) => row.completed).length,
    remainingReviews: remainingReviews.length,
    reviewMinutes: remainingReviews.reduce((sum, candidate) => sum + candidate.durationMinutes, 0),
  };
}
