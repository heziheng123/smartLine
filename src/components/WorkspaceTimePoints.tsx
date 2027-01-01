import React, { useState } from 'react';
import { Cloud, Download, History, RotateCcw } from 'lucide-react';
import type { WorkspaceSnapshot } from '@/services/workspaceBackup';
import {
  describeAutoSnapshotInterval,
  readAutoSnapshotIntervalMinutes,
  saveAutoSnapshotIntervalMinutes,
} from '@/services/workspaceSnapshotSettings';

interface WorkspaceTimePointsProps {
  snapshots: WorkspaceSnapshot[];
  restoring: boolean;
  onCreate: () => Promise<void>;
  onRestore: (snapshot: WorkspaceSnapshot) => Promise<void> | void;
  onExport: (snapshot: WorkspaceSnapshot) => Promise<void> | void;
  /** Cloud daily recovery point dates (newest first). Null while loading. */
  cloudDates?: string[] | null;
  cloudError?: string | null;
  onCloudRestore?: (date: string) => Promise<void> | void;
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

const WorkspaceTimePoints: React.FC<WorkspaceTimePointsProps> = ({
  snapshots, restoring, onCreate, onRestore, onExport, cloudDates, cloudError, onCloudRestore,
}) => {
  const [creating, setCreating] = useState(false);
  const initialInterval = splitInterval(readAutoSnapshotIntervalMinutes());
  const [intervalValue, setIntervalValue] = useState(String(initialInterval.value));
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(initialInterval.unit);
  const [savedMinutes, setSavedMinutes] = useState(() => readAutoSnapshotIntervalMinutes());
  const [intervalError, setIntervalError] = useState<string | null>(null);
  const [intervalNotice, setIntervalNotice] = useState<string | null>(null);
  const ordered = [...snapshots].sort((left, right) => right.createdAt.localeCompare(left.createdAt));

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    try {
      await onCreate();
    } finally {
      setCreating(false);
    }
  };

  const handleSaveInterval = () => {
    const raw = intervalValue.trim();
    const value = Number(raw);
    if (raw === '' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      setIntervalNotice(null);
      setIntervalError('请输入正整数。');
      return;
    }
    const minutes = value * UNIT_MINUTES[intervalUnit];
    const error = saveAutoSnapshotIntervalMinutes(minutes);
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
              handleSaveInterval();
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
        <button type="button" className="tl-timepoint-restore tl-timepoints-setting-save" onClick={handleSaveInterval}>保存间隔</button>
      </div>
      {intervalError && <p className="tl-timepoints-setting-error" role="alert">{intervalError}</p>}
      {intervalNotice && <p className="tl-timepoints-setting-ok">{intervalNotice}</p>}
      {ordered.length === 0
        ? <p className="tl-timepoints-empty">还没有可用的恢复点。系统每 {describeAutoSnapshotInterval(savedMinutes)}自动保存一次，现在也可以先手动保存一个。</p>
        : <ol className="tl-timepoints-list">
          {ordered.map((snapshot) => {
            const size = formatPointSize(snapshot.storedBytes);
            return (
              <li key={snapshot.id} className="tl-timepoint">
                <span className="tl-timepoint-dot" aria-hidden="true" />
                <div className="tl-timepoint-body">
                  <strong className="tl-timepoint-time">{formatPointTime(snapshot.createdAt)}</strong>
                  <span className="tl-timepoint-meta">
                    {describeReason(snapshot.reason)}{size ? ` · ${size}` : ''}{snapshot.isCheckpoint ? ' · 保留中' : ''}
                  </span>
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
                </div>
              </li>
            );
          })}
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
