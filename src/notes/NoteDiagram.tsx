import { useState } from 'react';
import DOMPurify from 'dompurify';

export default function NoteDiagram({ code }: { code: string }) {
  const [svg, setSvg] = useState('');
  const [message, setMessage] = useState('');
  async function render() {
    setMessage('正在生成图表…');
    try {
      const { default: mermaid } = await import('mermaid');
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 30_000 });
      const result = await mermaid.render('note-' + crypto.randomUUID(), code);
      setSvg(DOMPurify.sanitize(result.svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['foreignObject', 'a', 'image'] }));
      setMessage('');
    } catch { setMessage('图表语法无效，请检查 Mermaid 源码。'); }
  }
  return svg ? <div className="notes-diagram" dangerouslySetInnerHTML={{ __html: svg }} />
    : <div className="notes-diagram"><button type="button" onClick={() => void render()} disabled={message === '正在生成图表…'}>渲染 Mermaid 图表</button>{message && <span role="status">{message}</span>}</div>;
}
