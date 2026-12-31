import type { ReviewSyncState } from '@/review/repository';
import type { WorkspaceStorageField } from './workspaceSyncQueueCore';

export const moduleSyncStatus = {
  local: { t: '仅本机', c: 'var(--ui-text-muted)', bg: 'var(--ui-surface-muted)' },
  pending: { t: '待云端确认', c: 'var(--ui-warning)', bg: 'var(--ui-warning-soft)' },
  confirmed: { t: '已获云端确认', c: 'var(--ui-success)', bg: 'var(--ui-success-soft)' },
  conflict: { t: '发现冲突', c: 'var(--ui-danger)', bg: 'var(--ui-danger-soft)' },
  error: { t: '同步失败', c: 'var(--ui-danger)', bg: 'var(--ui-danger-soft)' },
  unknown: { t: '尚无确认记录', c: 'var(--ui-text-muted)', bg: 'var(--ui-surface-muted)' },
} as const;

export type ModuleSyncStatus = keyof typeof moduleSyncStatus;

export const workspaceSyncModuleFields = {
  timeline: ['tasks', 'groups', 'notes', 'milestones', 'lifeStages'],
  lifeMap: ['lifeMapAreas', 'lifeMapPlanGroups', 'lifeMapStages', 'lifeMapThemes', 'lifeMapGoals',
    'lifeMapSystems', 'lifeMapSystemCheckIns', 'lifeMapEvents', 'lifeMapFocuses', 'lifeMapNotes', 'lifeMapReviews'],
  ebb: ['reviewTasks', 'inboxItems', 'outlineNodes', 'ebbSettings'],
  daily: ['schedules'],
  graph: ['nodes'],
} satisfies Record<string, WorkspaceStorageField[]>;

export function summarizeReviewSync(states: ReviewSyncState['status'][]): ModuleSyncStatus {
  if (states.includes('conflict')) return 'conflict';
  if (states.includes('sync_error')) return 'error';
  if (states.includes('sync_pending')) return 'pending';
  if (states.includes('local_only')) return 'local';
  return states.includes('synced') ? 'confirmed' : 'unknown';
}
