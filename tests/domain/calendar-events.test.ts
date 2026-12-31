import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarDay } from '../../src/domain/calendarEvents';
import { mergeCalendarImport, parseCalendarImport } from '../../src/domain/icalImport';
import { normalizeDailySchedules } from '../../src/components/dailySchedule/store';
import { preciseMinutesInSlot } from '../../src/components/dailySchedule/conversion';
import { DEFAULT_TIME_SLOT_CONFIGS, type TimeBlock } from '../../src/components/dailySchedule/types';

test('series exceptions survive schedule normalization and apply occupancy only on the resulting date', () => {
  const anchor = '2026-10-13';
  const series: TimeBlock = {
    id: 'class', sourceId: 'event-class', source: 'free', name: '课程',
    startTime: '09:00', endTime: '10:00',
    event: { reminderMinutes: 0, recurrence: {
      frequency: 'weekly', until: '2026-11-06',
      exceptions: {
        '2026-10-13': null,
        '2026-10-20': { date: '2026-10-21', name: '补课', startTime: '11:30', endTime: '12:30', detail: '', reminderMinutes: 10 },
      },
    } },
  };
  const schedules = normalizeDailySchedules({ [anchor]: { date: anchor, items: [], blocks: [series] } });
  assert.equal(calendarDay(schedules, anchor).blocks.length, 0);
  assert.equal(calendarDay(schedules, '2026-10-20').blocks.length, 0);
  const moved = calendarDay(schedules, '2026-10-21').blocks;
  assert.equal(moved[0].occurrence?.originalDate, '2026-10-20');
  assert.equal(moved[0].event?.reminderMinutes, 10);
  assert.equal(preciseMinutesInSlot(moved, DEFAULT_TIME_SLOT_CONFIGS[0]), 30);
  assert.equal(preciseMinutesInSlot(moved, DEFAULT_TIME_SLOT_CONFIGS[1]), 30);
  assert.equal(calendarDay(schedules, '2026-10-27').blocks[0].event?.reminderMinutes, 0);
  assert.equal(calendarDay(schedules, '2026-11-10').blocks.length, 0);
  assert.equal(Object.keys(schedules).length, 1);
});

test('ICS import expands recurrence, respects cancellations and moved instances, and occupies full all-day time', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:class', 'DTSTART:20261013T090000', 'DTEND:20261013T100000',
    'SUMMARY:课程', 'RRULE:FREQ=DAILY;COUNT=5', 'EXDATE:20261014T090000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:class', 'RECURRENCE-ID:20261015T090000', 'STATUS:CANCELLED', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:class', 'RECURRENCE-ID:20261017T090000', 'DTSTART:20261014T140000',
    'DTEND:20261014T150000', 'SUMMARY:补课', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:trip', 'DTSTART;VALUE=DATE:20261015', 'DTEND;VALUE=DATE:20261017',
    'SUMMARY:外出', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const imported = parseCalendarImport(ics, '2026-10-13', '2026-10-16');
  const merged = mergeCalendarImport({}, imported);
  assert.equal(merged.added, 5);
  const schedules = normalizeDailySchedules(merged.schedules);
  assert.deepEqual(calendarDay(schedules, '2026-10-14').blocks.map(({ name, startTime }) => [name, startTime]), [['补课', '14:00']]);
  const allDay = calendarDay(schedules, '2026-10-15').blocks;
  assert.deepEqual(allDay.map(({ name, startTime, endTime }) => [name, startTime, endTime]), [['外出', '00:00', '24:00']]);
  assert.equal(preciseMinutesInSlot(allDay, DEFAULT_TIME_SLOT_CONFIGS[0]), 360);
  assert.equal(mergeCalendarImport(schedules, imported).duplicates, 5);
});

test('ICS import resolves IANA time zones without an embedded VTIMEZONE', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:call',
    'DTSTART;TZID=America/New_York:20260701T100000', 'DTEND;TZID=America/New_York:20260701T110000',
    'SUMMARY:电话', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const { entries: [{ date, block }] } = parseCalendarImport(ics, '2026-06-30', '2026-07-02');
  const localStart = new Date('2026-07-01T14:00:00Z');
  const localDate = `${localStart.getFullYear()}-${String(localStart.getMonth() + 1).padStart(2, '0')}-${String(localStart.getDate()).padStart(2, '0')}`;
  assert.equal(date, localDate);
  assert.equal(block.startTime, `${String(localStart.getHours()).padStart(2, '0')}:${String(localStart.getMinutes()).padStart(2, '0')}`);
});
