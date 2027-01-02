import React, { useEffect, useState } from 'react';
import { Cloud, Download, History, RotateCcw, Trash2 } from 'lucide-react';
import type { WorkspaceRecoveryPoint } from '@/services/workspacePoints';
import {
  AUTO_SNAPSHOT_SETTINGS_EVENT,
  describeAutoSnapshotInterval,
  readAutoSnapshotIntervalMinutes,
  saveAutoSnapshotIntervalMinutes,
} from '@/services/workspaceSnapshotSettings';

interface WorkspaceTimePointsProps {
  snapshots: WorkspaceRecoveryPoint[];
  /** Cloud mode lists the shared recovery points; local mode lists this device only. */
  mode?: 'cloud' | 'local';
  /** Optional line under the description, e.g. why cloud sync is unavailable. */
  notice?: string | null;
  restoring: boolean;
  onCreate: () => Promise<void>;
  onRestore: (snapshot: WorkspaceRecoveryPoint) => Promise<void> | void;
  onExport: (snapshot: WorkspaceRecoveryPoint) => Promise<void> | void;
  onDelete?: (snapshot: WorkspaceRecoveryPoint) => Promise<void> | void;
  /** Cloud daily recovery point dates (newest first). Null while loading. */
  cloudDates?: string[] | null;
  cloudError?: string | null;
  onCloudRestore?: (date: string) => Promise<void> | void;
  /** Optional cloud-aware interval save; returns an error message or null. */
  onSaveInterval?: (minutes: number) => Promise<string | null> | string | null;
}

type IntervalUnit = 'minute' | 'hour' | 'day';

const UNIT_MINUTES: Record<IntervalUnit, number> = { minute: 1, hour: 60, day: 1440 };
const UNIT_LABELS: Record<IntervalUnit, string> = { minute: '分钟', hour: '小时', day: '天' };

const REASON_LABELS: Record<string, string> = {
  '自动恢复点': '自动保存',
  '每日自动快照': '每日自动保存',
  '手动恢复点': '手动保存',
  '恢复完整工作区前': '恢复前自动保存',
  '首次连接统一工作区前': '首次连接前自动保存',
  '统一工作区迁移前': '迁移前自动保存',
};

function describeReason(reason: string): string {
  if (REASON_LABELS[reason]) return REASON_LABELS[reason];
  if (reason.startsWith('恢复冲突副本前')) return '找回冲突数据前自动保存';
  if (reason.includes('恢复点')) return '自动保存';
  return reason;
}

function formatPointTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfThatDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfThatDay) / 86_400_000);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `昨天 ${hm}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
}

function formatPointSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function splitInterval(minutes: number): { value: number; unit: IntervalUnit } {
  if (minutes % 1440 === 0) return { value: minutes / 1440, unit: 'day' };
  if (minutes % 60 === 0) return { value: minutes / 60, unit: 'hour' };
  return { value: minutes, unit: 'minute' };
}

function formatCloudDate(date: string): string {
  const [year, month, day] = date.split('-');
  if (!year || !month || !day) return date;
  return `${year}年${Number(month)}月${Number(day)}日`;
}

function describePointMeta(point: WorkspaceRecoveryPoint, mode: 'cloud' | 'local'): string {
  const parts = [describeReason(point.reason)];
  const size = formatPointSize(point.storedBytes);
  if (size) parts.push(size);
  if (mode === 'cloud' && point.deviceName) parts.push(`来自 ${point.deviceName}`);
  if (point.syncState === 'pending') parts.push('待同步');
  if (point.cloudRejected) parts.push('云端未保留 · 仅本机');
  else if (point.syncState === 'local' && mode === 'cloud') parts.push('仅本机');
  if (point.isCheckpoint) parts.push('保留中');
  return parts.join(' · ');
}

const WorkspaceTimePoints: React.FC<WorkspaceTimePointsProps> = ({
  snapshots, mode = 'local', notice, restoring, onCreate, onRestore, onExport, onDelete,
  cloudDates, cloudError, onCloudRestore, onSaveInterval,
}) => {
  const [creating, setCreating] = useState(false);
  const initialInterval = splitInterval(readAutoSnapshotIntervalMinutes());
  const [intervalValue, setIntervalValue] = useState(String(initialInterval.value));
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(initialInterval.unit);
  const [savedMinutes, setSavedMinutes] = useState(() => readAutoSnapshotIntervalMinutes());
  const [intervalError, setIntervalError] = useState<string | null>(null);
  const [intervalNotice, setIntervalNotice] = useState<string | null>(null);
  const ordered = [...snapshots].sort((left, right) => right.createdAt.localeCompare(left.createdAt));

  useEffect(() => {
    const refresh = () => {
      const minutes = readAutoSnapshotIntervalMinutes();
      setSavedMinutes(minutes);
      const next = splitInterval(minutes);
      setIntervalValue(String(next.value));
      setIntervalUnit(next.unit);
    };
    window.addEventListener(AUTO_SNAPSHOT_SETTINGS_EVENT, refresh);
    return () => window.removeEventListener(AUTO_SNAPSHOT_SETTINGS_EVENT, refresh);
  }, []);

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    try {
      await onCreate();
    } finally {
      setCreating(false);
    }
  };

  const handleSaveInterval = async () => {
    const raw = intervalValue.trim();
    const value = Number(raw);
    if (raw === '' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      setIntervalNotice(null);
      setIntervalError('请输入正整数。');
      return;
    }
    const minutes = value * UNIT_MINUTES[intervalUnit];
    const error = onSaveInterval
      ? await onSaveInterval(minutes)
      : saveAutoSnapshotIntervalMinutes(minutes);
    if (error) {
      setIntervalNotice(null);
      setIntervalError(error);
      return;
    }
    setIntervalError(null);
    setSavedMinutes(minutes);
    setIntervalNotice(`已保存：每 ${describeAutoSnapshotInterval(minutes)}自动保存一个恢复点。`);
  };

  return (
    <section className="tl-timepoints" aria-label="时间点恢复">
      <div className="tl-timepoints-head">
        <div className="tl-timepoints-heading">
          <span className="tl-timepoints-title"><History size={15} />时间点恢复</span>
          <p className="tl-timepoints-desc">选一个时间点，把项目、日程、复习、知识、白板、复盘全部一次还原到当时的样子。恢复前会自动保存当前状态，可再还原回来。</p>
          {notice && <p className="tl-timepoints-cloud-note">{notice}</p>}
        </div>
        <button type="button" className="tl-timepoints-save" disabled={creating || restoring} onClick={() => void handleCreate()}>
          {creating ? '保存中…' : '保存当前为恢复点'}
        </button>
      </div>
      <div className="tl-timepoints-setting">
        <label htmlFor="auto-snapshot-interval">自动保存间隔</label>
        <span>每</span>
        <input
          id="auto-snapshot-interval"
          type="number"
          inputMode="numeric"
          min={1}
          step={1}
          value={intervalValue}
          onChange={(event) => {
            setIntervalValue(event.target.value);
            setIntervalError(null);
            setIntervalNotice(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void handleSaveInterval();
            }
          }}
        />
        <select
          aria-label="间隔单位"
          value={intervalUnit}
          onChange={(event) => {
            setIntervalUnit(event.target.value as IntervalUnit);
            setIntervalError(null);
            setIntervalNotice(null);
          }}
        >
          {(Object.keys(UNIT_LABELS) as IntervalUnit[]).map((unit) => (
            <option key={unit} value={unit}>{UNIT_LABELS[unit]}</option>
          ))}
        </select>
        <span>自动保存一次</span>
        <button type="button" className="tl-timepoint-restore tl-timepoints-setting-save" onClick={() => void handleSaveInterval()}>保存间隔</button>
      </div>
      {intervalError && <p className="tl-timepoints-setting-error" role="alert">{intervalError}</p>}
      {intervalNotice && <p className="tl-timepoints-setting-ok">{intervalNotice}</p>}
      {ordered.length === 0
        ? <p className="tl-timepoints-empty">还没有可用的恢复点。系统每 {describeAutoSnapshotInterval(savedMinutes)}自动保存一次，现在也可以先手动保存一个。</p>
        : <ol className="tl-timepoints-list">
          {ordered.map((snapshot) => (
            <li key={snapshot.id} className="tl-timepoint">
              <span className="tl-timepoint-dot" aria-hidden="true" />
              <div className="tl-timepoint-body">
                <strong className="tl-timepoint-time">{formatPointTime(snapshot.createdAt)}</strong>
                <span className="tl-timepoint-meta">{describePointMeta(snapshot, mode)}</span>
              </div>
              <div className="tl-timepoint-actions">
                <button
                  type="button"
                  className="tl-timepoint-export"
                  title="把此时间点导出为备份文件留存"
                  disabled={restoring}
                  onClick={() => void onExport(snapshot)}
                >
                  <Download size={13} />导出
                </button>
                <button
                  type="button"
                  className="tl-timepoint-restore"
                  disabled={restoring}
                  onClick={() => void onRestore(snapshot)}
                >
                  <RotateCcw size={13} />恢复到此时间点
                </button>
                {onDelete && (
                  <button
                    type="button"
                    className="tl-timepoint-export tl-timepoint-delete"
                    title={mode === 'cloud' ? '删除此恢复点（同账号设备会同步移除）' : '删除此恢复点'}
                    disabled={restoring}
                    onClick={() => void onDelete(snapshot)}
                  >
                    <Trash2 size={13} />删除
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>}
      {onCloudRestore && (
        <div className="tl-cloud-points" aria-label="云端恢复点">
          <div className="tl-cloud-points-head">
            <span className="tl-cloud-points-title"><Cloud size={14} />云端恢复点</span>
            <span className="tl-cloud-points-hint">每天自动保存到云端，换设备也能恢复</span>
          </div>
          {cloudError
            ? <p className="tl-cloud-points-message tl-cloud-points-message--error" role="alert">云端恢复点读取失败：{cloudError}</p>
            : cloudDates === null || cloudDates === undefined
              ? <p className="tl-cloud-points-message">正在读取云端恢复点…</p>
              : cloudDates.length === 0
                ? <p className="tl-cloud-points-message">云端还没有恢复点。连接云同步后每天会自动保存一份。</p>
                : <ol className="tl-cloud-points-list">
                  {cloudDates.map((date) => (
                    <li key={date} className="tl-cloud-point">
                      <span className="tl-cloud-point-dot" aria-hidden="true" />
                      <div className="tl-timepoint-body">
                        <strong className="tl-timepoint-time">{formatCloudDate(date)}</strong>
                        <span className="tl-timepoint-meta">云端每日恢复点 · 当天完整工作区</span>
                      </div>
                      <button
                        type="button"
                        className="tl-timepoint-restore"
                        disabled={restoring}
                        onClick={() => void onCloudRestore(date)}
                      >
                        <RotateCcw size={13} />恢复到此天
                      </button>
                    </li>
                  ))}
                </ol>}
        </div>
      )}
    </section>
  );
};

export default WorkspaceTimePoints;
