import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import { normalizeTimeSlotConfigs } from '@/components/dailySchedule/types';
import { buildHomeAgenda, nextHomeEvent } from '@/domain/homeAgenda';
import { useEbbStore } from '@/ebb/store';
import { useGraphStore } from '@/graph/store';
import { useTimelineStore } from '@/store';
import { getUniqueTasks } from '@/store/timelineData';

function readClock() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

export function usePlanningClock(active: boolean) {
  const [clock, setClock] = useState(readClock);
  useEffect(() => {
    if (!active) return;
    let timer: number;
    const tick = () => {
      window.clearTimeout(timer);
      const time = new Date();
      setClock(readClock());
      timer = window.setTimeout(tick, 60_000 - time.getTime() % 60_000);
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, [active]);
  return clock;
}

export function useHomeAgenda(date: string, today: string, active: boolean, clock: string | undefined = undefined) {

  const { tasks, groups, milestones, timelineReady } = useTimelineStore(useShallow((state) => ({
    tasks: state.tasks, groups: state.groups, milestones: state.milestones, timelineReady: state.isHydrated,
  })));
  const { schedules, dailyReady } = useDailyScheduleStore(useShallow((state) => ({
    schedules: state.schedules, dailyReady: state.isHydrated,
  })));
  const { reviews, settings, reviewReady } = useEbbStore(useShallow((state) => ({
    reviews: state.reviewTasks, settings: state.ebbSettings, reviewReady: state.isHydrated,
  })));
  const { nodes, graphReady } = useGraphStore(useShallow((state) => ({
    nodes: state.nodes, graphReady: state.isHydrated,
  })));
  const uniqueTasks = useMemo(() => getUniqueTasks(tasks, groups), [tasks, groups]);
  const archivedNodeIds = useMemo(() => new Set(nodes.filter((node) => node.isArchived).map((node) => node.id)), [nodes]);
  const visibleReviews = useMemo(() => reviews.filter((review) =>
    !review.isArchived && (!review.graphNodeId || !archivedNodeIds.has(review.graphNodeId))), [reviews, archivedNodeIds]);
  const slots = useMemo(() => normalizeTimeSlotConfigs(settings.dailyTimeSlots), [settings.dailyTimeSlots]);
  const agenda = useMemo(() => buildHomeAgenda({
    date, today, tasks: uniqueTasks, milestones, schedules, reviews: visibleReviews, archivedNodeIds, slots,
  }), [date, today, uniqueTasks, milestones, schedules, visibleReviews, archivedNodeIds, slots]);
  const blocks = schedules[date]?.blocks;
  const convertible = useMemo(() => (blocks ?? [])
    .filter((block) => block.source === 'free' && !block.event), [blocks]);
  return { agenda, blocks, convertible,
    next: active && date === today && clock ? nextHomeEvent(agenda.events, clock) : null, visibleReviews, settings,
    dailyReady, ready: timelineReady && dailyReady && reviewReady && graphReady };
}

export function useHomeReviewLabel(date: string, today: string, active: boolean, reviewOpen: boolean) {
  const [state, setState] = useState<{ date: string; label: string } | null>(null);
  useEffect(() => {
    if (!active || reviewOpen) return;
    let cancelled = false;
    const refresh = async () => {
      const { loadDailyReviews, loadReviewTextDrafts } = await import('@/review/repository');
      const [reviews, drafts] = await Promise.all([loadDailyReviews(), loadReviewTextDrafts()]);
      if (cancelled) return;
      const review = reviews.find((entry) => entry.reviewDate === date);
      const label = drafts[date]?.trim() || review?.reviewStatus === 'draft' ? '继续复盘'
        : review?.reviewStatus === 'completed' ? '查看复盘' : date === today ? '写今日复盘' : '写当日复盘';
      setState({ date, label });
    };
    void refresh().catch(() => undefined);
    return () => { cancelled = true; };
  }, [date, today, active, reviewOpen]);
  return state?.date === date ? state.label : '每日复盘';
}
