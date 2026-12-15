import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './themes/styles.css';
import { applyThemeToDocument, registerCustomThemes } from './themes/tokens';
import type { ExportPayload, GlobalFilterSpec, WidgetQueryResult } from './types';
import { PageCanvas } from './components/PageCanvas';
import { LineageGraphBlock } from './blocks/LineageGraphBlock';
import { HtmlRuntime } from './blocks/HtmlCard';
import { OfflineCards } from './runtime/offlineCards';
import { OfflineWasmEngine } from './runtime/wasmEngine';
import { diffFilterKeys, getWidgetFilterDependencies } from './runtime/queryCompiler';

declare global {
  interface Window {
    __BI_HARNESS_EXPORT__?: ExportPayload | null;
  }
}

function ExportReportApp() {
  const payload = window.__BI_HARNESS_EXPORT__;
  const cards = useMemo(() => (payload ? new OfflineCards(payload.page) : null), [payload]);
  const [page, showPage] = useState(payload?.page);
  const engineRef = useRef<OfflineWasmEngine | null>(null);
  const reqSeqRef = useRef(new Map<string, number>());
  const [activeFilters, setActiveFilters] = useState<Record<string, unknown>>(payload?.default_filters || {});
  const [widgetData, setWidgetData] = useState<Record<string, WidgetQueryResult>>(payload?.snapshots || {});
  const [loadingWidgetIds, setLoadingWidgetIds] = useState<Set<string>>(new Set());
  const [wasmReady, setWasmReady] = useState(false);
  const [wasmStatus, setWasmStatus] = useState<string | null>(null);
  const [wasmFailed, setWasmFailed] = useState(false);
  const [showLineage, setShowLineage] = useState(false);

  const allFilterIds = useMemo(() => {
    const ids = new Set<string>();
    for (const f of page?.global_filters || []) {
      if (f.id) ids.add(f.id);
    }
    for (const ctls of Object.values(page?.section_controls || {})) {
      for (const c of ctls || []) {
        if (c.id) ids.add(c.id);
      }
    }
    for (const w of page?.widgets || []) {
      if (w.type === 'input') ids.add(String(w.filter_id || w.id));
      if (w.type === 'control_bar' && Array.isArray(w.controls)) {
        for (const c of w.controls as GlobalFilterSpec[]) {
          if (c.id) ids.add(c.id);
        }
      }
    }
    return Array.from(ids);
  }, [page]);

  if (payload?.custom_theme) {
    registerCustomThemes([payload.custom_theme]);
  }

  useEffect(() => {
    if (!payload) return;
    if (payload.custom_theme) {
      registerCustomThemes([payload.custom_theme]);
    }
    applyThemeToDocument(payload.page.theme);
    document.title = payload.page.title || '经营指标专题看板';

    if (payload.mode === 'wasm') {
      const eng = new OfflineWasmEngine();
      engineRef.current = eng;
      void eng
        .init(payload)
        .then(() => {
          setWasmFailed(false);
          setWasmReady(true);
          setWasmStatus(null);
        })
        .catch(() => {
          setWasmFailed(true);
          setWasmReady(false);
          setWasmStatus('当前为静态快照展示');
        });
    }
  }, [payload]);

  if (!payload || !page || !cards) {
    return (
      <div className="bih-page-container">
        <div className="bih-section-card">未检测到内嵌导出数据。</div>
      </div>
    );
  }

  const handleApplyFilters = async (next: Record<string, unknown>) => {
    const changedKeys = diffFilterKeys(activeFilters, next);
    setActiveFilters(next);
    const eng = engineRef.current;
    if (payload.mode !== 'wasm' || !eng?.isReady() || changedKeys.size === 0) return;

    const tableSchemas = eng.getTableSchemas();
    const affected = (page.widgets || []).filter((w) => {
      if (!w.query || payload.snapshots?.[w.id]?.error?.startsWith('待重连')) return false;
      const deps = getWidgetFilterDependencies(w, allFilterIds, tableSchemas);
      for (const key of changedKeys) {
        if (deps.has(key)) return true;
      }
      return false;
    });
    if (affected.length === 0) return;

    // A second filter may only affect a subset. Do not abandon in-flight
    // calculations for widgets that are independent of the second change.
    const queue = affected.map((w) => {
      const seq = (reqSeqRef.current.get(w.id) || 0) + 1;
      reqSeqRef.current.set(w.id, seq);
      return { w, seq };
    });
    setLoadingWidgetIds((prev) => new Set([...prev, ...affected.map((w) => w.id)]));

    for (const { w, seq } of queue) {
      if (seq !== reqSeqRef.current.get(w.id)) continue;
      let res: WidgetQueryResult;
      try {
        res = await eng.queryWidget(w, next);
      } catch (err) {
        res = {
          widget_id: w.id,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (seq !== reqSeqRef.current.get(w.id)) continue;
      setWidgetData((prev) => ({ ...prev, [w.id]: res }));
      setLoadingWidgetIds((prev) => {
        const copy = new Set(prev);
        copy.delete(w.id);
        return copy;
      });
    }
  };

  return (
    <div data-engine-ready={wasmReady ? 'true' : 'false'}>
      <HtmlRuntime.Provider
        value={cards.runtime(engineRef.current, widgetData, activeFilters, handleApplyFilters, (updated, results) => {
          showPage(updated);
          setWidgetData((prev) => ({ ...prev, ...results }));
        })}
      >
        <PageCanvas
          page={page}
          widgetData={widgetData}
          activeFilters={activeFilters}
          onApplyFilters={(next) => void handleApplyFilters(next)}
          exportBanner={wasmStatus}
          filtersDisabled={payload.mode === 'snapshot' || !wasmReady}
          filtersDisabledReason={wasmFailed ? '当前为静态快照展示（请通过 HTTP 链接访问以启用实时筛选）' : undefined}
          metricTree={payload.metric_tree || null}
          customComponents={payload.custom_components}
          loadingWidgetIds={loadingWidgetIds}
        />
      </HtmlRuntime.Provider>

      {payload.lineage && (
        <div className="bih-page-container" style={{ paddingTop: 0 }}>
          <div className="bih-section-card">
            <div className="bih-section-header">
              <div className="bih-section-title-group">
                <span className="bih-section-num">血缘</span>
                <h2 className="bih-section-heading">指标与视图可追溯血缘图谱</h2>
              </div>
              <button type="button" className="bih-btn" onClick={() => setShowLineage((s) => !s)}>
                {showLineage ? '收起血缘图' : '展开血缘图'}
              </button>
            </div>
            {showLineage && (
              <LineageGraphBlock
                widget={{ id: '__lineage__', type: 'lineage_graph', title: '血缘图谱' }}
                data={{ widget_id: '__lineage__', kind: 'lineage', lineage: payload.lineage }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ExportReportApp />
  </StrictMode>,
);
