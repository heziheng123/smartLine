import { compareWorkspaceFields } from './workspaceHashCore';

self.onmessage = (event: MessageEvent<{
  id: number;
  lefts: Record<string, unknown>[];
  right: Record<string, unknown>;
  fields: string[];
}>) => {
  const { id, lefts, right, fields } = event.data;
  try {
    self.postMessage({ id, result: compareWorkspaceFields(lefts, right, fields) });
  } catch {
    // The caller falls back to a main-thread compare for this job only.
    self.postMessage({ id, result: undefined });
  }
};
