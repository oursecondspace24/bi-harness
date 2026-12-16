import { useEffect, useMemo, useState } from 'react';
import { PageCanvas } from '../components/PageCanvas';
import { registerCustomThemes } from '../themes/tokens';
import type { CatalogData, MetricTreeData } from '../types';
import { applyFilters, clearCanvas, initCanvas, path, request, setCanvas, useCanvas, type CanvasSnapshot } from './canvasStore';
import { StudioHtml } from './StudioHtml';

type DisplaySnapshot = CanvasSnapshot & {
  metric_tree?: MetricTreeData | null;
  catalog?: Pick<CatalogData, 'components' | 'custom_themes'> | null;
};

// This window owns one document subscription. It never opens or switches a chat session.
export function BoardDisplay({ projectId, documentId }: { projectId: string; documentId: string }) {
  const { page, results, filters, notice } = useCanvas();
  const [metadata, setMetadata] = useState<Pick<DisplaySnapshot, 'catalog' | 'metric_tree'>>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const components = useMemo(
    () => Object.fromEntries((metadata?.catalog?.components || []).map((c) => [c.id, c])),
    [metadata?.catalog?.components],
  );
  useEffect(() => {
    document.title = `${page?.title || '看板'} — BI Harness Studio`;
  }, [page?.title]);

  useEffect(() => {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(projectId) || !/^[0-9a-f]{32}$/.test(documentId)) {
      setError('看板地址无效，请从主窗口重新打开。');
      return;
    }
    let current: AbortController | undefined;
    const load = async () => {
      current?.abort();
      current = new AbortController();
      const { signal } = current;
      setError('');
      try {
        const snapshot = await request<DisplaySnapshot>(
          `${path(projectId, documentId)}/canvas/display`,
          'GET',
          undefined,
          signal,
        );
        if (signal.aborted) return;
        if (snapshot.project_id !== projectId || snapshot.document_id !== documentId || !snapshot.page)
          throw Error('找不到该看板，请从主窗口重新打开。');
        const { catalog, metric_tree } = snapshot;
        if (catalog?.custom_themes) registerCustomThemes(catalog.custom_themes);
        setMetadata({ catalog, metric_tree });
        initCanvas(snapshot, load);
      } catch (e) {
        if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    return () => {
      current?.abort();
      clearCanvas();
    };
  }, [projectId, documentId, retry]);

  return (
    <main className="hs-board-display st-dashboard" aria-label="独立看板">
      {error || (!page && notice) ? (
        <div className="hs-display-status" role="alert">
          <strong>无法加载看板</strong>
          <span>{error || notice}</span>
          <button className="cdx-btn" onClick={() => setRetry((n) => n + 1)}>
            重试
          </button>
        </div>
      ) : page ? (
        <>
          {notice && (
            <div
              role="status"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '8px 14px',
                background: 'var(--ui-surface, #fff7ed)',
                borderBottom: '1px solid var(--ui-border, #fed7aa)',
                fontSize: '12.5px',
              }}
            >
              <span>{notice}</span>
              <span style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
                <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => setRetry((n) => n + 1)}>
                  刷新
                </button>
                <button
                  type="button"
                  className="cdx-btn cdx-btn-sm"
                  aria-label="关闭提示"
                  onClick={() => setCanvas({ notice: '' })}
                >
                  关闭
                </button>
              </span>
            </div>
          )}
          <StudioHtml visible readOnly>
            <PageCanvas
              page={page}
              widgetData={results}
              activeFilters={filters}
              onApplyFilters={applyFilters}
              metricTree={metadata?.metric_tree}
              customComponents={components}
            />
          </StudioHtml>
        </>
      ) : (
        <div className="hs-display-status" role="status">
          正在加载看板…
        </div>
      )}
    </main>
  );
}
