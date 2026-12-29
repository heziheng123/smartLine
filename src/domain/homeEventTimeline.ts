import { timeToMinutes } from '@/components/dailySchedule/conversion';
import type { TimeBlock } from '@/components/dailySchedule/types';

interface TimelineInterval {
  event: TimeBlock;
  start: number;
  end: number;
}

type TimelinePlacement = TimelineInterval & { lane: number; laneCount: number };

export function getEventTimelineGaps(blocks: TimeBlock[], start: number, end: number) {
  const occupied = blocks.map((block) => ({
    start: Math.max(start, timeToMinutes(block.startTime)),
    end: Math.min(end, timeToMinutes(block.endTime)),
  })).filter((interval) => interval.start < interval.end).sort((a, b) => a.start - b.start);
  const gaps: Array<{ start: number; end: number }> = [];
  let cursor = start;
  for (const interval of occupied) {
    if (interval.start > cursor) gaps.push({ start: cursor, end: interval.start });
    cursor = Math.max(cursor, interval.end);
  }
  if (cursor < end) gaps.push({ start: cursor, end });
  return gaps;
}

export function buildHomeEventTimeline(events: TimeBlock[], clock?: string) {
  const intervals = events.map((event) => ({
    event,
    start: timeToMinutes(event.startTime),
    end: timeToMinutes(event.endTime),
  })).filter(({ start, end }) => start >= 0 && end <= 1440 && start < end)
    .sort((a, b) => a.start - b.start || b.end - a.end || a.event.id.localeCompare(b.event.id));
  if (!intervals.length) return null;

  const placements: TimelinePlacement[] = [];
  let laneEnds: number[] = [];
  let group: Array<TimelineInterval & { lane: number }> = [];
  let groupEnd = 0;
  const finishGroup = () => {
    for (const entry of group) placements.push({ ...entry, laneCount: laneEnds.length });
    group = [];
    laneEnds = [];
  };

  for (const interval of intervals) {
    if (interval.start >= groupEnd) finishGroup();
    const freeLane = laneEnds.findIndex((end) => end <= interval.start);
    const lane = freeLane < 0 ? laneEnds.length : freeLane;
    laneEnds[lane] = interval.end;
    group.push({ ...interval, lane });
    groupEnd = Math.max(groupEnd, interval.end);
  }
  finishGroup();

  const now = timeToMinutes(clock);
  const firstHour = Math.floor(intervals[0].start / 60);
  const lastHour = Math.ceil(groupEnd / 60);
  const nowHour = Number.isFinite(now) ? now / 60 : firstHour;
  const start = 60 * Math.max(0, Math.min(firstHour - 1, Math.floor(nowHour)));
  const end = 60 * Math.min(24, Math.max(lastHour + 1, Math.ceil(nowHour)));
  const ticks = [start];
  for (let minute = Math.floor(start / 120) * 120 + 120; minute < end; minute += 120) ticks.push(minute);
  ticks.push(end);
  return { start, end, now, ticks, placements };
}
