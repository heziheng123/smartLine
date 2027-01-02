import { Children, createElement, isValidElement, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Parent, Root } from 'mdast';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import type * as Y from 'yjs';
import { wikiLinks } from './wikiLinks';
import { attachmentFromPath } from './attachments';
import NoteAttachmentView from './NoteAttachmentView';
const NoteDiagram = lazy(() => import('./NoteDiagram'));

function remarkWikiLinks() {
  return (tree: Root) => {
    function walk(parent: Parent) {
      for (let index = 0; index < parent.children.length; index++) {
        const node = parent.children[index];
        if (node.type === 'blockquote') {
          const first = node.children[0];
          const text = first?.type === 'paragraph' ? first.children[0] : undefined;
          const marker = text?.type === 'text' ? /^\[!([\w-]+)\](?:[+-])?[^\S\n]*(.*)(?:\n|$)/.exec(text.value) : undefined;
          if (marker && text?.type === 'text') {
            node.data = { hProperties: { 'data-callout': marker[1].toLowerCase(), 'data-callout-title': marker[2] || marker[1] } };
            text.value = text.value.slice(marker[0].length);
          }
        }
        if (node.type === 'link' || node.type === 'linkReference') continue;
        if (node.type === 'text') {
          const matches = Array.from(node.value.matchAll(wikiLinks));
          if (!matches.length) continue;
          const children: Parent['children'] = [];
          let offset = 0;
          for (const match of matches) {
            if (match.index > offset) children.push({ type: 'text', value: node.value.slice(offset, match.index) });
            children.push({
              type: 'link', url: '#note=' + encodeURIComponent(match[1].trim()),
              children: [{ type: 'text', value: match[2] || match[1] }],
            });
            offset = match.index + match[0].length;
          }
          if (offset < node.value.length) children.push({ type: 'text', value: node.value.slice(offset) });
          parent.children.splice(index, 1, ...children);
          index += children.length - 1;
        } else if ('children' in node) {
          walk(node);
        }
      }
    }
    walk(tree);
  };
}

export default function NoteReadingView({ value, followLink, owner, target }: {
  value: Y.Text;
  followLink: (name: string) => void;
  owner?: string;
  target?: { offset: number };
}) {
  const [source, setSource] = useState(() => value.toString());
  const [copyMessage, setCopyMessage] = useState('');
  const article = useRef<HTMLElement>(null);
  const openLink = useRef(followLink);
  openLink.current = followLink;
  useEffect(() => {
    if (target) article.current?.querySelector(`[data-offset="${target.offset}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [target, source]);
  useEffect(() => {
    let timer = 0;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setSource(value.toString()), 100);
    };
    value.observe(refresh);
    refresh();
    return () => { value.unobserve(refresh); window.clearTimeout(timer); };
  }, [value]);
  const components = useMemo<Components>(() => ({
          ...Object.fromEntries(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(tag => [tag, ({ node, children }: {
            node?: { position?: { start: { offset?: number } } }; children?: React.ReactNode;
          }) => createElement(tag, { 'data-offset': node?.position?.start.offset }, children)])),
          pre({ node, children }) {
            const code = node?.children.find(child => child.type === 'element' && child.tagName === 'code');
            const text = code?.type === 'element' ? code.children.map(child => child.type === 'text' ? child.value : '').join('') : '';
            if (code?.type === 'element' && Array.isArray(code.properties.className) && code.properties.className.includes('language-mermaid')) {
              return <Suspense fallback={<p className="notes-muted">正在加载图表工具…</p>}><NoteDiagram code={text} /></Suspense>;
            }
            return <div className="notes-code-preview"><button type="button" onClick={() => void navigator.clipboard.writeText(text).then(
              () => setCopyMessage('已复制代码。'), () => setCopyMessage('复制失败。'))}>复制代码</button><pre>{children}</pre></div>;
          },
          input(props) {
            if (props.type === 'checkbox') {
              return <input type="checkbox" checked={Boolean(props.checked)} readOnly className="notes-task-widget" aria-label={props.checked ? '未完成待办' : '已完成待办'} />;
            }
            return <input {...props} />;
          },
          li({ node, children, className }) {
            const hasCheckedBox = node?.children.some(child => child.type === 'element' && (
              child.tagName === 'input' && child.properties.checked === true
              || child.tagName === 'p' && child.children.some(inline => inline.type === 'element'
                && inline.tagName === 'input' && inline.properties.checked === true)
            ));
            return <li className={className} data-task-completed={hasCheckedBox || undefined}>
              {hasCheckedBox ? Children.toArray(children).map((child, index) => {
                // Nested lists keep their own completion state.
                if (isValidElement(child) && ['input', 'p', 'ul', 'ol', 'pre', 'blockquote', 'div', 'hr', 'table'].includes(String(child.type))) return child;
                return <span key={index} className="notes-task-completed">{child}</span>;
              }) : children}
            </li>;
          },
          a({ href, children }) {
            if (href && attachmentFromPath(href)) return <NoteAttachmentView path={href} owner={owner} label={typeof children === 'string' ? children : '下载附件'} />;
            const noteLink = href?.startsWith('#note=') ? href.slice(6)
              : href?.startsWith('#') || href && !/^(?:[a-z]+:|\/\/)/i.test(href) && /\.md(?:#|$)/i.test(href) ? href : undefined;
            if (noteLink !== undefined) {
              return <button className="notes-wiki-link" type="button" onClick={() => {
                try { openLink.current(decodeURIComponent(noteLink)); } catch { openLink.current(noteLink); }
              }}>{children}</button>;
            }
            return <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noreferrer">{children}</a>;
          },
          img({ src, alt, title }) {
            if (src && attachmentFromPath(src)) return <NoteAttachmentView path={src} owner={owner} image label={alt ?? '附件图片'} />;
            return <img src={src} alt={alt ?? ''} title={title} loading="lazy" decoding="async" referrerPolicy="no-referrer" />;
          },
  }), [owner]);
  const content = useMemo(() => <ReactMarkdown
    remarkPlugins={[remarkGfm, remarkMath, remarkWikiLinks]} rehypePlugins={[[rehypeKatex, { trust: false }]]}
    skipHtml components={components}>{source}</ReactMarkdown>, [source, components]);
  return <article className="notes-reading" aria-label="Markdown 阅读" ref={article}>
    {source.trim() ? (
      content
    ) : <p className="notes-muted">这篇笔记还没有正文。</p>}
    {copyMessage && <span role="status">{copyMessage}</span>}
  </article>;
}
