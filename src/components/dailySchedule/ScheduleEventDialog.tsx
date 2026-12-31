import { useState } from 'react';
import { Dialog, DialogField } from '@/design/dialogs';
import { requestConfirmation } from '@/services/confirmation';
import { findEventSeries, removeScheduleEvent, saveScheduleEvent, type ScheduleEventDraft } from '@/services/scheduleEventCommands';
import { EVENT_REMINDER_MINUTES, type EventFrequency, type TimeBlock } from './types';

const FREQUENCY_LABELS: Record<EventFrequency, string> = {
  daily: '每天', weekdays: '每个工作日', weekly: '每周同一天', monthly: '每月同一天',
};

function readDraft(block?: TimeBlock, initialTimes?: Pick<TimeBlock, 'startTime' | 'endTime'>): ScheduleEventDraft {
  return {
    name: block?.name ?? '',
    startTime: block?.startTime ?? initialTimes?.startTime ?? '09:00',
    endTime: block?.endTime ?? initialTimes?.endTime ?? '10:00',
    location: block?.event?.location ?? '',
    notes: block?.detail ?? '',
    frequency: block?.event?.recurrence?.frequency,
    until: block?.event?.recurrence?.until,
    reminderMinutes: block?.event?.reminderMinutes,
  };
}

export default function ScheduleEventDialog({ date, block, initialTimes, onClose }: {
  date: string;
  block?: TimeBlock;
  initialTimes?: Pick<TimeBlock, 'startTime' | 'endTime'>;
  onClose: () => void;
}) {
  const [eventDate, setEventDate] = useState(date);
  const [draft, setDraft] = useState(() => readDraft(block, initialTimes));
  const [series] = useState(() => block && findEventSeries(block));
  const [wholeSeries, setWholeSeries] = useState(false);
  const original = wholeSeries ? series : block ? { date, block } : undefined;
  const singleOccurrence = Boolean(block?.occurrence) && !wholeSeries;
  const [permission, setPermission] = useState(() => typeof Notification === 'undefined' ? undefined : Notification.permission);
  const [error, setError] = useState<string>();
  const [dirty, setDirty] = useState(false);

  function update<K extends keyof ScheduleEventDraft>(key: K, value: ScheduleEventDraft[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setError(undefined);
  }
  const save = () => {
    const result = saveScheduleEvent(eventDate, draft, original);
    if (result) setError(result);
    else onClose();
  };
  const remove = async () => {
    if (!original || !await requestConfirmation({
      title: singleOccurrence ? '跳过本次' : wholeSeries ? '删除整个系列' : '删除事件',
      message: singleOccurrence ? `跳过“${original.block.name}”的这一次安排？`
        : wholeSeries ? `删除“${original.block.name}”的所有场次？` : `删除“${original.block.name}”后将释放该时段。`,
      confirmLabel: singleOccurrence ? '跳过' : '删除',
      tone: 'danger',
    })) return;
    const result = removeScheduleEvent(original.date, original.block);
    if (result) setError(result);
    else onClose();
  };

  return <Dialog
    title={block ? block.event ? '编辑事件' : '标记为事件' : '新增事件'}
    onCancel={onClose}
    onSubmit={save}
    canSubmit={Boolean(eventDate && draft.name.trim() && draft.startTime && draft.endTime)}
    errors={error ? [error] : []}
    isDirty={dirty}
    sideAction={block?.event ? {
      label: singleOccurrence ? '跳过本次' : wholeSeries ? '删除整个系列' : '删除事件', onClick: remove, danger: true,
    } : undefined}
  >
    {series && <DialogField label="编辑范围">
      <select className="tl-dialog-input" value={wholeSeries ? 'series' : 'single'} onChange={async (e) => {
        const whole = e.target.value === 'series';
        if (dirty && !await requestConfirmation({
          title: '切换编辑范围',
          message: '切换编辑范围会放弃当前未保存的修改。',
          confirmLabel: '切换',
          cancelLabel: '继续编辑',
        })) return;
        setWholeSeries(whole);
        setEventDate(whole ? series.date : date);
        setDraft(readDraft(whole ? series.block : block));
        setDirty(false);
        setError(undefined);
      }}>
        <option value="single">仅本次</option>
        <option value="series">整个系列</option>
      </select>
    </DialogField>}
    <DialogField label="事件名称">
      <input className="tl-dialog-input" value={draft.name} maxLength={160} onChange={(e) => update('name', e.target.value)} />
    </DialogField>
    <DialogField label="日期">
      <input className="tl-dialog-input" type="date" value={eventDate} onChange={(e) => {
        setEventDate(e.target.value);
        setDirty(true);
        setError(undefined);
      }} />
    </DialogField>
    <div className="tl-dialog-row">
      <DialogField label="开始时间"><input className="tl-dialog-input" type="time" value={draft.startTime} onChange={(e) => update('startTime', e.target.value)} /></DialogField>
      <DialogField label="结束时间"><input className="tl-dialog-input" type="time"
        value={draft.endTime === '24:00' ? '00:00' : draft.endTime}
        onChange={(e) => update('endTime', e.target.value === '00:00' ? '24:00' : e.target.value)} /></DialogField>
    </div>
    {draft.endTime === '24:00' && <small>结束于次日 00:00</small>}
    {!singleOccurrence && <div className="tl-dialog-row">
      <DialogField label="重复">
        <select className="tl-dialog-input" value={draft.frequency ?? ''} onChange={(e) => {
          if (!e.target.value) update('until', undefined);
          update('frequency', (e.target.value || undefined) as EventFrequency | undefined);
        }}>
          <option value="">不重复</option>
          {Object.entries(FREQUENCY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </DialogField>
      {draft.frequency && <DialogField label="重复结束日期（可选）">
        <input className="tl-dialog-input" type="date" min={eventDate} value={draft.until ?? ''}
          onChange={(e) => update('until', e.target.value || undefined)} />
      </DialogField>}
    </div>}
    <DialogField label="提醒">
      <select className="tl-dialog-input" value={draft.reminderMinutes ?? ''} onChange={(e) =>
        update('reminderMinutes', e.target.value === '' ? undefined : Number(e.target.value))}>
        <option value="">无提醒</option>
        {EVENT_REMINDER_MINUTES.map((value) => <option key={value} value={value}>
          {value === 0 ? '开始时' : value === 1440 ? '提前 1 天' : `提前 ${value} 分钟`}
        </option>)}
      </select>
    </DialogField>
    {draft.reminderMinutes !== undefined && <small className="tl-dialog-hint">
      应用打开时触发。{permission === 'default' && <button type="button" className="tl-dialog-btn tl-dialog-btn--secondary"
        onClick={() => void Notification.requestPermission().then(setPermission).catch(() => undefined)}>启用系统通知</button>}
    </small>}
    <DialogField label="地点">
      <input className="tl-dialog-input" value={draft.location} maxLength={200} onChange={(e) => update('location', e.target.value)} />
    </DialogField>
    <DialogField label="备注">
      <textarea className="tl-dialog-input" value={draft.notes} maxLength={2000} rows={2} onChange={(e) => update('notes', e.target.value)} />
    </DialogField>
  </Dialog>;
}
