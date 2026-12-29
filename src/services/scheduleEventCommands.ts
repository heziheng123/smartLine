import { checkCollision } from '@/components/dailySchedule/conversion';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import type { TimeBlock } from '@/components/dailySchedule/types';
import { isValidCalendarDate } from '@/utils/dateSafe';

export type ScheduleEventDraft = Pick<TimeBlock, 'name' | 'startTime' | 'endTime'> & {
  location: string;
  notes: string;
};

function sameEvent(current: TimeBlock | undefined, baseline: TimeBlock): boolean {
  return Boolean(current && current.source === 'free' && current.sourceId === baseline.sourceId
    && current.name === baseline.name && current.startTime === baseline.startTime
    && current.endTime === baseline.endTime && current.detail === baseline.detail
    && current.event?.location === baseline.event?.location && Boolean(current.event) === Boolean(baseline.event));
}

export function saveScheduleEvent(
  date: string,
  draft: ScheduleEventDraft,
  original?: { date: string; block: TimeBlock },
): string | undefined {
  const state = useDailyScheduleStore.getState();
  if (!state.isHydrated) return '日程仍在加载，请稍后再试。';
  const name = draft.name.trim();
  if (!name || !isValidCalendarDate(date)) return '请填写事件名称和有效日期。';
  const clockTime = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!clockTime.test(draft.startTime) || !clockTime.test(draft.endTime) || draft.startTime >= draft.endTime) {
    return '开始时间必须早于结束时间。';
  }
  const blocks = state.schedules[date]?.blocks ?? [];
  if (original) {
    const current = state.schedules[original.date]?.blocks.find((block) => block.id === original.block.id);
    if (!sameEvent(current, original.block)) return '事件已在其他位置修改。请关闭后重新打开。';
    if (date !== original.date && [...blocks, ...(state.schedules[date]?.items ?? [])].some((entry) => entry.id === original.block.id)) {
      return '目标日期已有同一条安排，请重新打开后再试。';
    }
  }
  const collision = checkCollision(original?.date === date ? original.block.id : null, draft.startTime, draft.endTime, blocks);
  if (collision.overlap) return '该时间与已有时间块重叠，请调整开始或结束时间。';
  const location = draft.location.trim();
  const patch = {
    name,
    startTime: draft.startTime,
    endTime: draft.endTime,
    detail: draft.notes.trim(),
    event: location ? { location } : {},
    completedDate: undefined,
    completed: undefined,
  };
  if (original) state.updateTimeBlock(original.date, original.block.id, patch, date);
  else state.addTimeBlock(date, { ...patch, source: 'free', sourceId: `event-${crypto.randomUUID()}` });
}

export function removeScheduleEvent(date: string, baseline: TimeBlock): string | undefined {
  const state = useDailyScheduleStore.getState();
  const current = state.schedules[date]?.blocks.find((block) => block.id === baseline.id);
  if (!current?.event || !sameEvent(current, baseline)) return '事件已在其他位置修改。请关闭后重新打开。';
  state.removeTimeBlock(date, baseline.id);
}
