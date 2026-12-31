import { useEffect, useRef, useState } from 'react';
import type { Notebook } from './noteStore';
import type { NoteSearchHit } from './noteSearch.worker';

export function useNoteSearch(notebook: Notebook, ids: string[], query: string) {
  const worker = useRef<Worker>();
  const sequence = useRef(0);
  const [hits, setHits] = useState<NoteSearchHit[]>([]);
  const [indexing, setIndexing] = useState(false);
  const [missing, setMissing] = useState(0);
  const cached = useRef(new Set<string>());
  const search = useRef({ ids, query });
  search.current = { ids, query };
  const idsKey = ids.join('|');

  const refresh = () => {
    const request = ++sequence.current;
    worker.current?.postMessage({ type: 'search', request, ...search.current });
  };

  useEffect(() => {
    cached.current = new Set();
    const instance = new Worker(new URL('./noteSearch.worker.ts', import.meta.url), { type: 'module' });
    worker.current = instance;
    instance.onmessage = ({ data }) => {
      if (data.request === sequence.current) setHits(data.hits);
    };
    const stop = notebook.onContent((id, markdown) => {
      instance.postMessage({ type: 'index', id, markdown });
      cached.current.add(id);
      if (search.current.query) refresh();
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

  const hasQuery = Boolean(query.trim());
  useEffect(() => {
    if (!hasQuery) { setIndexing(false); return; }
    let cancelled = false;
    const queue = search.current.ids.filter(id => !cached.current.has(id));
    setIndexing(queue.length > 0);
    setMissing(0);
    void (async () => {
      let unavailable = 0;
      for (const id of queue) {
        if (cancelled) return;
        try {
          const markdown = await notebook.readForExport(id);
          if (cancelled) return;
          worker.current?.postMessage({ type: 'index', id, markdown });
          cached.current.add(id);
          refresh();
        } catch { unavailable++; }
      }
      if (!cancelled) { setIndexing(false); setMissing(unavailable); }
    })();
    return () => { cancelled = true; };
  }, [hasQuery, idsKey, notebook]);
  return { hits: hasQuery ? hits : [], indexing, missing };
}
