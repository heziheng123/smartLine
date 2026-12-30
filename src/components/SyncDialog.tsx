import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Check, Cloud, Download, RefreshCw, Upload } from 'lucide-react';
import { useTimelineStore } from '@/store';
import { useEbbStore } from '@/ebb/store';
import { useDailyScheduleStore } from '@/components/dailySchedule/store';
import { useGraphStore } from '@/graph/store';
import { useLifeMapStore } from '@/lifeMap/store';
import { useAuth } from '@/auth/AuthContext';
import { liveblocksAuthMode } from '@/auth/config';
import { MIND_MAP_ENABLED, MIND_MAP_SYNC_ENABLED } from '@/mindMap/config';
import { readMindMapSyncRuntimeState, MIND_MAP_SYNC_RUNTIME_EVENT } from '@/mindMap/syncRuntime';
import { subscribeToWhiteboardSync, whiteboardHasConflictCopy, whiteboardSyncState } from '@/whiteboard/sync';
import { loadDailyReviews, loadReviewSyncStates, REVIEW_SYNC_CHANGED } from '@/review/repository';
import { moduleSyncStatus, summarizeReviewSync, workspaceSyncModuleFields, type ModuleSyncStatus } from '@/services/moduleSyncStatus';
import { backupCoverageLabels, backupLocalOnly, previewWorkspaceRestore } from '@/services/workspaceRestorePreview';
import {
  createWorkspaceBackupWithMindMap, downloadWorkspaceBackup, listLocalSnapshots, materializeWorkspaceSnapshot,
  restoreWorkspaceBackup, validateWorkspaceBackup,
  type WorkspaceBackup, type WorkspaceSnapshot,
} from '@/services/workspaceBackup';
import {
  readWorkspaceSyncSettings, reconnectConfiguredWorkspace, disconnectWorkspace,
  readWorkspaceSyncRuntimeState, WORKSPACE_SYNC_RUNTIME_EVENT,
  activateWorkspaceWithLegacyDiscovery, readPendingWorkspaceActivationConflict,
  resolveUnifiedWorkspaceConflict, WORKSPACE_ACTIVATION_CONFLICT_EVENT,
  downloadMigrationReport, inspectLegacyWorkspace, migrateLegacyWorkspace, isWorkspaceConnectionInProgress, isWorkspaceAutoDiscoveryPaused,
} from '@/services/workspaceSync';
import { requestConfirmation } from '@/services/confirmation';
import { isCurrentTabSyncLeader, readWorkspaceTabLeadershipEpoch } from '@/services/workspaceTabCoordinator';
import { createCurrentWorkspaceAuditReport, downloadCurrentWorkspaceAuditReport } from '@/services/workspaceAudit';
import type { WorkspaceAuditReport } from '@/services/workspaceAuditCore';
import { discardWorkspaceConflict, listWorkspaceConflicts, readPendingWorkspaceSync, restoreWorkspaceConflictFields, type WorkspaceConflictRecord } from '@/services/workspaceOfflineQueue';
import { WORKSPACE_QUEUE_EVENT, type WorkspaceStorageField } from '@/services/workspaceSyncQueueCore';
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
  const [recoveryId, setRecoveryId] = useState<string | null>(null);
  const [recoveryFields, setRecoveryFields] = useState<string[]>([]);
  const [report, setReport] = useState<WorkspaceAuditReport | null>(null);
  const [snapshots, setSnapshots] = useState<WorkspaceSnapshot[]>([]);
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
  const [mindMap, setMindMap] = useState(readMindMapSyncRuntimeState);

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
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
      } else if (event.key === 'Tab') {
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
    dialog.addEventListener('keydown', onKeyDown);
    return () => {
      dialog.removeEventListener('keydown', onKeyDown);
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const refreshAudit = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (disposed || document.hidden) return;
        createCurrentWorkspaceAuditReport().then((r) => { if (!disposed) setReport(r); }).catch(() => undefined);
      }, 800);
    };
    refreshAudit();
    listLocalSnapshots().then(setSnapshots).catch(() => setSnapshots([]));
    const refresh = () => {
      readPendingWorkspaceSync().then((p) => {
        if (!disposed) setPendingFields(Object.keys(p?.fields ?? {}) as WorkspaceStorageField[]);
      }).catch(() => { if (!disposed) setPendingFields(null); });
      listWorkspaceConflicts().then(setConflicts).catch(() => undefined);
      setArch(readWorkspaceSyncSettings());
    };
    refresh();
    const t = window.setInterval(() => { if (!document.hidden) refresh(); }, 30000);
    window.addEventListener(WORKSPACE_QUEUE_EVENT, refresh);
    const onRt = () => { setRuntime(readWorkspaceSyncRuntimeState()); };
    const onMm = () => { setMindMap(readMindMapSyncRuntimeState()); };
    const refreshActivation = () => setActivationConflict(readPendingWorkspaceActivationConflict());
    window.addEventListener(WORKSPACE_SYNC_RUNTIME_EVENT, onRt);
    window.addEventListener(MIND_MAP_SYNC_RUNTIME_EVENT, onMm);
    window.addEventListener(WORKSPACE_ACTIVATION_CONFLICT_EVENT, refreshActivation);
    window.addEventListener('storage', refreshActivation);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.clearInterval(t);
      window.removeEventListener(WORKSPACE_QUEUE_EVENT, refresh);
      window.removeEventListener(WORKSPACE_SYNC_RUNTIME_EVENT, onRt);
      window.removeEventListener(MIND_MAP_SYNC_RUNTIME_EVENT, onMm);
      window.removeEventListener(WORKSPACE_ACTIVATION_CONFLICT_EVENT, refreshActivation);
      window.removeEventListener('storage', refreshActivation);
    };
  }, []);

  const totalRecords = report ? Object.values(report.collections).reduce((s, c) => s + c.count, 0) : null;
  const activeConflicts = conflicts.filter((c) => c.status !== 'resolved');
  const pendingCount = pendingFields?.length ?? 0;
  const historicalConflicts = conflicts.filter((c) => c.status === 'resolved');
  const blockers = report?.integrity.blockerCount ?? 0;
  const warnings = report?.integrity.warningCount ?? 0;
  const needAttention = activeConflicts.length + pendingCount + blockers + Number(Boolean(activationConflict));
  const enabledCount = [timeline, ebb, daily, graph, lifeMap].filter((m) => m.enabled).length;
  const connectedCount = [timeline, ebb, daily, graph, lifeMap].filter((m) => m.enabled && m.status === 'connected').length;
  const isConnected = enabledCount > 0 && connectedCount === 5 && arch.architecture === 'unified';

  const hero = !isConnected
    ? { icon: '☁️', title: '统一工作区尚未连接', desc: `本机工作区有 ${totalRecords ?? '—'} 条记录。白板、旧地图和复盘的状态见下方。`, primary: '开启云同步', tone: '#92400E', bg: '#FEF3C7' }
    : needAttention > 0
      ? { icon: '⚠️', title: `${needAttention} 项待处理`, desc: `${activeConflicts.length > 0 ? `设备间冲突 ${activeConflicts.length} 处，需确认保留版本。` : ''}${pendingCount > 0 ? `待云端确认 ${pendingCount} 个字段。` : ''}${blockers > 0 ? `数据校验 ${blockers} 个阻断。` : ''}`, primary: '查看处理', tone: '#991B1B', bg: '#FEE2E2' }
      : runtime.phase === 'connected' && pendingFields
        ? { icon: '✅', title: '工作区已获云端确认', desc: '白板、旧地图和复盘的状态见下方。', primary: '导出备份', tone: '#065F46', bg: '#D1FAE5' }
        : { icon: '☁️', title: '工作区已连接', desc: '正在等待云端确认。', primary: '导出备份', tone: '#92400E', bg: '#FEF3C7' };

  const workspaceModuleStatus = (module: { enabled: boolean; status: string },
    fields: WorkspaceStorageField[]): ModuleSyncStatus => {
    if (!module.enabled) return 'local';
    if (activationConflict || activeConflicts.some((conflict) => fields.some((field) => field in conflict.pending.fields))) return 'conflict';
    if (module.status === 'error' || runtime.phase === 'error') return 'error';
    if (module.status !== 'connected' || !pendingFields || pendingFields.some((field) => fields.includes(field))) return 'pending';
    return runtime.phase === 'connected' ? 'confirmed' : 'unknown';
  };
  const mindMapStatus: ModuleSyncStatus = !MIND_MAP_ENABLED || !MIND_MAP_SYNC_ENABLED || !owner ? 'local'
    : mindMap.status === 'error' ? 'error'
      : mindMap.status === 'local' || mindMap.status === 'connected' ? 'unknown' : 'pending';
  const modules: { label: string; hint: string; status: ModuleSyncStatus }[] = [
    { label: '时间轴', hint: '项目 · 任务 · 便签', status: workspaceModuleStatus(timeline, workspaceSyncModuleFields.timeline) },
    { label: '人生规划', hint: '阶段 · 目标 · 系统', status: workspaceModuleStatus(lifeMap, workspaceSyncModuleFields.lifeMap) },
    { label: 'EBB 复习', hint: '轮次 · 收集箱', status: workspaceModuleStatus(ebb, workspaceSyncModuleFields.ebb) },
    { label: '每日安排', hint: '日程', status: workspaceModuleStatus(daily, workspaceSyncModuleFields.daily) },
    { label: '知识库', hint: '节点', status: workspaceModuleStatus(graph, workspaceSyncModuleFields.graph) },
    { label: '旧地图文档', hint: '在旧地图视图中查看详情', status: mindMapStatus },
    { label: '白板', hint: '图形 · 图片', status: whiteboardStatus },
    { label: '每日复盘', hint: '本机复盘记录的同步状态', status: owner ? reviewStatus : 'local' },
  ];

  const identity = auth.userId || auth.login;
  const authenticatedSync = liveblocksAuthMode === 'authenticated' && Boolean(identity);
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

  const handleRecovery = async (id: string) => {
    try {
      await restoreWorkspaceConflictFields(id, recoveryFields as Parameters<typeof restoreWorkspaceConflictFields>[1]);
      setRecoveryId(null);
      setRecoveryFields([]);
      setConflicts(await listWorkspaceConflicts());
      setMessage('已恢复所选数据，恢复前内容已保存为本地快照。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '恢复失败。');
    }
  };

  const previewAndRestore = async (load: () => Promise<WorkspaceBackup>) => {
    if (restoring) return;
    setRestoring(true);
    setMessage('');
    try {
      const backup = await load();
      const current = await createWorkspaceBackupWithMindMap();
      if (!await requestConfirmation({
        title: '恢复预览', message: '确认恢复后，当前内容会先存为本地快照。',
        impact: previewWorkspaceRestore(current, backup), confirmLabel: '确认恢复', tone: 'warning',
      })) return;
      await restoreWorkspaceBackup(backup);
      setSnapshots(await listLocalSnapshots());
      setMessage('已恢复。恢复前的内容已自动存为本地快照。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '恢复失败。');
    } finally {
      setRestoring(false);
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
          <p style={{ margin: '8px 0 12px', fontSize: 13, color: '#374151', lineHeight: 1.6 }}>{hero.desc}</p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="tl-dialog-btn tl-dialog-btn--primary" disabled={busy || Boolean(migrationAction) || Boolean(activationConflict) || enterNewRoom} onClick={() => { if (!isConnected) void handleConnect(); else if (needAttention > 0) setShowIssues(true); else void handleExport(); }}>{busy ? '处理中…' : hero.primary}</button>
            {!isConnected && <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" onClick={() => void handleExport()}>导出备份</button>}
            {isConnected && needAttention > 0 && <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" onClick={() => setMessage(`冲突 ${activeConflicts.length} · 待确认 ${pendingCount} · 阻断 ${blockers}。`)}>详情</button>}
            {authenticatedSync && arch.roomCode && <button type="button" className="tl-dialog-btn tl-dialog-btn--cancel" disabled={busy || Boolean(migrationAction)} onClick={() => void handleChangeWorkspace()}>更换工作区</button>}
          </div>
          {isConnected && <small style={{ display: 'block', marginTop: 8, color: '#6B7280' }}>上次导出：{describeExport()} · 快照 {snapshots.length}</small>}
        </section>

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
        {historicalConflicts.length > 0 && <p style={{ margin: '0 20px 12px' }}>历史副本 {historicalConflicts.length}</p>}
        {showIssues && activeConflicts.map((conflict) => <section key={conflict.id} role="region" aria-label="当前同步冲突" style={{ margin: '0 20px 14px' }}>
          <strong>当前同步冲突</strong><p>检测于 {new Date(conflict.detectedAt).toLocaleString('zh-CN')}，请确认要保留的数据。</p>
          <button type="button" onClick={() => { setRecoveryId(conflict.id); setRecoveryFields(Object.keys(conflict.pending.fields)); }}>从旧副本找回数据</button>
          <button type="button" onClick={() => void discardWorkspaceConflict(conflict.id).then(() => listWorkspaceConflicts().then(setConflicts)).catch((error: Error) => setMessage(error.message))}>保留当前数据</button>
        </section>)}
        {historicalConflicts.map((conflict) => <section key={conflict.id} role="region" aria-label="历史恢复副本" style={{ margin: '0 20px 14px' }}>
          <strong>历史恢复副本</strong><p>这是已解决冲突时留下的副本，不代表当前仍有同步故障。</p>
          <button type="button" onClick={() => { setRecoveryId(conflict.id); setRecoveryFields(Object.keys(conflict.pending.fields)); }}>需要从旧副本找回数据</button>
        </section>)}
        {recoveryId && <section role="region" aria-label="选择恢复数据" style={{ margin: '0 20px 14px' }}>
          <strong>选择要恢复的数据</strong>
          {Object.keys(conflicts.find((item) => item.id === recoveryId)?.pending.fields ?? {}).map((field) => <label key={field} style={{ display: 'block' }}><input type="checkbox" checked={recoveryFields.includes(field)} onChange={(event) => setRecoveryFields((fields) => event.target.checked ? [...fields, field] : fields.filter((item) => item !== field))} />{field}</label>)}
          <button type="button" disabled={recoveryFields.length === 0} onClick={() => void handleRecovery(recoveryId)}>恢复所选数据</button>
          <button type="button" onClick={() => setRecoveryId(null)}>取消</button>
        </section>}

        <section style={{ margin: '0 20px 14px', border: '1px solid #E5E7EB', borderRadius: 10 }}>
          <div style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600 }}>数据分布</div>
          {modules.map((m) => {
            const s = moduleSyncStatus[m.status];
            return (
              <div key={m.label} style={{ display: 'flex', alignItems: 'center', padding: '9px 14px', borderTop: '1px solid #F3F4F6', fontSize: 13 }}>
                <span><strong>{m.label}</strong> <small style={{ color: '#9CA3AF' }}>{m.hint}</small></span>
                <span style={{ marginLeft: 'auto', fontSize: 12, color: s.c, background: s.bg, padding: '2px 10px', borderRadius: 10, fontWeight: 600 }}>{s.t}</span>
              </div>
            );
          })}
        </section>

        <section style={{ margin: '0 20px 14px', border: '1px solid #E5E7EB', borderRadius: 10 }}>
          <div style={{ padding: '10px 14px', fontSize: 13, fontWeight: 600 }}>备份与恢复</div>
          <div style={{ display: 'flex', gap: 8, padding: '0 14px 12px' }}>
            <button type="button" className="tl-sync-backup-btn tl-sync-backup-btn--export" onClick={() => void handleExport()}><Download size={14} />导出</button>
            <button type="button" className="tl-sync-backup-btn tl-sync-backup-btn--import" disabled={restoring} onClick={() => fileInputRef.current?.click()}><Upload size={14} />恢复</button>
            {snapshots.slice(0, 1).map((s) => (
              <button key={s.id} type="button" className="tl-sync-backup-btn" disabled={restoring} onClick={() => void previewAndRestore(() => materializeWorkspaceSnapshot(s))}><RefreshCw size={14} />历史快照</button>
            ))}
          </div>
          <details style={{ padding: '0 14px 12px', fontSize: 13 }}>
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

        <details style={{ margin: '0 20px 14px', fontSize: 12, color: '#6B7280' }}>
          <summary style={{ cursor: 'pointer' }}>开发者详情：房间号、诊断、旧人生地图</summary>
          <div style={{ paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>架构：{arch.architecture} · 模块 {connectedCount}/{enabledCount} · 待确认 {pendingCount} · 阻断 {blockers} · 警告 {warnings}</span>
            <span>运行：{runtime.phase}{runtime.message ? ` · ${runtime.message}` : ''}</span>
            <span>记录：{totalRecords ?? '统计中'} 条{report ? ` · ${(report.backupBytes / 1024).toFixed(1)} KB` : ''}</span>
            <span>旧人生地图模块状态：{lifeMap.enabled ? lifeMap.status : '未启用'}（仅用于旧数据恢复，新规划请用地图文档）</span>
            <span style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="tl-sync-backup-btn" onClick={() => void downloadCurrentWorkspaceAuditReport().then(() => setMessage('数据盘点报告已导出。')).catch((error: Error) => setMessage(error.message))}>导出盘点报告</button>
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
