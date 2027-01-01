import React, { useState } from 'react';
import { History, RotateCcw } from 'lucide-react';
import type { WorkspaceSnapshot } from '@/services/workspaceBackup';

interface WorkspaceTimePointsProps {
  snapshots: WorkspaceSnapshot[];
  restoring: boolean;
  onCreate: () => Promise<void>;
  onRestore: (snapshot: WorkspaceSnapshot) => Promise<void> | void;
}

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

const WorkspaceTimePoints: React.FC<WorkspaceTimePointsProps> = ({ snapshots, restoring, onCreate, onRestore }) => {
  const [creating, setCreating] = useState(false);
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
      {ordered.length === 0
        ? <p className="tl-timepoints-empty">还没有可用的恢复点。系统每 6 小时自动保存一次，现在也可以先手动保存一个。</p>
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
                <button
                  type="button"
                  className="tl-timepoint-restore"
                  disabled={restoring}
                  onClick={() => void onRestore(snapshot)}
                >
                  <RotateCcw size={13} />恢复到此时间点
                </button>
              </li>
            );
          })}
        </ol>}
    </section>
  );
};

export default WorkspaceTimePoints;
