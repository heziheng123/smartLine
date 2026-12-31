import ICAL from 'ical.js';
import type { DaySchedule, TimeBlock } from '@/components/dailySchedule/types';
import { addDays, diffDays, formatDateLocal, isValidCalendarDate } from '@/utils/dateSafe';
import { isEventTimeRange } from '@/domain/calendarEvents';

export const MAX_CALENDAR_FILE_BYTES = 2 * 1024 * 1024;
const MAX_IMPORTED_BLOCKS = 5_000;
const MAX_ITERATIONS = 100_000;

export interface CalendarImport {
  entries: Array<{ date: string; block: TimeBlock }>;
  skipped: number;
}

function z(value: number) {
  return String(value).padStart(2, '0');
}

function wallTime(time: ICAL.Time) {
  if (time.isDate || time.zone === ICAL.Timezone.localTimezone) {
    return { date: `${String(time.year).padStart(4, '0')}-${z(time.month)}-${z(time.day)}`,
      time: time.isDate ? '00:00' : `${z(time.hour)}:${z(time.minute)}` };
  }
  const local = time.toJSDate();
  return { date: formatDateLocal(local), time: `${z(local.getHours())}:${z(local.getMinutes())}` };
}

function attachIanaZones(calendar: ICAL.Component) {
  const getEmbedded = calendar.getTimeZoneByID.bind(calendar);
  const zones = new Map<string, ICAL.Timezone>();
  calendar.getTimeZoneByID = (id) => {
    const embedded = getEmbedded(id);
    if (embedded) return embedded;
    const cached = zones.get(id);
    if (cached) return cached;
    const format = new Intl.DateTimeFormat('en-GB', {
      timeZone: id, timeZoneName: 'longOffset', year: 'numeric',
    });
    function offsetAt(timestamp: number) {
      const text = format.formatToParts(timestamp).find(({ type }) => type === 'timeZoneName')?.value ?? '';
      const match = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(text);
      return match ? (match[1] === '-' ? -1 : 1) * (+match[2] * 3600 + +match[3] * 60 + +(match[4] ?? 0)) : 0;
    }
    const zone = new ICAL.Timezone({ tzid: id });
    zone.utcOffset = (time) => {
      const wall = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
      const before = offsetAt(wall - 86_400_000);
      const after = offsetAt(wall + 86_400_000);
      // Use the first matching instant on a fall-back overlap, and the previous offset in a spring-forward gap.
      const matches = [before, after].filter((offset) => offsetAt(wall - offset * 1000) === offset);
      return matches.length ? Math.max(...matches) : before;
    };
    zones.set(id, zone);
    return zone;
  };
}

export function parseCalendarImport(raw: string, from: string, through: string): CalendarImport {
  if (!isValidCalendarDate(from) || !isValidCalendarDate(through) || from > through || diffDays(through, from) > 730) {
    throw new Error('请选择有效的导入日期范围，最多两年。');
  }
  if (raw.length > MAX_CALENDAR_FILE_BYTES) throw new Error('请选择 2 MB 以内的 .ics 文件。');
  const calendar = new ICAL.Component(ICAL.parse(raw));
  if (calendar.name !== 'vcalendar') throw new Error('文件不是有效的 .ics 日历。');
  attachIanaZones(calendar);

  const entries = new Map<string, CalendarImport['entries'][number]>();
  let skipped = 0;
  let iterations = 0;
  const exceptionsByUid = new Map<string, ICAL.Component[]>();
  const events = calendar.getAllSubcomponents('vevent');
  for (const event of events) {
    const uid = event.getFirstPropertyValue('uid');
    if (typeof uid !== 'string' || !event.hasProperty('recurrence-id')) continue;
    const group = exceptionsByUid.get(uid) ?? [];
    group.push(event);
    exceptionsByUid.set(uid, group);
  }
  const handled = new Set<ICAL.Component>();

  const add = (event: ICAL.Event, startTime: ICAL.Time, endTime: ICAL.Time, recurrenceId?: ICAL.Time, master?: ICAL.Event) => {
    if (event.component.getFirstPropertyValue('status') === 'CANCELLED') return;
    if (!event.uid || !startTime || !endTime) { skipped += 1; return; }
    const start = wallTime(startTime);
    const end = wallTime(endTime);
    if (start.date > through || end.date < from) return;
    if ((event.component.getFirstPropertyValue('transp') ?? master?.component.getFirstPropertyValue('transp')) === 'TRANSPARENT') {
      skipped += 1;
      return;
    }
    if (start.date === end.date && !isEventTimeRange(start.time, end.time)) { skipped += 1; return; }
    const name = (event.summary ?? master?.summary)?.trim().slice(0, 160) || '未命名事件';
    const location = (event.location ?? master?.location)?.trim().slice(0, 200);
    const detail = (event.description ?? master?.description)?.trim().slice(0, 2000);
    for (let date = start.date < from ? from : start.date; date <= end.date && date <= through; date = addDays(date, 1)) {
      const startClock = date === start.date ? start.time : '00:00';
      const endClock = date === end.date ? end.time : '24:00';
      if (!isEventTimeRange(startClock, endClock)) continue;
      const segment = diffDays(date, start.date);
      const sourceId = `ics:${JSON.stringify([event.uid, recurrenceId?.toString() ?? '', segment])}`;
      entries.set(sourceId, { date, block: {
        id: sourceId, sourceId, source: 'free', name, startTime: startClock, endTime: endClock,
        detail, event: location ? { location } : {},
      } });
      if (entries.size > MAX_IMPORTED_BLOCKS) throw new Error('导入范围内有超过 5000 条安排，请缩短日期范围。');
    }
  };

  for (const component of events) {
    if (component.hasProperty('recurrence-id')) continue;
    const uid = component.getFirstPropertyValue('uid');
    if (typeof uid !== 'string' || !component.hasProperty('dtstart')) { skipped += 1; continue; }
    const exceptions = exceptionsByUid.get(uid) ?? [];
    if (component.getFirstPropertyValue('status') === 'CANCELLED') {
      exceptions.forEach((exception) => handled.add(exception));
      continue;
    }
    const cancellations = exceptions.filter((entry) => entry.getFirstPropertyValue('status') === 'CANCELLED');
    const changes = exceptions.filter((entry) => !cancellations.includes(entry) && entry.hasProperty('dtstart'));
    const cancelledDates = new Set(cancellations.map((entry) => new ICAL.Event(entry).recurrenceId.toUnixTime()));
    const cancelledFrom = Math.min(...cancellations
      .filter((entry) => entry.getFirstProperty('recurrence-id')?.getParameter('range') === 'THISANDFUTURE')
      .map((entry) => new ICAL.Event(entry).recurrenceId.toUnixTime()));
    const event = new ICAL.Event(component, { exceptions: changes });
    if (!event.isRecurring()) {
      add(event, event.startDate, event.endDate);
      continue;
    }
    const iterator = event.iterator();
    for (let occurrence = iterator.next(); occurrence; occurrence = iterator.next()) {
      if (++iterations > MAX_ITERATIONS) throw new Error('重复事件过多，无法安全展开此文件。');
      if (wallTime(occurrence).date > through) break;
      const timestamp = occurrence.toUnixTime();
      if (timestamp >= cancelledFrom) break;
      if (cancelledDates.has(timestamp)) continue;
      const match = event.getOccurrenceDetails(occurrence);
      if (match.item.recurrenceId?.toString() === occurrence.toString()
        || match.item.recurrenceId?.compare(occurrence) === 0) handled.add(match.item.component);
      add(match.item, match.startDate, match.endDate, occurrence, event);
    }
  }
  // An exception can move into the import range from a date beyond its end.
  for (const exceptions of exceptionsByUid.values()) {
    for (const component of exceptions) {
      if (handled.has(component) || component.getFirstPropertyValue('status') === 'CANCELLED') continue;
      if (!component.hasProperty('dtstart')) { skipped += 1; continue; }
      const event = new ICAL.Event(component);
      add(event, event.startDate, event.endDate, event.recurrenceId);
    }
  }
  return { entries: [...entries.values()], skipped };
}

export function mergeCalendarImport(schedules: Record<string, DaySchedule>, calendar: CalendarImport) {
  const existing = new Set(Object.values(schedules).flatMap((day) => day.blocks.map((block) => block.sourceId)));
  const next = { ...schedules };
  let added = 0;
  for (const { date, block } of calendar.entries) {
    if (existing.has(block.sourceId)) continue;
    const day = next[date] ?? { date, blocks: [], items: [] };
    next[date] = { ...day, blocks: [...day.blocks, block] };
    existing.add(block.sourceId);
    added += 1;
  }
  return { schedules: next, added, duplicates: calendar.entries.length - added };
}
