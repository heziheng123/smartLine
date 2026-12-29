import { useState } from 'react';
import { Dialog, DialogField } from '@/design/dialogs';
import { requestConfirmation } from '@/services/confirmation';
import { removeScheduleEvent, saveScheduleEvent, type ScheduleEventDraft } from '@/services/scheduleEventCommands';
import type { TimeBlock } from './types';

export default function ScheduleEventDialog({ date, block, initialTimes, onClose }: {
  date: string;
  block?: TimeBlock;
  initialTimes?: Pick<TimeBlock, 'startTime' | 'endTime'>;
  onClose: () => void;
}) {
  const [eventDate, setEventDate] = useState(date);
  const [draft, setDraft] = useState<ScheduleEventDraft>({
    name: block?.name ?? '',
    startTime: block?.startTime ?? initialTimes?.startTime ?? '09:00',
    endTime: block?.endTime ?? initialTimes?.endTime ?? '10:00',
    location: block?.event?.location ?? '',
    notes: block?.detail ?? '',
  });
  const [error, setError] = useState<string>();
  const [dirty, setDirty] = useState(false);

  const update = (key: keyof ScheduleEventDraft, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setDirty(true);
    setError(undefined);
  };
  const save = () => {
    const result = saveScheduleEvent(eventDate, draft, block ? { date, block } : undefined);
    if (result) setError(result);
    else onClose();
  };
  const remove = async () => {
    if (!block || !await requestConfirmation({
      title: '删除事件',
      message: `删除“${block.name}”后将释放该时段。`,
      confirmLabel: '删除',
      tone: 'danger',
    })) return;
    const result = removeScheduleEvent(date, block);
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
    sideAction={block?.event ? { label: '删除事件', onClick: remove, danger: true } : undefined}
  >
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
      <DialogField label="结束时间"><input className="tl-dialog-input" type="time" value={draft.endTime} onChange={(e) => update('endTime', e.target.value)} /></DialogField>
    </div>
    <DialogField label="地点">
      <input className="tl-dialog-input" value={draft.location} maxLength={200} onChange={(e) => update('location', e.target.value)} />
    </DialogField>
    <DialogField label="备注">
      <textarea className="tl-dialog-input" value={draft.notes} maxLength={2000} rows={2} onChange={(e) => update('notes', e.target.value)} />
    </DialogField>
  </Dialog>;
}
