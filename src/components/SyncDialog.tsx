import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Cloud, Download, Upload } from 'lucide-react';
import { useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import { useGraphStore } from '@/graph/store';
import { useLifeMapStore } from '@/lifeMap/store';
import { useAuth } from '@/auth/AuthContext';
import { liveblocksAuthMode } from '@/auth/config';
import { subscribeToWhiteboardSync, whiteboardHasConflictCopy, whiteboardSyncState } from '@/whiteboard/sync';
import { loadDailyReviews, loadReviewSyncStates, REVIEW_SYNC_CHANGED } from '@/review/repository';
import { moduleSyncStatus, summarizeReviewSync, workspaceSyncModuleFields, type ModuleSyncStatus } from '@/services/moduleSyncStatus';
import { backupCoverageLabels, backupLocalOnly, previewWorkspaceRestore } from '@/services/workspaceRestorePreview';
import {
  createLocalSnapshot, createWorkspaceBackupWithMindMap, downloadWorkspaceBackup, downloadWorkspaceBackupValue,
  restoreWorkspaceBackup, validateWorkspaceBackup,
  type WorkspaceBackup,
} from '@/services/workspaceBackup';
import {
  WORKSPACE_POINTS_EVENT,
  deleteWorkspaceRecoveryPoint,
  listWorkspaceRecoveryPoints,
  loadWorkspaceRecoveryPointBackup,
  pullCloudAutoSnapshotInterval,
  pushCloudAutoSnapshotInterval,
  type WorkspaceRecoveryPoint,
} from '@/services/workspacePoints';
import { saveAutoSnapshotIntervalMinutes } from '@/services/workspaceSnapshotSettings';
import WorkspaceTimePoints from '@/components/WorkspaceTimePoints';
import { WorkspaceAuditFindings } from '@/components/WorkspaceAuditFindings';
import { listWorkspaceDailyHistoryDates, loadWorkspaceDailyHistory } from '@/services/workspaceHistory';
import {
  readWorkspaceSyncSettings, reconnectConfiguredWorkspace, disconnectWorkspace, retryWorkspaceSyncNow,
  readWorkspaceServerRestoreRevision,
  readWorkspaceSyncRuntimeState, WORKSPACE_SYNC_RUNTIME_EVENT,
  activateWorkspaceWithLegacyDiscovery, readPendingWorkspaceActivationConflict,
  resolveUnifiedWorkspaceConflict, WORKSPACE_ACTIVATION_CONFLICT_EVENT,
  downloadMigrationReport, inspectLegacyWorkspace, migrateLegacyWorkspace, isWorkspaceConnectionInProgress, isWorkspaceAutoDiscoveryPaused,
} from '@/services/workspaceSync';
import { requestConfirmation } from '@/services/confirmation';
import { isCurrentTabSyncLeader, readWorkspaceTabLeadershipEpoch } from '@/services/workspaceTabCoordinator';
import { createCurrentWorkspaceAuditReport, downloadCurrentWorkspaceAuditReport } from '@/services/workspaceAudit';
import type { WorkspaceAuditReport } from '@/services/workspaceAuditCore';
import { compareConflictCopyWithCurrent, discardAllResolvedWorkspaceConflicts, discardResolvedWorkspaceConflict, discardWorkspaceAlternate, discardWorkspaceConflict, listWorkspaceAlternates, listWorkspaceConflicts, readPendingWorkspaceSync, restoreWorkspaceAlternate, restoreWorkspaceConflictFields, type WorkspaceAlternateRecord, type WorkspaceConflictRecord } from '@/services/workspaceOfflineQueue';
import { isActiveWorkspaceConflict, readWorkspaceQueueSafetySnapshot, RESOLVED_CONFLICT_RETENTION_DAYS, WORKSPACE_QUEUE_EVENT, type WorkspaceStorageField } from '@/services/workspaceSyncQueueCore';
import {
  readWorkspaceSyncDiagnostics,
  WORKSPACE_SYNC_DIAGNOSTICS_EVENT,
  type WorkspaceSyncDiagnostics,
} from '@/services/workspaceSyncDiagnostics';
import { describeWorkspaceConflictPath, formatWorkspacePropertyPath, parseWorkspaceConflictPath } from '@/services/workspaceSyncCore';
import { useShallow } from 'zustand/react/shallow';

interface SyncDialogProps { onClose: () => void }

const LAST_MANUAL_EXPORT_KEY = 'smart-line-last-manual-export';
function readLastManualExport(): string | null {
  try {
    const v = localStorage.getItem(LAST_MANUAL_EXPORT_KEY);
    return v && !Number.isNaN(Date.parse(v)) ? v : null;
  } catch { return null; }
}
function describeExport(): string {
  const v = readLastManualExport();
  if (!v) return '还没导出过，建议现在导出一份';
  const d = Math.floor((Date.now() - new Date(v).getTime()) / 86400000);
  if (d <= 0) return '今天已经导出过';
  if (d === 1) return '昨天导出过';
  return `${d} 天前导出过${d >= 7 ? '，建议重新导出' : ''}`;
}

const FIELD_LABELS: Partial<Record<WorkspaceStorageField, string>> = {
  tasks: '项目任务', groups: '项目分组', notes: '便签', milestones: '里程碑', lifeStages: '人生阶段',
  lifeMapAreas: '人生地图 · 领域', lifeMapPlanGroups: '人生地图 · 计划分组', lifeMapStages: '人生地图 · 时期',
  lifeMapThemes: '人生地图 · 主题', lifeMapGoals: '人生地图 · 目标', lifeMapSystems: '人生地图 · 系统',
  lifeMapSystemCheckIns: '人生地图 · 打卡', lifeMapEvents: '人生地图 · 事件', lifeMapFocuses: '人生地图 · 专注',
  lifeMapNotes: '人生地图 · 笔记', lifeMapReviews: '人生地图 · 复盘',
  reviewTasks: '复习任务', inboxItems: '复习收件箱', outlineNodes: '复习大纲', ebbSettings: '复习设置',
  schedules: '每日安排', nodes: '知识节点',
};

const MODULE_LABELS: Record<string, string> = {
  timeline: '项目规划', lifeMap: '人生地图', ebb: '艾宾浩斯复习', daily: '每日安排', graph: '知识大盘',
};

function conflictFieldLabels(conflict: WorkspaceConflictRecord): string {
  const fields = Object.keys(conflict.pending.fields) as WorkspaceStorageField[];
  const labels = fields.map((field) => FIELD_LABELS[field] ?? field);
  return labels.length > 0 ? labels.join('、') : '无数据字段';
}

/** Human-readable entity/property conflict details, e.g. 项目任务 · 实体 one · title. */
function conflictDetailLabels(conflict: WorkspaceConflictRecord): string[] {
  const paths = conflict.conflictPaths ?? [];
  return paths.map((path) => {
    const parsed = parseWorkspaceConflictPath(path);
    const fieldLabel = FIELD_LABELS[parsed.field as WorkspaceStorageField] ?? parsed.field;
    const entity = parsed.entityId ? `实体 ${parsed.entityId}` : '';
    const what = parsed.isOrder ? '顺序' : formatWorkspacePropertyPath(parsed.property);
    return [fieldLabel, entity, what].filter(Boolean).join(' · ');
  });
}

function conflictModuleLabels(conflict: WorkspaceConflictRecord): string {
  const fields = Object.keys(conflict.pending.fields) as WorkspaceStorageField[];
  const covered = new Set<WorkspaceStorageField>(Object.values(workspaceSyncModuleFields).flat());
  const modules: string[] = [];
  for (const [module, moduleFields] of Object.entries(workspaceSyncModuleFields)) {
    if (fields.some((field) => (moduleFields as WorkspaceStorageField[]).includes(field))) {
      modules.push(MODULE_LABELS[module] ?? module);
    }
  }
  if (fields.some((field) => !covered.has(field))) modules.push('其他');
  return modules.length > 0 ? modules.join('、') : '未知模块';
}

function conflictCopySizeKb(conflict: WorkspaceConflictRecord): string {
  try { return (JSON.stringify(conflict.pending.fields).length / 1024).toFixed(1); } catch { return '?'; }
}

function conflictResolutionLabel(conflict: WorkspaceConflictRecord): string {
  if (conflict.status === 'discarded') return '已确认保留当前数据';
  return conflict.resolution === 'manual' ? '曾被手动恢复过' : '自动裁决，保留了当前数据';
}

function formatConflictTime(value: string | undefined): string {
  if (!value) return '未知时间';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN');
}

function describeAlternateValue(value: unknown): string {
  try {
    if (value === undefined) return '（无）';
    if (value === null) return 'null';
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (!text) return '（空）';
    return text.length > 60 ? `${text.slice(0, 60)}…` : text;
  } catch {
    return '（无法预览）';
  }
}

const SyncDialog: React.FC<SyncDialogProps> = ({ onClose }) => {
  const auth = useAuth();
  const owner = auth.enabled && auth.status === 'authenticated' ? auth.userId : undefined;
  const whiteboardStatus = useSyncExternalStore(subscribeToWhiteboardSync, (): ModuleSyncStatus => {
    if (!owner) return 'local';
    const state = whiteboardSyncState(owner);
    if (state === 'error') return 'error';
    if (whiteboardHasConflictCopy(owner)) return 'conflict';
    return state === 'synced' ? 'confirmed' : 'pending';
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const issuesRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const timeline = useTimelineStore(useShallow((s) => ({ enabled: s.syncEnabled, status: s.syncStatus })));
  const ebb = useEbbStore(useShallow((s) => ({ enabled: s.syncEnabled, status: s.syncStatus })));
  const daily = useDailyScheduleStore(useShallow((s) => ({ enabled: s.syncEnabled, status: s.syncStatus })));
  const graph = useGraphStore(useShallow((s) => ({ enabled: s.syncEnabled, status: s.syncStatus })));
  const lifeMap = useLifeMapStore(useShallow((s) => ({ enabled: s.syncEnabled, status: s.syncStatus })));
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingFields, setPendingFields] = useState<WorkspaceStorageField[] | null>(null);
  const [reviewStatus, setReviewStatus] = useState<ModuleSyncStatus>('unknown');
  const [restoring, setRestoring] = useState(false);
  const [conflicts, setConflicts] = useState<WorkspaceConflictRecord[]>([]);
  const [showIssues, setShowIssues] = useState(false);
  const [checkingAudit, setCheckingAudit] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [retryingPending, setRetryingPending] = useState(false);
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  const auditRequest = useRef(0);
  const [recoveryId, setRecoveryId] = useState<string | null>(null);
  const [recoveryFields, setRecoveryFields] = useState<string[]>([]);
  const [recoveryDiffs, setRecoveryDiffs] = useState<Record<string, boolean> | null>(null);
  const [report, setReport] = useState<WorkspaceAuditReport | null>(null);
  const [snapshots, setSnapshots] = useState<WorkspaceRecoveryPoint[]>([]);
  const pointsOwnerRef = useRef(owner);
  const pointsRequest = useRef(0);
  pointsOwnerRef.current = owner;
  const [pointsMode, setPointsMode] = useState<'cloud' | 'local'>('local');
  const [pointsError, setPointsError] = useState<string | null>(null);
  const [cloudStorage, setCloudStorage] = useState<{ owner: string; configured: boolean | null } | null>(null);
  const [cloudHistoryDates, setCloudHistoryDates] = useState<string[] | null>(null);
  const [cloudHistoryError, setCloudHistoryError] = useState<string | null>(null);
  const [alternates, setAlternates] = useState<WorkspaceAlternateRecord[]>([]);
  const [visibleAlternateCount, setVisibleAlternateCount] = useState(30);
  const [arch, setArch] = useState(readWorkspaceSyncSettings);
  const [activationConflict, setActivationConflict] = useState(readPendingWorkspaceActivationConflict);
  const [enterNewRoom, setEnterNewRoom] = useState(isWorkspaceAutoDiscoveryPaused);
  const [roomCode, setRoomCode] = useState('');
  const [migrationAction, setMigrationAction] = useState<'inspect' | 'migrate' | null>(null);
  const [migrationStatus, setMigrationStatus] = useState('');
  const [legacyCheck, setLegacyCheck] = useState<{
    room: string; summary: Awaited<ReturnType<typeof inspectLegacyWorkspace>>['summary'];
  } | null>(null);
  const [runtime, setRuntime] = useState(readWorkspaceSyncRuntimeState);
  const [syncDiagnostics, setSyncDiagnostics] = useState<WorkspaceSyncDiagnostics>(readWorkspaceSyncDiagnostics);

  const refreshAudit = useCallback(async () => {
    const request = ++auditRequest.current;
    setCheckingAudit(true);
    setAuditError(null);
    try {
      const next = await createCurrentWorkspaceAuditReport();
      if (request === auditRequest.current) setReport(next);
    } catch (error) {
      if (request === auditRequest.current) {
        setAuditError(error instanceof Error ? error.message : '数据校验失败，请重试。');
      }
    } finally {
      if (request === auditRequest.current) setCheckingAudit(false);
    }
  }, []);

  const focusIssues = useCallback(() => {
    issuesRef.current?.focus({ preventScroll: true });
    issuesRef.current?.scrollIntoView({ block: 'start' });
  }, []);

  function openIssues() {
    if (showIssues) focusIssues();
    else setShowIssues(true);
    void refreshAudit();
  }

  useEffect(() => {
    if (showIssues) focusIssues();
  }, [showIssues, focusIssues]);

  useEffect(() => {
    if (!owner) return;
    let current = true;
    let refreshId = 0;
    const refresh = () => {
      const id = ++refreshId;
      void Promise.all([loadDailyReviews(), loadReviewSyncStates()]).then(([reviews, states]) => {
        if (current && id === refreshId) setReviewStatus(summarizeReviewSync(
          reviews.map((review) => states[review.id]?.ownerId === owner ? states[review.id].status : 'local_only'),
        ));
      }).catch(() => { if (current && id === refreshId) setReviewStatus('error'); });
    };
    refresh();
    window.addEventListener(REVIEW_SYNC_CHANGED, refresh);
    window.addEventListener('focus', refresh);
    return () => {
      current = false;
      window.removeEventListener(REVIEW_SYNC_CHANGED, refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [owner]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), summary, a[href], [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.getClientRects().length > 0);
    (focusable()[0] ?? dialog).focus();
    // Esc 挂在 document 上：嵌套确认框关闭后焦点可能落回 body，只挂在对话框上会失效。
    // 若当前有确认框（恢复预览、删除确认等）在前，让确认框自己处理 Esc。
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('.app-confirm-overlay')) return;
        event.preventDefault();
        onCloseRef.current();
      } else if (event.key === 'Tab') {
        if (!dialog.contains(document.activeElement)) return;
        const items = focusable();
        if (items.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const scheduleAudit = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (disposed || document.hidden) return;
        void refreshAudit();
      }, 800);
    };
    scheduleAudit();
    listWorkspaceAlternates().then((items) => { if (!disposed) setAlternates(items); }).catch(() => undefined);
    const refresh = () => {
      readPendingWorkspaceSync().then((p) => {
        if (!disposed) setPendingFields(Object.keys(p?.fields ?? {}) as WorkspaceStorageField[]);
      }).catch(() => { if (!disposed) setPendingFields(null); });
      listWorkspaceConflicts().then((items) => { if (!disposed) setConflicts(items); }).catch(() => undefined);
      setArch(readWorkspaceSyncSettings());
    };
    refresh();
    const t = window.setInterval(() => { if (!document.hidden) refresh(); }, 30000);
    const refreshQueue = () => { refresh(); scheduleAudit(); };
    window.addEventListener(WORKSPACE_QUEUE_EVENT, refreshQueue);
    const onRt = () => { setRuntime(readWorkspaceSyncRuntimeState()); };
    const onDiagnostics = () => { setSyncDiagnostics(readWorkspaceSyncDiagnostics()); };
    const refreshActivation = () => setActivationConflict(readPendingWorkspaceActivationConflict());
    window.addEventListener(WORKSPACE_SYNC_RUNTIME_EVENT, onRt);
    window.addEventListener(WORKSPACE_SYNC_DIAGNOSTICS_EVENT, onDiagnostics);
    setSyncDiagnostics(readWorkspaceSyncDiagnostics());
    window.addEventListener(WORKSPACE_ACTIVATION_CONFLICT_EVENT, refreshActivation);
    window.addEventListener('storage', refreshActivation);
    return () => {
      disposed = true;
      auditRequest.current += 1;
      window.clearTimeout(timer);
      window.clearInterval(t);
      window.removeEventListener(WORKSPACE_QUEUE_EVENT, refreshQueue);
      window.removeEventListener(WORKSPACE_SYNC_DIAGNOSTICS_EVENT, onDiagnostics);
      window.removeEventListener(WORKSPACE_SYNC_RUNTIME_EVENT, onRt);
      window.removeEventListener(WORKSPACE_ACTIVATION_CONFLICT_EVENT, refreshActivation);
      window.removeEventListener('storage', refreshActivation);
    };
  }, [refreshAudit]);

  const totalRecords = report ? Object.values(report.collections).reduce((s, c) => s + c.count, 0) : null;
  const activeConflicts = conflicts.filter(isActiveWorkspaceConflict);
  const pendingCount = pendingFields?.length ?? 0;
  const historicalConflicts = conflicts.filter((c) => !isActiveWorkspaceConflict(c));
  const staleRetentionCutoff = Date.now() - RESOLVED_CONFLICT_RETENTION_DAYS * 86400000;
  const staleHistoricalCount = historicalConflicts
    .filter((c) => new Date(c.resolvedAt ?? c.detectedAt).getTime() < staleRetentionCutoff).length;
  const latestHistorical = historicalConflicts[0];
  const auditFindings = report?.findings.filter((finding) => finding.code !== 'active-conflict'
    && finding.code !== 'pending-sync' && finding.severity !== 'info') ?? [];
  const blockers = auditFindings.filter((finding) => finding.severity === 'blocker').length;
  const warnings = auditFindings.length - blockers;
  const needAttention = activeConflicts.length + pendingCount + blockers + Number(Boolean(activationConflict));
  const enabledCount = [timeline, ebb, daily, graph, lifeMap].filter((m) => m.enabled).length;
  const connectedCount = [timeline, ebb, daily, graph, lifeMap].filter((m) => m.enabled && m.status === 'connected').length;
  const isConnected = enabledCount > 0 && connectedCount === 5 && arch.architecture === 'unified';

  const hero = !isConnected
    ? { icon: '☁️', title: '统一工作区尚未连接', desc: `本机工作区有 ${totalRecords ?? '—'} 条记录。白板和复盘的状态见下方。`, primary: '开启云同步', tone: 'var(--ui-warning)', bg: 'var(--ui-warning-soft)' }
    : needAttention > 0
      ? { icon: '⚠️', title: `${needAttention} 项待处理`, desc: `${activeConflicts.length > 0 ? `设备间冲突 ${activeConflicts.length} 处，需确认保留版本。` : ''}${pendingCount > 0 ? `待云端确认 ${pendingCount} 个字段。` : ''}${blockers > 0 ? `数据校验 ${blockers} 个阻断。` : ''}`, primary: '查看处理', tone: 'var(--ui-danger)', bg: 'var(--ui-danger-soft)' }
      : runtime.phase === 'connected' && pendingFields
        ? { icon: '✅', title: '工作区已获云端确认', desc: '白板和复盘的状态见下方。', primary: '导出备份', tone: 'var(--ui-success)', bg: 'var(--ui-success-soft)' }
        : { icon: '☁️', title: '工作区已连接', desc: '正在等待云端确认。', primary: '导出备份', tone: 'var(--ui-warning)', bg: 'var(--ui-warning-soft)' };

  const workspaceModuleStatus = (module: { enabled: boolean; status: string },
    fields: WorkspaceStorageField[]): ModuleSyncStatus => {
    if (!module.enabled) return 'local';
    if (activationConflict || activeConflicts.some((conflict) => fields.some((field) => field in conflict.pending.fields))) return 'conflict';
    if (module.status === 'error' || runtime.phase === 'error') return 'error';
    if (module.status !== 'connected' || !pendingFields || pendingFields.some((field) => fields.includes(field))) return 'pending';
    return runtime.phase === 'connected' ? 'confirmed' : 'unknown';
  };
  const modules: { label: string; hint: string; status: ModuleSyncStatus }[] = [
    { label: '时间轴', hint: '项目 · 任务 · 便签', status: workspaceModuleStatus(timeline, workspaceSyncModuleFields.timeline) },
    { label: 'EBB 复习', hint: '轮次 · 收集箱', status: workspaceModuleStatus(ebb, workspaceSyncModuleFields.ebb) },
    { label: '每日安排', hint: '日程', status: workspaceModuleStatus(daily, workspaceSyncModuleFields.daily) },
    { label: '知识库', hint: '节点', status: workspaceModuleStatus(graph, workspaceSyncModuleFields.graph) },
    { label: '白板', hint: '图形 · 图片', status: whiteboardStatus },
    { label: '每日复盘', hint: '本机复盘记录的同步状态', status: owner ? reviewStatus : 'local' },
  ];

  const identity = auth.userId || auth.login;
  const authenticatedSync = liveblocksAuthMode === 'authenticated' && Boolean(identity);
  const storageConfigured = cloudStorage && cloudStorage.owner === owner ? cloudStorage.configured : undefined;
  const cloudRecoveryEnabled = authenticatedSync && storageConfigured !== undefined && storageConfigured !== false;

  useEffect(() => {
    if (!owner || !authenticatedSync) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/storage/status', { cache: 'no-store', signal: controller.signal });
        const status = response.ok ? await response.json() as { r2Configured?: unknown } : {};
        if (!controller.signal.aborted) {
          setCloudStorage({ owner, configured: typeof status.r2Configured === 'boolean' ? status.r2Configured : null });
        }
      } catch {
        if (!controller.signal.aborted) setCloudStorage({ owner, configured: null });
      }
    })();
    return () => controller.abort();
  }, [authenticatedSync, owner]);

  const refreshRecoveryPoints = useCallback(async (remote: boolean) => {
    const requestedOwner = pointsOwnerRef.current;
    const request = ++pointsRequest.current;
    try {
      const result = await listWorkspaceRecoveryPoints({ remote });
      if (pointsOwnerRef.current !== requestedOwner || pointsRequest.current !== request) return;
      setSnapshots(result.points);
      setPointsMode(result.mode);
      setPointsError(result.error ?? null);
    } catch (error) {
      if (pointsOwnerRef.current !== requestedOwner || pointsRequest.current !== request) return;
      setPointsError(error instanceof Error ? error.message : '读取恢复点失败。');
    }
  }, []);

  useEffect(() => {
    setSnapshots([]);
    setPointsError(null);
    void refreshRecoveryPoints(cloudRecoveryEnabled);
    const onPointsChanged = () => { void refreshRecoveryPoints(cloudRecoveryEnabled); };
    window.addEventListener(WORKSPACE_POINTS_EVENT, onPointsChanged);
    return () => window.removeEventListener(WORKSPACE_POINTS_EVENT, onPointsChanged);
  }, [owner, cloudRecoveryEnabled, refreshRecoveryPoints]);

  useEffect(() => {
    if (!cloudRecoveryEnabled) return;
    let cancelled = false;
    void pullCloudAutoSnapshotInterval()
      .then((minutes) => { if (!cancelled && minutes !== null) void refreshRecoveryPoints(true); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [cloudRecoveryEnabled, refreshRecoveryPoints]);

  useEffect(() => {
    if (!cloudRecoveryEnabled) {
      setCloudHistoryDates(null);
      setCloudHistoryError(null);
      return;
    }
    let cancelled = false;
    setCloudHistoryError(null);
    listWorkspaceDailyHistoryDates()
      .then((dates) => { if (!cancelled) setCloudHistoryDates(dates); })
      .catch((error: unknown) => {
        if (!cancelled) setCloudHistoryError(error instanceof Error ? error.message : '读取云端恢复点失败。');
      });
    return () => { cancelled = true; };
  }, [cloudRecoveryEnabled, owner]);
  const getConnectionGuard = (ignoreReconnect = false) => {
    if (!isCurrentTabSyncLeader()) {
      setMessage('另一个标签页正在负责同步，请在主标签页操作。');
      return null;
    }
    if (busy || migrationAction || isWorkspaceConnectionInProgress({ ignoreReconnect })) {
      setMessage('同步操作正在进行，请稍候。');
      return null;
    }
    const epoch = readWorkspaceTabLeadershipEpoch();
    return () => isCurrentTabSyncLeader() && readWorkspaceTabLeadershipEpoch() === epoch;
  };

  const handleConnect = async (code?: string) => {
    const stillLeader = getConnectionGuard();
    if (!stillLeader) return;
    setBusy(true); setMessage('正在连接云端…');
    try {
      const result = code && identity
        ? await activateWorkspaceWithLegacyDiscovery(code, identity, auth.login, stillLeader)
        : await reconnectConfiguredWorkspace(identity, auth.login, stillLeader);
      if (result) {
        setArch(readWorkspaceSyncSettings());
        if (code) setEnterNewRoom(false);
        setMessage(result.warning ?? '已连接并确认云端内容。');
      } else {
        setMessage('请检查登录状态和工作区房间号后重试。');
      }
    } catch (e) { setMessage(e instanceof Error ? e.message : '连接失败，请重试。'); }
    finally { setBusy(false); }
  };

  const handleActivationConflict = async (resolution: 'cloud' | 'local') => {
    if (!activationConflict || !identity) return;
    const stillLeader = getConnectionGuard();
    if (!stillLeader) return;
    const confirmed = await requestConfirmation({
      title: '确认首次连接数据来源',
      message: resolution === 'cloud'
        ? '将加载云端工作区数据。当前设备的数据会先保存为本地快照。'
        : '将使用本机数据更新云端工作区。更新前会先保存本机与云端的数据快照。',
      confirmLabel: '确认执行',
      tone: 'warning',
    });
    if (!confirmed) return;
    const latest = readPendingWorkspaceActivationConflict();
    if (!stillLeader() || isWorkspaceConnectionInProgress()
      || latest?.detectedAt !== activationConflict.detectedAt || latest.roomCode !== activationConflict.roomCode) {
      setMessage('同步状态已经更新，请查看当前冲突后再试。');
      return;
    }
    setBusy(true);
    setMessage('正在保存恢复点并应用选择…');
    try {
      const result = await resolveUnifiedWorkspaceConflict(
        latest.roomCode, identity, resolution, auth.login, latest.remoteSource, undefined, stillLeader,
      );
      setArch(readWorkspaceSyncSettings());
      setEnterNewRoom(false);
      setMessage(result.warning ?? '冲突已处理，工作区已重新连接。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '冲突处理失败，请重试。');
    } finally {
      setBusy(false);
    }
  };

  const handleChangeWorkspace = async () => {
    const stillLeader = getConnectionGuard(true);
    if (!stillLeader || !await requestConfirmation({
      title: '更换工作区',
      message: '将停用原房间在这台设备上的自动连接。输入新房间号后，可重新建立账号绑定。本机数据会保留。',
      confirmLabel: '确认执行',
      tone: 'warning',
    })) return;
    if (!stillLeader() || isWorkspaceConnectionInProgress({ ignoreReconnect: true })) {
      setMessage('同步状态已变化，请在负责同步的标签页重试。');
      return;
    }
    disconnectWorkspace(true);
    setArch(readWorkspaceSyncSettings());
    setRoomCode('');
    setLegacyCheck(null);
    setMigrationStatus('');
    setEnterNewRoom(true);
    setMessage('请输入新工作区的房间号。');
  };

  const handleInspectLegacy = async () => {
    if (!arch.roomCode || migrationAction) return;
    const room = arch.roomCode;
    setLegacyCheck(null);
    setMigrationStatus('正在连接并读取旧模块房间…');
    setMigrationAction('inspect');
    try {
      const result = await inspectLegacyWorkspace(room);
      setLegacyCheck({ room, summary: result.summary });
      setMigrationStatus('检查完成，请核对数据数量后确认迁移。');
    } catch (error) {
      setMigrationStatus(error instanceof Error ? error.message : '读取旧数据失败。');
    } finally {
      setMigrationAction(null);
    }
  };

  const handleMigrate = async () => {
    if (!legacyCheck || legacyCheck.room !== arch.roomCode || !identity) return;
    const stillLeader = getConnectionGuard();
    if (!stillLeader || !await requestConfirmation('将旧房间数据复制到统一工作区。迁移前会保存恢复点，迁移后会校验数据。是否继续？')) return;
    if (!stillLeader() || readWorkspaceSyncSettings().roomCode !== legacyCheck.room || isWorkspaceConnectionInProgress()) {
      setMigrationStatus('工作区已经变化，请重新检查旧数据。');
      return;
    }
    setMigrationAction('migrate');
    setMigrationStatus('正在保存快照、复制并校验数据…');
    try {
      const migrated = await migrateLegacyWorkspace(legacyCheck.room, identity, stillLeader);
      setArch(readWorkspaceSyncSettings());
      downloadMigrationReport(migrated);
      setMigrationStatus('迁移完成，报告已下载。');
      setMessage('统一工作区迁移完成。');
    } catch (error) {
      setMigrationStatus(error instanceof Error ? error.message : '迁移失败，请重试。');
    } finally {
      setMigrationAction(null);
    }
  };

  const handleExport = useCallback(async () => {
    try {
      await downloadWorkspaceBackup();
      try { localStorage.setItem(LAST_MANUAL_EXPORT_KEY, new Date().toISOString()); } catch { /* ignore */ }
      setMessage('备份已导出，请收好这个文件，换电脑靠它找回。');
    } catch (e) { setMessage(e instanceof Error ? e.message : '导出失败。'); }
  }, []);

  const handleRetryPending = async () => {
    if (!navigator.onLine || !isCurrentTabSyncLeader()) {
      setRetryMessage(navigator.onLine ? '请在负责同步的标签页重试。' : '本机修改已保存，请联网后重试。');
      return;
    }
    setRetryingPending(true);
    setRetryMessage(null);
    try {
      await retryWorkspaceSyncNow();
      const remaining = await readPendingWorkspaceSync();
      setPendingFields(Object.keys(remaining?.fields ?? {}) as WorkspaceStorageField[]);
      setConflicts(await listWorkspaceConflicts());
      setRetryMessage(remaining ? '本机仍有数据等待云端确认。' : '待同步队列已处理。');
      void refreshAudit();
    } catch (error) {
      setRetryMessage(error instanceof Error ? error.message : '补传失败，本机修改仍保留。');
    } finally {
      setRetryingPending(false);
    }
  };

  const handleExportAudit = async () => {
    try {
      await downloadCurrentWorkspaceAuditReport();
      setMessage('数据盘点报告已导出。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '导出盘点报告失败。');
    }
  };

  const openRecoveryPicker = (conflict: WorkspaceConflictRecord) => {
    const { fieldDiffs, hasDifference } = compareConflictCopyWithCurrent(conflict.pending.fields);
    if (!hasDifference) {
      setMessage('该副本的数据与当前工作区完全一致，无需恢复。');
      return;
    }
    setRecoveryDiffs(fieldDiffs);
    setRecoveryId(conflict.id);
    setRecoveryFields(Object.keys(conflict.pending.fields).filter((field) => fieldDiffs[field] === false));
    setMessage('已默认勾选与当前数据不同的字段；恢复按实体合并，不会删除副本中没有的内容。');
  };

  const handleRecovery = async (id: string) => {
    try {
      await restoreWorkspaceConflictFields(id, recoveryFields as Parameters<typeof restoreWorkspaceConflictFields>[1]);
      setRecoveryId(null);
      setRecoveryFields([]);
      setRecoveryDiffs(null);
      setConflicts(await listWorkspaceConflicts());
      setMessage('已恢复所选数据，恢复前内容已保存为本地快照。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '恢复失败。');
    }
  };

  const handleDeleteHistoricalConflict = async (conflict: WorkspaceConflictRecord) => {
    if (!await requestConfirmation({
      title: '删除历史副本',
      message: `将删除 ${formatConflictTime(conflict.resolvedAt ?? conflict.detectedAt)} 留下的恢复副本（${conflictModuleLabels(conflict)}），删除后无法恢复。建议先导出全部副本。`,
      confirmLabel: '确认删除',
      tone: 'warning',
    })) return;
    try {
      await discardResolvedWorkspaceConflict(conflict.id);
      setConflicts(await listWorkspaceConflicts());
      if (recoveryId === conflict.id) { setRecoveryId(null); setRecoveryFields([]); setRecoveryDiffs(null); }
      setMessage('已删除该历史副本。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '删除失败。');
    }
  };

  const handleClearHistoricalConflicts = async () => {
    if (historicalConflicts.length === 0) return;
    if (!await requestConfirmation({
      title: '清理历史副本',
      message: `将删除全部 ${historicalConflicts.length} 条历史恢复副本，不影响当前数据和待处理冲突。建议先导出全部副本留存。`,
      confirmLabel: '确认清理',
      tone: 'warning',
    })) return;
    try {
      const removed = await discardAllResolvedWorkspaceConflicts();
      setConflicts(await listWorkspaceConflicts());
      setRecoveryId(null);
      setRecoveryFields([]);
      setRecoveryDiffs(null);
      setMessage(`已清理 ${removed} 条历史副本。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '清理失败。');
    }
  };

  const handleExportConflictCopies = async () => {
    try {
      const snapshot = await readWorkspaceQueueSafetySnapshot();
      const copies = snapshot.conflicts.filter((c) => !isActiveWorkspaceConflict(c));
      if (copies.length === 0) { setMessage('当前没有可导出的历史副本。'); return; }
      const blob = new Blob([JSON.stringify({
        kind: 'smart-line-conflict-copies',
        exportedAt: new Date().toISOString(),
        copies,
      }, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `smart-line-conflict-copies-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setMessage(`已导出 ${copies.length} 条历史副本，可放心清理。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '导出失败。');
    }
  };

  const previewAndRestore = async (load: () => Promise<WorkspaceBackup>) => {
    if (restoring) return;
    setRestoring(true);
    setMessage('');
    try {
      const expectedOwner = pointsOwnerRef.current;
      const backup = await load();
      const cloudRevision = await readWorkspaceServerRestoreRevision();
      const current = await createWorkspaceBackupWithMindMap();
      if (!await requestConfirmation({
        title: '恢复预览', message: '确认恢复后，当前内容会先存为本地快照。',
        impact: previewWorkspaceRestore(current, backup), confirmLabel: '确认恢复', tone: 'warning',
      })) return;
      if (pointsOwnerRef.current !== expectedOwner || await readWorkspaceServerRestoreRevision() !== cloudRevision) {
        throw new Error('账号或云端数据在预览期间已变化，请重新预览恢复内容。');
      }
      await restoreWorkspaceBackup(backup);
      await refreshRecoveryPoints(cloudRecoveryEnabled);
      setMessage('已恢复。恢复前的内容已自动存为本地快照。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '恢复失败。');
    } finally {
      setRestoring(false);
    }
  };

  const handleCreateSnapshot = async () => {
    try {
      await createLocalSnapshot('手动恢复点');
      await refreshRecoveryPoints(cloudRecoveryEnabled);
      setMessage(cloudRecoveryEnabled ? '恢复点已保存在本机，等待云端确认。' : '恢复点已保存在本机。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存恢复点失败。');
    }
  };

  const handleSaveSnapshotInterval = async (minutes: number): Promise<string | null> => {
    const error = saveAutoSnapshotIntervalMinutes(minutes);
    if (error) return error;
    if (cloudRecoveryEnabled) {
      try {
        await pushCloudAutoSnapshotInterval(minutes);
      } catch (pushError) {
        setMessage(`自动保存间隔已保存在本机，云端同步失败：${pushError instanceof Error ? pushError.message : '请稍后重试'}。联网后会自动重试。`);
      }
    }
    return null;
  };

  const handleDeletePoint = async (point: WorkspaceRecoveryPoint) => {
    const confirmed = await requestConfirmation({
      title: '删除恢复点',
      message: pointsMode === 'cloud'
        ? '删除后所有登录同一账号的设备都会同步移除此恢复点，且无法找回。'
        : '删除后此恢复点将无法找回。',
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!confirmed) return;
    try {
      await deleteWorkspaceRecoveryPoint(point.id);
      await refreshRecoveryPoints(cloudRecoveryEnabled);
      setMessage('已删除该恢复点。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '删除恢复点失败。');
    }
  };

  const handleRestoreAlternate = async (alternate: WorkspaceAlternateRecord) => {
    try {
      await restoreWorkspaceAlternate(alternate.recoveryId);
      setAlternates(await listWorkspaceAlternates());
      setMessage('已找回这条本地修改，并已加入同步队列；恢复前的内容已保存为本地快照。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '找回失败。');
    }
  };

  const handleDiscardAlternate = async (alternate: WorkspaceAlternateRecord) => {
    try {
      await discardWorkspaceAlternate(alternate.recoveryId);
      setAlternates(await listWorkspaceAlternates());
      setMessage('已忽略这条备选版本。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '操作失败。');
    }
  };

  const handleRestoreCloudPoint = async (date: string) => {
    await previewAndRestore(async () => (await loadWorkspaceDailyHistory(date)).backup);
  };

  const handleExportSnapshot = async (snapshot: WorkspaceRecoveryPoint) => {
    try {
      const backup = await loadWorkspaceRecoveryPointBackup(snapshot.id);
      downloadWorkspaceBackupValue(backup);
      setMessage('已导出该恢复点的备份文件。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '导出恢复点失败。');
    }
  };

  const handleFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void previewAndRestore(async () => {
      const { backup, errors } = validateWorkspaceBackup(JSON.parse(await file.text()));
      if (!backup || errors.length) throw new Error(errors.join('\n') || '备份文件无效。');
      return backup;
    });
  };

  return (
    <div className="tl-dialog-overlay" onClick={onClose}>
      <div ref={dialogRef} className="tl-dialog tl-dialog--wide" role="dialog" aria-modal="true" aria-label="云同步与完整备份" tabIndex={-1} onClick={(e) => e.stopPropagation()} style={{ maxWidth: 640 }}>
        <h3 className="tl-dialog-title"><Cloud size={18} />云同步与完整备份</h3>

        <section style={{ background: hero.bg, borderRadius: 10, padding: '16px 18px', margin: '0 20px 14px' }}>
          <div style={{ fontSize: 20 }}>{hero.icon} <strong style={{ color: hero.tone }}>{hero.title}</strong></div>
          <p style={{ margin: '8px 0 12px', fontSize: 13, color: 'var(--ui-text)', lineHeight: 1.6 }}>{hero.desc}</p>
          <div className="tl-sync-btn-row">
            <button type="button" className="tl-dialog-btn tl-dialog-btn--primary" disabled={busy || Boolean(migrationAction) || Boolean(activationConflict) || enterNewRoom} aria-controls={isConnected && needAttention > 0 ? 'workspace-sync-issues' : undefined} aria-expanded={isConnected && needAttention > 0 ? showIssues : undefined} onClick={() => { if (!isConnected) void handleConnect(); else if (needAttention > 0) openIssues(); else void handleExport(); }}>{busy ? '处理中…' : hero.primary}</button>
            {!isConnected && <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" onClick={() => void handleExport()}>导出备份</button>}
            {(needAttention > 0 || warnings > 0 || auditError) && <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" aria-controls="workspace-sync-issues" aria-expanded={showIssues} onClick={openIssues}>详情</button>}
            {authenticatedSync && arch.roomCode && <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" disabled={busy || Boolean(migrationAction)} onClick={() => void handleChangeWorkspace()}>更换工作区</button>}
          </div>
          {isConnected && <small style={{ display: 'block', marginTop: 8, color: 'var(--ui-text-muted)' }}>上次导出：{describeExport()} · 快照 {snapshots.length}{syncDiagnostics.storageBytes !== undefined ? ` · 云端占用 ${(syncDiagnostics.storageBytes / 1024 / 1024).toFixed(2)} MB / 2 MB` : ''}{syncDiagnostics.entityTombstoneCount !== undefined ? ` · 墓碑 ${syncDiagnostics.entityTombstoneCount} 个` : ''}{syncDiagnostics.lastEntityTombstoneGcAt ? ` · 最近清理 ${new Date(syncDiagnostics.lastEntityTombstoneGcAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}</small>}
          {isConnected && syncDiagnostics.retry && (
            <small style={{ display: 'block', marginTop: 4, color: 'var(--ui-warning)' }}>
              云端确认暂时失败，第 {syncDiagnostics.retry.attempt} 次自动重试已安排（{new Date(syncDiagnostics.retry.nextAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}），本机修改已保存。
            </small>
          )}
        </section>

        {showIssues && <section id="workspace-sync-issues" ref={issuesRef} tabIndex={-1} aria-label="同步与数据校验详情" className="tl-sync-conflict-card">
          <strong className="tl-sync-conflict-card-title">同步与数据校验详情</strong>
          {pendingCount > 0 && <div>
            <p className="tl-sync-conflict-card-desc">等待云端确认的内容：{pendingFields?.map((field) => FIELD_LABELS[field] ?? field).join('、')}。</p>
            <button type="button" className="tl-chip-btn" disabled={retryingPending} onClick={() => void handleRetryPending()}>
              {retryingPending ? '正在补传…' : '重试补传'}
            </button>
          </div>}
          {retryMessage && <p role="status" className="tl-sync-conflict-card-desc">{retryMessage}</p>}
          {activeConflicts.length > 0 && <p className="tl-sync-conflict-card-desc">下方有 {activeConflicts.length} 条需要选择保留版本的同步冲突。</p>}
          {activeConflicts.length === 0 && pendingCount === 0 && <p className="tl-sync-conflict-card-desc">当前没有待确认的同步修改或设备间冲突。</p>}
          {(blockers > 0 || warnings > 0) && <p className="tl-sync-conflict-card-desc">
            数据校验发现 {blockers} 项需核对、{warnings} 项提示。请先核对下面的记录。
          </p>}
          {report && auditFindings.length > 0 && <WorkspaceAuditFindings report={report} findings={auditFindings} />}
          {!checkingAudit && report && auditFindings.length === 0 && !auditError && <p className="tl-sync-conflict-card-desc">本次数据校验没有发现问题。</p>}
          {auditError && <p role="alert" className="tl-sync-conflict-card-desc">数据校验未完成：{auditError}</p>}
          <div className="tl-sync-btn-row">
            <button type="button" className="tl-chip-btn" disabled={checkingAudit} onClick={() => void refreshAudit()}>{checkingAudit ? '正在校验…' : '重新校验'}</button>
            <button type="button" className="tl-chip-btn" onClick={() => void handleExportAudit()}>导出盘点报告</button>
            <button type="button" className="tl-chip-btn" onClick={() => void handleExport()}>导出备份</button>
          </div>
        </section>}

        {authenticatedSync && enterNewRoom && <section aria-label="连接新工作区" style={{ margin: '0 20px 14px' }}>
          <label>房间号 <input value={roomCode} disabled={busy} onChange={(event) => setRoomCode(event.target.value)} /></label>
          <button type="button" className="tl-sync-backup-btn" disabled={busy || !roomCode.trim() || Boolean(activationConflict)} onClick={() => void handleConnect(roomCode.trim())}>一键连接五个模块</button>
        </section>}
        {activationConflict && authenticatedSync && <section className="tl-sync-conflict-fields" aria-label="首次连接数据冲突处理" style={{ margin: '0 20px 14px' }}>
          <strong>首次连接数据冲突</strong>
          <p>{activationConflict.remoteSource === 'legacy' ? '当前设备与旧云端房间都有不同数据' : '当前设备与统一云端工作区都有不同数据'}。请选择保留的数据来源。</p>
          <button type="button" className="tl-sync-backup-btn" disabled={busy || Boolean(migrationAction)} onClick={() => void handleActivationConflict('cloud')}>以云端为准</button>
          <button type="button" className="tl-sync-backup-btn" disabled={busy || Boolean(migrationAction)} onClick={() => void handleActivationConflict('local')}>以本机为准</button>
        </section>}

        {activeConflicts.length > 0 && <p style={{ margin: '0 20px 12px' }}>冲突待处理 {activeConflicts.length}</p>}
        {showIssues && activeConflicts.map((conflict) => {
          const details = conflictDetailLabels(conflict);
          return <section key={conflict.id} role="region" aria-label="当前同步冲突" className="tl-sync-conflict-card">
          <strong className="tl-sync-conflict-card-title">当前同步冲突</strong>
          <p className="tl-sync-conflict-card-desc">检测于 {new Date(conflict.detectedAt).toLocaleString('zh-CN')}（{conflictModuleLabels(conflict)}），请确认要保留的数据。</p>
          {details.length > 0 && <ul className="tl-sync-conflict-details" aria-label="冲突明细">
            {details.slice(0, 6).map((detail, index) => <li key={index}>{detail}</li>)}
            {details.length > 6 && <li>…还有 {details.length - 6} 项</li>}
          </ul>}
          {(conflict.truncatedFields?.length ?? 0) > 0 && <p className="tl-sync-conflict-card-desc">副本超出体积上限，未随副本保留：{conflict.truncatedFields!.map((field) => FIELD_LABELS[field] ?? field).join('、')}</p>}
          <div className="tl-sync-btn-row">
            <button type="button" className="tl-dialog-btn tl-dialog-btn--secondary" onClick={() => openRecoveryPicker(conflict)}>从旧副本找回数据</button>
            <button type="button" className="tl-dialog-btn tl-dialog-btn--primary" onClick={() => void discardWorkspaceConflict(conflict.id).then(() => listWorkspaceConflicts().then(setConflicts)).catch((error: Error) => setMessage(error.message))}>保留当前数据</button>
          </div>
        </section>;
        })}
        <WorkspaceTimePoints
          snapshots={snapshots}
          mode={pointsMode}
          notice={storageConfigured === false
            ? '此站点尚未配置 R2 云端备份。你仍可保存和导出本机恢复点，工作区同步可照常使用。'
            : pointsError
            ? pointsError
            : pointsMode === 'cloud'
              ? '手动、自动和恢复前保存的恢复点会同步到同账号的所有设备。'
              : authenticatedSync
                ? '云端恢复点当前不可用，仅显示本机恢复点。'
                : '当前恢复点仅保存在本机；登录并开启云同步后，恢复点会同步到同账号的所有设备。'}
          restoring={restoring}
          onCreate={handleCreateSnapshot}
          onRestore={(snapshot) => previewAndRestore(() => loadWorkspaceRecoveryPointBackup(snapshot.id))}
          onExport={handleExportSnapshot}
          onDelete={handleDeletePoint}
          cloudDates={cloudHistoryDates}
          cloudError={cloudHistoryError}
          onCloudRestore={cloudRecoveryEnabled ? handleRestoreCloudPoint : undefined}
          onSaveInterval={handleSaveSnapshotInterval}
        />
        {recoveryId && <section role="region" aria-label="选择恢复数据" className="tl-recovery-picker">
          <strong>选择要恢复的数据</strong>
          <p className="tl-recovery-picker-desc">恢复时按实体合并：只把冲突的实体或属性换回副本版本，副本中丢失的内容会被找回，当前其他内容不会被删除。恢复前会自动保存本地快照。</p>
          {(() => {
            const conflict = conflicts.find((item) => item.id === recoveryId);
            const details = conflict ? conflictDetailLabels(conflict) : [];
            return details.length > 0 && <ul className="tl-sync-conflict-details" aria-label="将恢复的冲突项">
              {details.slice(0, 6).map((detail, index) => <li key={index}>{detail}</li>)}
              {details.length > 6 && <li>…还有 {details.length - 6} 项</li>}
            </ul>;
          })()}
          <div className="tl-recovery-picker-fields">
            {Object.keys(conflicts.find((item) => item.id === recoveryId)?.pending.fields ?? {}).map((field) => <label key={field}>
              <input type="checkbox" checked={recoveryFields.includes(field)} onChange={(event) => setRecoveryFields((fields) => event.target.checked ? [...fields, field] : fields.filter((item) => item !== field))} />
              <span>{FIELD_LABELS[field as WorkspaceStorageField] ?? field}{recoveryDiffs?.[field] === true ? ' · 与当前数据一致' : ' · 与当前数据不同'}</span>
            </label>)}
          </div>
          <div className="tl-sync-btn-row">
            <button type="button" className="tl-dialog-btn tl-dialog-btn--primary" disabled={recoveryFields.length === 0} onClick={() => void handleRecovery(recoveryId)}>恢复所选数据</button>
            <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" onClick={() => { setRecoveryId(null); setRecoveryDiffs(null); }}>取消</button>
          </div>
        </section>}
        {historicalConflicts.length > 0 && <details className="tl-conflict-archive" role="region" aria-label="历史副本归档">
          <summary>
            <span className="tl-conflict-archive-title">历史副本归档（{historicalConflicts.length}）</span>
            <span className="tl-conflict-archive-hint">最近 {formatConflictTime(latestHistorical?.resolvedAt ?? latestHistorical?.detectedAt)}</span>
          </summary>
          <p className="tl-conflict-archive-desc">这些是冲突处理时留下的局部数据，只包含当时受影响的模块，不能代替完整恢复点。要整体回到过去，请用上面的「时间点恢复」。</p>
          {staleHistoricalCount > 0 && <p className="tl-conflict-archive-warn">其中 {staleHistoricalCount} 条已超过 {RESOLVED_CONFLICT_RETENTION_DAYS} 天，建议先导出再清理。</p>}
          <ul className="tl-conflict-copies">
            {historicalConflicts.map((conflict) => <li key={conflict.id} className="tl-conflict-copy">
              <div className="tl-conflict-copy-body">
                <strong>{conflictModuleLabels(conflict)}</strong>
                <span className="tl-conflict-copy-meta">检测于 {formatConflictTime(conflict.detectedAt)} · 解决于 {formatConflictTime(conflict.resolvedAt ?? conflict.detectedAt)} · {conflictResolutionLabel(conflict)} · 约 {conflictCopySizeKb(conflict)} KB</span>
                <span className="tl-conflict-copy-meta">包含字段：{conflictFieldLabels(conflict)}</span>
              </div>
              <button type="button" className="tl-chip-btn tl-chip-btn--danger" onClick={() => void handleDeleteHistoricalConflict(conflict)}>删除此副本</button>
            </li>)}
          </ul>
          <div className="tl-conflict-archive-actions">
            <button type="button" className="tl-chip-btn" onClick={() => void handleExportConflictCopies()}>导出全部副本</button>
            <button type="button" className="tl-chip-btn" onClick={() => void handleClearHistoricalConflicts()}>清理全部历史副本</button>
          </div>
        </details>}
        {alternates.length > 0 && <details className="tl-conflict-archive" role="region" aria-label="被覆盖的本地修改">
          <summary>
            <span className="tl-conflict-archive-title">被覆盖的本地修改（{alternates.length}）</span>
            <span className="tl-conflict-archive-hint">自动合并时保留的你的版本</span>
          </summary>
          <p className="tl-conflict-archive-desc">自动合并冲突时，你的本地版本被云端版本覆盖前会留在这里。可以单独找回某一条，不影响其他数据；找回前会自动保存本地快照。</p>
          <ul className="tl-conflict-copies">
            {alternates.slice(0, visibleAlternateCount).map((alternate) => <li key={alternate.recoveryId} className="tl-conflict-copy">
              <div className="tl-conflict-copy-body">
                <strong>{FIELD_LABELS[alternate.field as WorkspaceStorageField] ?? alternate.field} · {describeWorkspaceConflictPath(alternate.path)}</strong>
                <span className="tl-conflict-copy-meta">
                  被覆盖于 {formatConflictTime(alternate.resolvedAt)} · {alternate.graphRecovery
                    ? `可找回 ${alternate.graphRecovery.nodes.length} 个关联节点`
                    : `你的版本：${describeAlternateValue(alternate.localValue)}`}
                </span>
              </div>
              <button type="button" className="tl-chip-btn" onClick={() => void handleRestoreAlternate(alternate)}>找回这条</button>
              <button type="button" className="tl-chip-btn tl-chip-btn--danger" onClick={() => void handleDiscardAlternate(alternate)}>忽略</button>
            </li>)}
          </ul>
          {alternates.length > visibleAlternateCount && (
            <button type="button" className="tl-chip-btn" onClick={() => setVisibleAlternateCount((count) => count + 30)}>
              显示更多修改
            </button>
          )}
        </details>}

        <section style={{ margin: '0 20px 14px', border: '1px solid var(--ui-border)', borderRadius: 10 }}>
          <div style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600 }}>数据分布</div>
          {modules.map((m) => {
            const s = moduleSyncStatus[m.status];
            return (
              <div key={m.label} style={{ display: 'flex', alignItems: 'center', padding: '9px 14px', borderTop: '1px solid var(--ui-border)', fontSize: 13 }}>
                <span><strong>{m.label}</strong> <small style={{ color: 'var(--ui-text-tertiary)' }}>{m.hint}</small></span>
                <span style={{ marginLeft: 'auto', fontSize: 12, color: s.c, background: s.bg, padding: '2px 10px', borderRadius: 10, fontWeight: 600 }}>{s.t}</span>
              </div>
            );
          })}
        </section>

        <section className="tl-sync-export-card">
          <div className="tl-sync-export-title">备份文件</div>
          <p className="tl-sync-export-desc">导出完整备份文件用于留存或换电脑；也可以从备份文件恢复。想回到过去某个时间点，请用上方的「时间点恢复」。</p>
          <div className="tl-sync-backup-actions">
            <button type="button" className="tl-sync-backup-btn tl-sync-backup-btn--export" onClick={() => void handleExport()}><Download size={14} />导出备份</button>
            <button type="button" className="tl-sync-backup-btn tl-sync-backup-btn--import" disabled={restoring} onClick={() => fileInputRef.current?.click()}><Upload size={14} />从文件恢复</button>
          </div>
          <details style={{ fontSize: 13 }}>
            <summary>备份包含哪些内容</summary>
            <p>{backupCoverageLabels.join('、')}。</p>
            <p>本机专属数据包括{backupLocalOnly}。</p>
          </details>
        </section>

        {message && <p className="tl-sync-backup-hint" role="status" style={{ margin: '0 20px 12px' }}>{message}</p>}

        {authenticatedSync && ((arch.architecture === 'legacy' && arch.roomCode) || migrationStatus) && <details style={{ margin: '0 20px 14px' }}>
          <summary>同步高级设置</summary>
          <section aria-label="旧同步架构迁移">
            <p>旧同步架构迁移</p>
            <button type="button" className="tl-sync-backup-btn" disabled={busy || Boolean(migrationAction) || arch.architecture !== 'legacy'} onClick={() => void handleInspectLegacy()}>{migrationAction === 'inspect' ? '检查中…' : '检查旧数据'}</button>
            <button type="button" className="tl-sync-backup-btn" disabled={busy || Boolean(migrationAction) || Boolean(activationConflict) || legacyCheck?.room !== arch.roomCode || arch.architecture !== 'legacy'} onClick={() => void handleMigrate()}>{migrationAction === 'migrate' ? '迁移中…' : '迁移到统一工作区'}</button>
            {legacyCheck && <p>任务 {legacyCheck.summary.tasks} · 复习 {legacyCheck.summary.reviewTasks} 轮 · 日程 {legacyCheck.summary.dailyDays} 天 · 知识节点 {legacyCheck.summary.graphNodes}</p>}
            {migrationStatus && <p role="status">{migrationStatus}</p>}
          </section>
        </details>}

        <details style={{ margin: '0 20px 14px', fontSize: 12, color: 'var(--ui-text-muted)' }}>
          <summary style={{ cursor: 'pointer' }}>开发者详情：房间号与诊断</summary>
          <div style={{ paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>架构：{arch.architecture} · 模块 {connectedCount}/{enabledCount} · 待确认 {pendingCount} · 阻断 {blockers} · 警告 {warnings}</span>
            <span>运行：{runtime.phase}{runtime.message ? ` · ${runtime.message}` : ''}</span>
            <span>记录：{totalRecords ?? '统计中'} 条{report ? ` · ${(report.backupBytes / 1024).toFixed(1)} KB` : ''}</span>
            <span style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="tl-sync-backup-btn" onClick={() => void handleExportAudit()}>导出盘点报告</button>
              <button type="button" className="tl-sync-backup-btn" onClick={() => { if (window.confirm('暂时断开云端吗？本机数据保留。')) { disconnectWorkspace(false); setMessage('已断开，本机数据保留。'); } }}><Check size={12} />暂时断开</button>
            </span>
          </div>
        </details>

        <div className="tl-dialog-actions">
          <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" onClick={onClose}>关闭</button>
        </div>
        <input ref={fileInputRef} type="file" accept="application/json,.json" hidden onChange={handleFile} />
      </div>
    </div>
  );
};

export default SyncDialog;
