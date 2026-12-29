import type { TimeSlot } from './types';

const urgencyLevels = ['overdue', 'due', 'normal'] as const;
interface Candidate {
  urgency?: (typeof urgencyLevels)[number];
  duration?: number;
}

/** Keep urgency tiers in order and try two packings within each tier. */
export function planAutoSchedule<T extends Candidate>(
  candidates: readonly T[],
  capacity: ReadonlyMap<TimeSlot, number>,
): { assignments: { item: T; slot: TimeSlot }[]; overflow: T[] } {
  let remaining = new Map(capacity);
  const slots = [...capacity.keys()];
  const targets = new Map<T, TimeSlot>();
  const minutes = (item: T) => item.duration ?? 30;

  for (const urgency of urgencyLevels) {
    const tier = candidates.filter((item) => (item.urgency ?? 'normal') === urgency);
    const shortestFirst = [...tier].sort((a, b) => minutes(a) - minutes(b));
    const longestFirst = [...tier].sort((a, b) => minutes(b) - minutes(a));
    const pack = (ordered: T[]) => {
      const free = new Map(remaining);
      const assigned = new Map<T, TimeSlot>();
      for (const item of ordered) {
        const duration = minutes(item);
        const slot = slots.find((value) => (free.get(value) ?? 0) >= duration);
        if (slot === undefined) continue;
        assigned.set(item, slot);
        free.set(slot, free.get(slot)! - duration);
      }
      return { assigned, free };
    };
    const short = pack(shortestFirst);
    const long = pack(longestFirst);
    const best = long.assigned.size > short.assigned.size ? long : short;
    for (const [item, slot] of best.assigned) targets.set(item, slot);
    remaining = best.free;
  }

  const assignments: { item: T; slot: TimeSlot }[] = [];
  const overflow: T[] = [];
  for (const item of candidates) {
    const slot = targets.get(item);
    if (slot === undefined) overflow.push(item);
    else assignments.push({ item, slot });
  }
  return { assignments, overflow };
}
