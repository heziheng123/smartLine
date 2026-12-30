const POOL_RAIL_MIN_WIDTH = 760;
const COMPACT_EVENT_RAIL_WIDTH = 824;
const FULL_EVENT_RAIL_WIDTH = 1100;
export const DEFAULT_EVENT_WIDTH = 248;
export const DEFAULT_POOL_WIDTH = 302;
export const COLUMN_PREFERENCES = 'smartline-planner-columns';
export const MIN_EVENTS = 172;
export const MIN_POOL = 224;
const COLLAPSED_WIDTH = 42;
const COLUMN_SPACING = 24;

export function readPlannerColumns(): { event: number; pool: number; eventsCollapsed: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem(COLUMN_PREFERENCES) ?? '{}');
    return {
      event: Number.isFinite(saved?.event) ? saved.event : DEFAULT_EVENT_WIDTH,
      pool: Number.isFinite(saved?.pool) ? saved.pool : DEFAULT_POOL_WIDTH,
      eventsCollapsed: saved?.eventsCollapsed === true,
    };
  } catch {
    return { event: DEFAULT_EVENT_WIDTH, pool: DEFAULT_POOL_WIDTH, eventsCollapsed: false };
  }
}

export function getPlannerLayout(bodyWidth: number) {
  const eventLayout = bodyWidth >= FULL_EVENT_RAIL_WIDTH ? 'full' : bodyWidth >= COMPACT_EVENT_RAIL_WIDTH ? 'compact' : 'drawer';
  return { eventLayout, poolInDrawer: bodyWidth < POOL_RAIL_MIN_WIDTH };
}

export function getPlannerColumnSizes(bodyWidth: number, columns: ReturnType<typeof readPlannerColumns>, poolOpen: boolean) {
  const { eventLayout, poolInDrawer } = getPlannerLayout(bodyWidth);
  const showEventRail = eventLayout !== 'drawer' && !columns.eventsCollapsed;
  const centerMin = eventLayout === 'full' ? 420 : 360;
  const poolReservedSpace = poolInDrawer ? 0 : poolOpen
    ? Math.max(MIN_POOL, Math.min(510, columns.pool, bodyWidth - centerMin - MIN_EVENTS - COLUMN_SPACING))
    : COLLAPSED_WIDTH;
  const eventMax = Math.max(MIN_EVENTS, Math.min(360, bodyWidth - centerMin - poolReservedSpace - COLUMN_SPACING));
  const getEventWidth = (preferred: number) => {
    const width = preferred === DEFAULT_EVENT_WIDTH && eventLayout === 'compact' ? 202 : preferred;
    return Math.max(MIN_EVENTS, Math.min(eventMax, width));
  };
  const eventWidth = getEventWidth(columns.event);
  const occupiedEventWidth = showEventRail ? eventWidth : eventLayout !== 'drawer' ? COLLAPSED_WIDTH : 0;
  const poolMax = Math.max(MIN_POOL, Math.min(510, bodyWidth - centerMin - occupiedEventWidth - COLUMN_SPACING));
  const poolWidth = Math.max(MIN_POOL, Math.min(poolMax, columns.pool));
  return { eventMax, getEventWidth, eventWidth, poolMax, poolWidth };
}
