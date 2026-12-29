import type { SmartBlockDragPayload } from '@/types';

export type WeekMatrixContext = {
  cursor: string;
  mode: 'week' | 'month';
  groupMode: 'tag' | 'project';
};

export interface DailyNavigationRequest {
  id: number;
  date: string;
  eventId?: string;
  panel?: 'review';
}

export const BACKLOG_DRAG_CONTEXT_EVENT = 'smart-line:backlog-drag-context';

export function publishBacklogDragContext(detail: SmartBlockDragPayload | null) {
  window.dispatchEvent(new CustomEvent(BACKLOG_DRAG_CONTEXT_EVENT, { detail }));
}

const WEEK_RESTORE_CONTEXT_KEY = 'smart-line-week-restore-context';
const GRAPH_FOCUS_NODE_KEY = 'smart-line-graph-focus-node';
const EBB_FOCUS_REVIEW_KEY = 'smart-line-ebb-focus-review';

type View = 'timeline' | 'ebb' | 'daily-schedule' | 'week-matrix' | 'knowledge-graph';

function navigate(view: View, detail: Record<string, unknown> = {}) {
  window.dispatchEvent(new CustomEvent('tl-navigate', { detail: { view, ...detail } }));
}

function takeJson<T>(key: string): T | null {
  try {
    const value = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return value ? JSON.parse(value) as T : null;
  } catch {
    return null;
  }
}

function storeJson(key: string, value: unknown) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* optional bridge state */ }
}

export function openDailyFromWeek(date: string, context: WeekMatrixContext) {
  navigate('daily-schedule', { date, weekContext: context });
}

export function openDailyDate(date: string, target: Pick<DailyNavigationRequest, 'eventId' | 'panel'> = {}) {
  navigate('daily-schedule', { date, ...target });
}

export function returnToWeek(context: WeekMatrixContext) {
  storeJson(WEEK_RESTORE_CONTEXT_KEY, context);
  navigate('week-matrix', { weekContext: context });
}

export function takeWeekRestoreContext() {
  return takeJson<WeekMatrixContext>(WEEK_RESTORE_CONTEXT_KEY);
}

export function openParentProject(taskId: string) {
  navigate('timeline', { taskId });
}

export function openProjectDocument(taskId: string, blockId: string) {
  navigate('timeline', { taskId, blockId });
}

export function openWeekPosition(date: string) {
  const context = { cursor: date, mode: 'week', groupMode: 'tag' } satisfies WeekMatrixContext;
  storeJson(WEEK_RESTORE_CONTEXT_KEY, context);
  navigate('week-matrix', { weekContext: context });
}

export function openKnowledgeNode(nodeId: string) {
  try { sessionStorage.setItem(GRAPH_FOCUS_NODE_KEY, nodeId); } catch { /* focus is optional */ }
  navigate('knowledge-graph');
}

export function peekKnowledgeNodeFocus() {
  try {
    return sessionStorage.getItem(GRAPH_FOCUS_NODE_KEY);
  } catch {
    return null;
  }
}

export function clearKnowledgeNodeFocus() {
  try { sessionStorage.removeItem(GRAPH_FOCUS_NODE_KEY); } catch { /* focus is optional */ }
}

export function openReviewPlan(reviewTaskId: string) {
  try { sessionStorage.setItem(EBB_FOCUS_REVIEW_KEY, reviewTaskId); } catch { /* focus is optional */ }
  navigate('ebb');
}

export function peekReviewPlanFocus() {
  try {
    return sessionStorage.getItem(EBB_FOCUS_REVIEW_KEY);
  } catch {
    return null;
  }
}

export function clearReviewPlanFocus() {
  try { sessionStorage.removeItem(EBB_FOCUS_REVIEW_KEY); } catch { /* focus is optional */ }
}
