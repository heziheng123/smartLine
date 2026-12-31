import { checkCollision } from '@/components/dailySchedule/conversion';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import {
  EVENT_FREQUENCIES, EVENT_REMINDER_MINUTES, type EventFrequency, type EventOverride, type TimeBlock,
} from '@/components/dailySchedule/types';
import { calendarDay, isEventTimeRange, recursOn } from '@/domain/calendarEvents';
import { addDays, isValidCalendarDate, todayStr } from '@/utils/dateSafe';

export type ScheduleEventDraft = Pick<TimeBlock, 'name' | 'startTime' | 'endTime'> & {
  location: string;
  notes: string;
  frequency?: EventFrequency;
  until?: string;
  reminderMinutes?: number;
};

type EventBaseline = { date: string; block: TimeBlock };
const STALE_EVENT = '事件已在其他位置修改。请关闭后重新打开。';

export function findEventSeries(block: TimeBlock) {
  const occurrence = block.occurrence;
  if (!occurrence) return;
  const series = useDailyScheduleStore.getState().schedules[occurrence.seriesDate]?.blocks
    .find((entry) => entry.id === occurrence.seriesId && entry.event?.recurrence);
  return series ? { date: occurrence.seriesDate, block: series } : undefined;
}

function sameEvent(current: TimeBlock | undefined, baseline: TimeBlock): boolean {
  return Boolean(current && current.source === 'free' && current.sourceId === baseline.sourceId
    && current.name === baseline.name && current.startTime === baseline.startTime
    && current.endTime === baseline.endTime && current.detail === baseline.detail
    && JSON.stringify(current.event) === JSON.stringify(baseline.event)
    && JSON.stringify(current.occurrence) === JSON.stringify(baseline.occurrence));
}

function liveBaseline(original: EventBaseline) {
  const { schedules } = useDailyScheduleStore.getState();
  const { date, block } = original;
  const blocks = block.occurrence ? calendarDay(schedules, date).blocks : schedules[date]?.blocks;
  return sameEvent(blocks?.find((entry) => entry.id === block.id), block);
}

function setException(original: EventBaseline, exception: EventOverride | null) {
  const series = findEventSeries(original.block);
  const rule = series?.block.event?.recurrence;
  if (!series || !rule || !original.block.occurrence) return STALE_EVENT;
  useDailyScheduleStore.getState().updateTimeBlock(series.date, series.block.id, {
    event: { ...series.block.event, recurrence: {
      ...rule, exceptions: { ...rule.exceptions, [original.block.occurrence.originalDate]: exception },
    } },
  });
}

export function saveScheduleEvent(date: string, draft: ScheduleEventDraft, original?: EventBaseline): string | undefined {
  const state = useDailyScheduleStore.getState();
  if (!state.isHydrated) return '日程仍在加载，请稍后再试。';
  const name = draft.name.trim();
  if (!name || !isValidCalendarDate(date)) return '请填写事件名称和有效日期。';
  if (!isEventTimeRange(draft.startTime, draft.endTime)) return '开始时间必须早于结束时间。';
  if (original && !liveBaseline(original)) return STALE_EVENT;
  if (draft.frequency && !EVENT_FREQUENCIES.includes(draft.frequency)) return '请选择有效的重复规则。';
  if (draft.until && (!isValidCalendarDate(draft.until) || draft.until < date)) return '重复结束日期须在首场日期当天或之后。';
  if (draft.reminderMinutes !== undefined && !EVENT_REMINDER_MINUTES.some((value) => value === draft.reminderMinutes)) {
    return '请选择有效的提醒时间。';
  }

  const occurrence = original?.block.occurrence;
  const oldRule = original?.block.event?.recurrence;
  const rule = draft.frequency ? { frequency: draft.frequency, ...(draft.until ? { until: draft.until } : {}),
    ...(oldRule?.exceptions ? { exceptions: oldRule.exceptions } : {}) } : undefined;
  if (oldRule?.exceptions && (!rule || date !== original?.date || oldRule.frequency !== rule.frequency)) {
    return '这个系列已有改期或跳过记录。可调整时间和重复结束日期。';
  }
  const timingChanged = !original || date !== original.date || draft.startTime !== original.block.startTime
    || draft.endTime !== original.block.endTime || rule?.frequency !== oldRule?.frequency || rule?.until !== oldRule?.until;
  if (timingChanged) {
    const conflictOn = (checkDate: string) => {
      const blocks = calendarDay(state.schedules, checkDate).blocks.filter((block) => {
        if (oldRule && original && block.occurrence?.seriesId === original.block.id
          && block.occurrence.seriesDate === original.date) return Boolean(rule?.exceptions?.[block.occurrence.originalDate]);
        return !(checkDate === original?.date && block.id === original.block.id);
      });
      return checkCollision(null, draft.startTime, draft.endTime, blocks).overlap;
    };
    const start = rule && date < todayStr() ? todayStr() : date;
    const window = rule ? 90 : 0;
    for (let offset = 0; offset <= window; offset += 1) {
      const checkDate = offset ? addDays(start, offset) : start;
      if (rule && (rule.exceptions?.[checkDate] !== undefined || !recursOn(date, rule, checkDate))) continue;
      if (conflictOn(checkDate)) return `${checkDate} 的这个时间与已有时间块重叠，请调整开始或结束时间。`;
    }
  }
  if (original && !occurrence && date !== original.date
    && [...(state.schedules[date]?.blocks ?? []), ...(state.schedules[date]?.items ?? [])]
      .some((entry) => entry.id === original.block.id)) return STALE_EVENT;

  const location = draft.location.trim();
  const details = { ...(location ? { location } : {}),
    ...(draft.reminderMinutes !== undefined ? { reminderMinutes: draft.reminderMinutes } : {}) };
  const content = { name, startTime: draft.startTime, endTime: draft.endTime, detail: draft.notes.trim() };
  if (occurrence && original) return setException(original, { date, ...content, ...details });

  const patch = { ...content, event: { ...details, ...(rule ? { recurrence: rule } : {}) },
    completedDate: undefined, completed: undefined };
  if (original) state.updateTimeBlock(original.date, original.block.id, patch, date);
  else state.addTimeBlock(date, { ...patch, source: 'free', sourceId: `event-${crypto.randomUUID()}` });
}

export function removeScheduleEvent(date: string, block: TimeBlock): string | undefined {
  const original = { date, block };
  if (!block.event || !liveBaseline(original)) return STALE_EVENT;
  if (block.occurrence) return setException(original, null);
  useDailyScheduleStore.getState().removeTimeBlock(date, block.id);
}
