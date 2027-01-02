import { lazy, Suspense } from 'react';
import ViewErrorBoundary from '@/components/ViewErrorBoundary';

const WhiteboardWorkspace = lazy(() => {
  const baseUrl = import.meta.env.BASE_URL;
  Object.assign(window, {
    EXCALIDRAW_ASSET_PATH: import.meta.env.DEV
      ? `${baseUrl}node_modules/@excalidraw/excalidraw/dist/prod/`
      : `${baseUrl}excalidraw-assets/`,
  });
  return import('./WhiteboardWorkspace');
});

export default function WhiteboardEntry({ onCanvasChange }: { onCanvasChange?: (open: boolean) => void } = {}) {
  return (
    <ViewErrorBoundary viewName="白板">
      <Suspense fallback={<p role="status">正在加载白板工具…</p>}>
        <WhiteboardWorkspace onCanvasChange={onCanvasChange} />
      </Suspense>
    </ViewErrorBoundary>
  );
}
