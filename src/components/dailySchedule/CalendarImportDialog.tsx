import { useState } from 'react';
import { Dialog, DialogField } from '@/design/dialogs';
import type { CalendarImport } from '@/domain/icalImport';
import { addDays } from '@/utils/dateSafe';
import { useDailyScheduleStore } from './store';

export default function CalendarImportDialog({ date, onClose }: { date: string; onClose: () => void }) {
  const [file, setFile] = useState<File>();
  const [from, setFrom] = useState(() => addDays(date, -30));
  const [through, setThrough] = useState(() => addDays(date, 365));
  const [preview, setPreview] = useState<CalendarImport>();
  const [result, setResult] = useState<{ added: number; duplicates: number }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const resetPreview = () => { setPreview(undefined); setError(undefined); };

  async function submit() {
    if (!file || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { MAX_CALENDAR_FILE_BYTES, mergeCalendarImport, parseCalendarImport } = await import('@/domain/icalImport');
      if (!preview) {
        if (file.size > MAX_CALENDAR_FILE_BYTES) throw new Error('请选择 2 MB 以内的 .ics 文件。');
        setPreview(parseCalendarImport(await file.text(), from, through));
        return;
      }
      const daily = useDailyScheduleStore.getState();
      if (!daily.isHydrated) throw new Error('日程仍在加载，请稍后再试。');
      const merged = mergeCalendarImport(daily.schedules, preview);
      if (merged.added) daily.replaceSchedules(merged.schedules);
      setResult({ added: merged.added, duplicates: merged.duplicates });
    } catch (error) {
      setError(error instanceof RangeError ? '文件包含无法识别的时区或日期。'
        : error instanceof Error ? error.message : '无法读取此日历文件。');
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="导入外部日历" onCancel={onClose} onSubmit={result ? onClose : () => void submit()}
    canSubmit={Boolean(result || (file && from && through && !busy && (preview === undefined || preview.entries.length > 0)))}
    submitLabel={result ? '完成' : busy ? '处理中…' : preview ? '导入事件' : '预览导入'}
    errors={error ? [error] : []}>
    {result ? <p role="status">已导入 {result.added} 条固定安排，跳过 {result.duplicates} 条重复记录。</p> : <>
      <p className="tl-dialog-hint">选择从外部日历导出的 .ics 文件。重复事件按所选日期范围展开，跨日事件按天占用排程容量。</p>
      <DialogField label="日历文件">
        <input className="tl-dialog-input" type="file" accept=".ics,text/calendar" disabled={busy}
          onChange={(e) => { setFile(e.target.files?.[0]); resetPreview(); }} />
      </DialogField>
      <div className="tl-dialog-row">
        <DialogField label="导入起始日期"><input className="tl-dialog-input" type="date" value={from} disabled={busy}
          onChange={(e) => { setFrom(e.target.value); resetPreview(); }} /></DialogField>
        <DialogField label="导入结束日期"><input className="tl-dialog-input" type="date" value={through} min={from} disabled={busy}
          onChange={(e) => { setThrough(e.target.value); resetPreview(); }} /></DialogField>
      </div>
      {preview && <p role="status">找到 {preview.entries.length} 条固定安排。
        {preview.skipped > 0 && `跳过 ${preview.skipped} 条无占用时间或缺少数据的记录。`}
        {preview.entries.length > 0 && '已有的同一条外部记录会跳过。'}</p>}
    </>}
  </Dialog>;
}
