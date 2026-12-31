import { useEffect, useMemo, useState } from 'react';
import { diffLines } from 'diff';
import type * as Y from 'yjs';
import { restoreVersion, saveVersion, type NoteVersion } from './noteVersions';

export default function NoteVersionsPanel({ value, close }: { value: Y.Text; close: () => void }) {
  const versions = value.doc?.getMap<NoteVersion>('versions');
  const [entries, setEntries] = useState<NoteVersion[]>([]);
  const [selected, setSelected] = useState<string>();
  const [message, setMessage] = useState('');
  const [current, setCurrent] = useState(() => value.toString());
  useEffect(() => {
    const refresh = () => setEntries(Array.from(versions?.values() ?? []).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)));
    const update = () => setCurrent(value.toString());
    versions?.observe(refresh);
    value.observe(update);
    refresh();
    return () => { versions?.unobserve(refresh); value.unobserve(update); };
  }, [versions, value]);
  const version = entries.find(entry => entry.id === selected) ?? entries[0];
  const changes = useMemo(() => version && diffLines(version.markdown, current, { timeout: 150 }), [version, current]);
  return <div className="notes-panel notes-history" role="region" aria-label="版本历史">
    <header><strong>版本历史</strong><button type="button" onClick={() => saveVersion(value)}>保存当前版本</button><button type="button" onClick={close}>关闭</button></header>
    {version ? <>
      <select aria-label="选择历史版本" value={version.id} onChange={event => { setSelected(event.target.value); setMessage(''); }}>
        {entries.map(entry => <option key={entry.id} value={entry.id}>{new Date(entry.at).toLocaleString('zh-CN')}</option>)}
      </select>
      <div className="notes-history-diff" aria-label="版本差异">{changes?.map((part, index) =>
        <pre key={index} data-change={part.added ? '+' : part.removed ? '-' : undefined}>{part.value}</pre>)
        ?? <pre>{version.markdown}</pre>}</div>
      <div className="notes-history-actions">
        <button type="button" onClick={() => void navigator.clipboard.writeText(version.markdown).then(
          () => setMessage('已复制旧版本。'), () => setMessage('复制失败，可以选中差异中的文字。'))}>复制旧版本</button>
        <button type="button" disabled={version.markdown === current} onClick={() => {
          setMessage(restoreVersion(value, version) ? '已恢复。恢复前的正文已保存为版本。' : '当前正文超过版本容量，请先导出 Markdown。');
        }}>恢复此版本</button>
      </div>
    </> : <p className="notes-muted">编辑正文后会自动生成版本。</p>}
    {message && <p role="status">{message}</p>}
  </div>;
}
