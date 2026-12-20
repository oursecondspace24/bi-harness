import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { apiFetch } from '../platform/bridge';
import { path } from './canvasStore';

const ImageEditor = lazy(async () => {
  const [component] = await Promise.all([
    import('@crackrammer/prism-design-image-editor'),
    import('@crackrammer/prism-design-image-editor/styles.css'),
  ]);
  return { default: component.ImageEditor };
});
const PDFViewer = lazy(async () => {
  const [component, worker] = await Promise.all([
    import('@crackrammer/prism-design-pdf-viewer'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
    import('@crackrammer/prism-design-pdf-viewer/styles.css'),
  ]);
  return {
    default: ({ src }: { src: Blob }) => <component.PDFViewer src={src} height="100%" workerSrc={worker.default} />,
  };
});

export class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div role="alert" className="st-empty">
        预览组件加载失败，请重新打开文件。
      </div>
    ) : (
      this.props.children
    );
  }
}

export function LocalPreview({ projectId, filePath, size }: { projectId: string; filePath: string; size?: number }) {
  const [blob, setBlob] = useState<Blob>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const pdf = /\.pdf$/i.test(filePath);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setBlob(undefined);
    const max = 64 * 1024 * 1024;
    const tooLarge = '文件超过 64 MB，请使用本地应用打开';
    void (async () => {
      if (size && size > max) throw new Error(tooLarge);
      const res = await apiFetch(path(projectId) + '/files/raw?' + new URLSearchParams({ path: filePath }), {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('无法读取文件，请检查文件是否存在');
      if (Number(res.headers.get('content-length')) > max) {
        await res.body?.cancel();
        throw new Error(tooLarge);
      }
      const result = await res.blob();
      if (result.size > max) throw new Error(tooLarge);
      if (!controller.signal.aborted) setBlob(result);
    })().catch((e) => {
      if (!controller.signal.aborted) setError(String(e.message || e));
    });
    return () => controller.abort();
  }, [projectId, filePath, size, retry]);

  return (
    <section className="local-preview ide-tab-pad">
      <header className="sample-tools">
        <strong>{filePath}</strong>
        <small>
          {pdf ? 'PDF' : '图片'} · 只读
          {blob && ' · ' + (blob.size / 1024 / 1024).toFixed(2) + ' MB'}
        </small>
      </header>
      {error ? (
        <div role="alert">
          {error}{' '}
          <button type="button" className="bih-btn" onClick={() => setRetry((r) => r + 1)}>
            重试
          </button>
        </div>
      ) : !blob ? (
        <div role="status">正在读取文件…</div>
      ) : (
        <PreviewBoundary>
          <Suspense fallback={<div role="status">正在加载预览…</div>}>
            {pdf ? <PDFViewer src={blob} /> : <ImageEditor src={blob} readOnly />}
          </Suspense>
        </PreviewBoundary>
      )}
    </section>
  );
}
