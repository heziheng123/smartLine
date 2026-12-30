import type { ReviewSyncState } from '@/review/repository';
import type { WorkspaceStorageField } from './workspaceSyncQueueCore';

export const moduleSyncStatus = {
  local: { t: '仅本机', c: '#6B7280', bg: '#F3F4F6' },
  pending: { t: '待云端确认', c: '#92400E', bg: '#FEF3C7' },
  confirmed: { t: '已获云端确认', c: '#065F46', bg: '#D1FAE5' },
  conflict: { t: '发现冲突', c: '#991B1B', bg: '#FEE2E2' },
  error: { t: '同步失败', c: '#991B1B', bg: '#FEE2E2' },
  unknown: { t: '尚无确认记录', c: '#6B7280', bg: '#F3F4F6' },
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
