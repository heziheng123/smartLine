import { useEffect, useRef, useState } from 'react';
import type { Notebook } from './noteStore';
import type { NoteExcerpt, NoteSearchHit } from './noteSearch.worker';

export function useNoteSearch(notebook: Notebook, ids: string[], query: string, options?: { excerpts?: boolean }) {
  const wantExcerpts = Boolean(options?.excerpts);
  const worker = useRef<Worker>();
  const sequence = useRef(0);
  const excerptSequence = useRef(0);
  const [hits, setHits] = useState<NoteSearchHit[]>([]);
  const [excerpts, setExcerpts] = useState<Record<string, NoteExcerpt>>({});
  const [indexing, setIndexing] = useState(false);
  const [excerptsPending, setExcerptsPending] = useState(false);
  const [missing, setMissing] = useState(0);
  const cached = useRef(new Set<string>());
  const search = useRef({ ids, query });
  search.current = { ids, query };
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const excerptsRef = useRef(wantExcerpts);
  excerptsRef.current = wantExcerpts;
  const idsKey = ids.join('|');

  const refresh = () => {
    const request = ++sequence.current;
    worker.current?.postMessage({ type: 'search', request, ...search.current });
  };
  const requestExcerpts = () => {
    if (!excerptsRef.current || !worker.current) return;
    const request = ++excerptSequence.current;
    worker.current.postMessage({ type: 'excerpts', ids: idsRef.current, request });
  };

  useEffect(() => {
    cached.current = new Set();
    const instance = new Worker(new URL('./noteSearch.worker.ts', import.meta.url), { type: 'module' });
    worker.current = instance;
    instance.onmessage = ({ data }) => {
      if (data && data.type === 'excerpts') {
        if (data.request !== excerptSequence.current) return;
        const items = data.items as NoteExcerpt[];
        setExcerpts(current => {
          const next = { ...current };
          for (const item of items) next[item.id] = item;
          return next;
        });
        return;
      }
      if (data.request === sequence.current) setHits(data.hits);
    };
    const stop = notebook.onContent((id, markdown) => {
      instance.postMessage({ type: 'index', id, markdown });
      cached.current.add(id);
      if (search.current.query) refresh();
      if (excerptsRef.current) requestExcerpts();
    });
    return () => {
      stop();
      instance.terminate();
      worker.current = undefined;
    };
  }, [notebook]);

  useEffect(() => {
    refresh();
  }, [query, idsKey]);

  useEffect(() => {
    if (wantExcerpts) requestExcerpts();
  }, [wantExcerpts, idsKey]);

  const hasQuery = Boolean(query.trim());
  useEffect(() => {
    if (!hasQuery && !wantExcerpts) {
      setIndexing(false);
      setExcerptsPending(false);
      return;
    }
    let cancelled = false;
    const queue = search.current.ids.filter(id => !cached.current.has(id));
    setIndexing(hasQuery && queue.length > 0);
    setExcerptsPending(wantExcerpts && queue.length > 0);
    if (hasQuery) setMissing(0);
    if (!queue.length) {
      if (wantExcerpts) requestExcerpts();
      return;
    }
    void (async () => {
      let unavailable = 0;
      for (const id of queue) {
        if (cancelled) return;
        try {
          const markdown = await notebook.readForExport(id);
          if (cancelled) return;
          worker.current?.postMessage({ type: 'index', id, markdown });
          cached.current.add(id);
          if (search.current.query) refresh();
          if (excerptsRef.current) requestExcerpts();
        } catch { unavailable++; }
      }
      if (!cancelled) {
        setIndexing(false);
        setExcerptsPending(false);
        if (hasQuery) setMissing(unavailable);
      }
    })();
    return () => { cancelled = true; };
  }, [hasQuery, wantExcerpts, idsKey, notebook]);

  return { hits: hasQuery ? hits : [], indexing, missing, excerpts: wantExcerpts ? excerpts : {}, excerptsPending };
}
