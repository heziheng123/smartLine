import {
  EVENT_FREQUENCIES, EVENT_REMINDER_MINUTES,
  type DaySchedule, type EventDetails, type EventOverride, type EventRecurrence, type TimeBlock,
} from '@/components/dailySchedule/types';
import { getDayOfWeek, isValidCalendarDate } from '@/utils/dateSafe';

export function isEventTimeRange(start: unknown, end: unknown): boolean {
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  return typeof start === 'string' && typeof end === 'string'
    && clock.test(start) && (clock.test(end) || end === '24:00') && start < end;
}

function normalizeDetails(value: EventDetails): EventDetails {
  return {
    ...(typeof value.location === 'string' ? { location: value.location } : {}),
    ...(EVENT_REMINDER_MINUTES.some((minutes) => minutes === value.reminderMinutes)
      ? { reminderMinutes: value.reminderMinutes } : {}),
  };
}

export function normalizeEventMetadata(value: unknown, date: string): TimeBlock['event'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { recurrence, ...rawDetails } = value as NonNullable<TimeBlock['event']>;
  const details = normalizeDetails(rawDetails);
  if (!recurrence || !EVENT_FREQUENCIES.includes(recurrence.frequency)) return details;
  if (recurrence.until !== undefined
    && (typeof recurrence.until !== 'string' || !isValidCalendarDate(recurrence.until) || recurrence.until < date)) return details;
  const exceptions = Object.fromEntries(Object.entries(recurrence.exceptions ?? {}).flatMap<[string, EventOverride | null]>(([key, entry]) => {
    if (!isValidCalendarDate(key)) return [];
    if (entry === null) return [[key, null]];
    if (!entry || typeof entry.date !== 'string' || !isValidCalendarDate(entry.date)
      || typeof entry.name !== 'string' || typeof entry.detail !== 'string'
      || !isEventTimeRange(entry.startTime, entry.endTime)) return [];
    const { date, name, startTime, endTime, detail } = entry;
    return [[key, { date, name, startTime, endTime, detail, ...normalizeDetails(entry) }]];
  })) as Record<string, EventOverride | null>;
  return { ...details, recurrence: {
    frequency: recurrence.frequency,
    ...(recurrence.until ? { until: recurrence.until } : {}),
    ...(Object.keys(exceptions).length ? { exceptions } : {}),
  } };
}

export function recursOn(start: string, rule: EventRecurrence, date: string): boolean {
  if (date < start || (rule.until && date > rule.until)) return false;
  if (date === start) return true;
  switch (rule.frequency) {
    case 'daily': return true;
    case 'weekdays': return [1, 2, 3, 4, 5].includes(getDayOfWeek(date));
    case 'weekly': return getDayOfWeek(start) === getDayOfWeek(date);
    case 'monthly': return start.slice(-2) === date.slice(-2);
  }
}

type Schedules = Record<string, DaySchedule>;
const seriesCache = new WeakMap<Schedules, Array<{ date: string; block: TimeBlock }>>();

function getSeries(schedules: Schedules) {
  const cached = seriesCache.get(schedules);
  if (cached) return cached;
  const series = Object.entries(schedules).flatMap(([date, day]) =>
    (day.blocks ?? []).filter((block) => block.source === 'free' && block.event?.recurrence)
      .map((block) => ({ date, block })));
  seriesCache.set(schedules, series);
  return series;
}

/** Virtual occurrences never enter the persisted schedule or its undo snapshots. */
export function calendarDay(schedules: Schedules, date: string): DaySchedule {
  const raw = schedules[date];
  const series = getSeries(schedules);
  if (!series.length && raw) return raw;
  const blocks = (raw?.blocks ?? []).filter((block) => !block.event?.recurrence);
  for (const { date: seriesDate, block } of series) {
    const { recurrence, ...details } = block.event!;
    const exceptions = recurrence!.exceptions ?? {};
    const add = (originalDate: string, override?: EventOverride) => {
      const { name, startTime, endTime, detail } = override ?? block;
      blocks.push({
        ...block, name, startTime, endTime, detail,
        id: originalDate === seriesDate ? block.id : `${block.id}@${originalDate}`,
        event: override ? normalizeDetails(override) : details,
        occurrence: { seriesDate, seriesId: block.id, originalDate },
      });
    };
    if (exceptions[date] === undefined && recursOn(seriesDate, recurrence!, date)) add(date);
    for (const [originalDate, exception] of Object.entries(exceptions)) {
      if (exception?.date === date && recursOn(seriesDate, recurrence!, originalDate)) add(originalDate, exception);
    }
  }
  return { date, items: raw?.items ?? [], blocks };
}
