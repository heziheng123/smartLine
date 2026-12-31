import { useEffect, useState } from 'react';
import { attachmentFromPath, readAttachment } from './attachments';

export default function NoteAttachmentView({ path, label, owner, image = false }: {
  path: string; label: string; owner?: string; image?: boolean;
}) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const asset = attachmentFromPath(path);
  useEffect(() => {
    let active = true;
    let current = '';
    setError(false);
    setUrl('');
    void readAttachment(owner, path).then(blob => {
      if (active) { current = URL.createObjectURL(blob); setUrl(current); }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; if (current) URL.revokeObjectURL(current); };
  }, [path, owner, retry]);
  if (error) return <button type="button" className="notes-wiki-link" onClick={() => setRetry(retry + 1)}>{label} · 重新获取</button>;
  if (!url) return <span className="notes-muted">{label} · 加载中</span>;
  if (image && asset?.type) return <img src={url} alt={label} loading="lazy" decoding="async" />;
  return <a href={url} download={label}>{label}</a>;
}
