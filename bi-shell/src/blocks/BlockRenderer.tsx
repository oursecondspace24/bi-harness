import { memo } from 'react';
import type { ThemePalette } from '../themes/tokens';
import type { CustomComponentSpec, WidgetQueryResult, WidgetSpec } from '../types';
import { KPIStripBlock } from './KPIStripBlock';
import { TrendDualAxisBlock } from './TrendDualAxisBlock';
import { StackedBreakdownBlock } from './StackedBreakdownBlock';
import { MetricFlowBlock } from './MetricFlowBlock';
import { HorizontalBarBlock } from './HorizontalBarBlock';
import { TreeMatrixTableBlock } from './TreeMatrixTableBlock';
import { FunnelConversionBlock } from './FunnelConversionBlock';
import { CohortHeatmapBlock } from './CohortHeatmapBlock';
import { SegmentMatrixBlock } from './SegmentMatrixBlock';
import { DistributionHistBlock } from './DistributionHistBlock';
import { ReconcileDiffCardBlock } from './ReconcileDiffCardBlock';
import { LineageGraphBlock } from './LineageGraphBlock';
import { DataTableBlock } from './DataTableBlock';
import { InsightMarkdownBlock } from './InsightMarkdownBlock';
import { EChartsCustomBlock } from './EChartsCustomBlock';
import { CustomComponentBlock } from './CustomComponentBlock';

interface BlockRendererProps {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  insights: Record<string, string>;
  theme: ThemePalette;
  customComponents?: Record<string, CustomComponentSpec>;
  studioMode?: boolean;
  isLockedTarget?: boolean;
  isLoading?: boolean;
  onRequestPatch?: (widget: WidgetSpec) => void;
}

export const BlockRenderer = memo(function BlockRenderer({
  widget,
  data,
  insights,
  theme,
  customComponents,
  studioMode = false,
  isLockedTarget = false,
  isLoading = false,
  onRequestPatch,
}: BlockRendererProps) {
  const span = Math.min(12, Math.max(1, Number(widget.span || 12)));

  const renderInner = () => {
    if (data?.error) {
      return (
        <div
          style={{
            padding: '14px',
            borderRadius: '8px',
            background: 'var(--bih-negative-bg)',
            color: 'var(--bih-negative)',
            fontSize: '13px',
          }}
        >
          查询异常：{data.error}
        </div>
      );
    }
    switch (widget.type) {
      case 'kpi_strip':
        return <KPIStripBlock widget={widget} data={data} theme={theme} />;
      case 'trend_dual_axis':
        return <TrendDualAxisBlock widget={widget} data={data} theme={theme} />;
      case 'stacked_breakdown':
        return <StackedBreakdownBlock widget={widget} data={data} theme={theme} />;
      case 'metric_flow':
        return <MetricFlowBlock widget={widget} data={data} />;
      case 'horizontal_bar':
        return <HorizontalBarBlock widget={widget} data={data} theme={theme} />;
      case 'tree_matrix_table':
        return <TreeMatrixTableBlock widget={widget} data={data} />;
      case 'funnel_conversion':
        return <FunnelConversionBlock widget={widget} data={data} theme={theme} />;
      case 'cohort_heatmap':
        return <CohortHeatmapBlock widget={widget} data={data} theme={theme} />;
      case 'segment_matrix':
        return <SegmentMatrixBlock widget={widget} data={data} theme={theme} />;
      case 'distribution_hist':
        return <DistributionHistBlock widget={widget} data={data} theme={theme} />;
      case 'reconcile_diff_card':
        return <ReconcileDiffCardBlock widget={widget} />;
      case 'lineage_graph':
        return <LineageGraphBlock widget={widget} data={data} />;
      case 'data_table':
        return <DataTableBlock widget={widget} data={data} />;
      case 'insight_markdown':
        return <InsightMarkdownBlock widget={widget} data={data} insights={insights} />;
      case 'echarts_custom':
        return <EChartsCustomBlock widget={widget} theme={theme} />;
      case 'custom_component':
        return <CustomComponentBlock widget={widget} data={data} theme={theme} customComponents={customComponents} />;
      default:
        return (
          <div style={{ color: 'var(--bih-text-muted)', fontSize: '13px' }}>不支持的预设板块类型：{widget.type}</div>
        );
    }
  };

  const isBare =
    Boolean(widget.bare) ||
    (widget.type === 'insight_markdown' && (!studioMode || widget.variant === 'banner' || widget.variant === 'subtle'));

  if (isBare) {
    return (
      <div
        className={
          `${isLockedTarget ? 'bih-bare-locked' : ''} ${isLoading ? 'bih-widget-loading' : ''}`.trim() || undefined
        }
        data-bih-loading={isLoading ? 'true' : undefined}
        style={{ gridColumn: `span ${span}`, position: 'relative', minWidth: 0 }}
      >
        {isLoading && <span className="bih-loading-badge">重算中…</span>}
        {studioMode && onRequestPatch && (
          <button
            type="button"
            className="bih-patch-btn bih-patch-float"
            onClick={() => onRequestPatch(widget)}
            title="锁定此组件进入 Scoped Patch 定点修改模式"
          >
            {isLockedTarget ? '● 定点锁定中' : '定点修改'}
          </button>
        )}
        {renderInner()}
      </div>
    );
  }

  return (
    <article
      className={`bih-widget-shell ${isLockedTarget ? 'is-locked-target' : ''} ${isLoading ? 'bih-widget-loading' : ''}`.trim()}
      data-bih-loading={isLoading ? 'true' : undefined}
      style={{ gridColumn: `span ${span}`, minWidth: 0, position: 'relative' }}
    >
      <div className="bih-widget-head">
        <div>
          <h3 className="bih-widget-title">{widget.title}</h3>
          {widget.subtitle &&
            !(widget.type === 'horizontal_bar' && Array.isArray(widget.tabs) && widget.tabs.length > 0) && (
              <div className="bih-widget-sub">{widget.subtitle}</div>
            )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          {isLoading && <span className="bih-loading-badge bih-loading-badge-inline">重算中…</span>}
          {widget.caliber_badge && <span className="bih-pill bih-pill-caliber">{widget.caliber_badge}</span>}
          {studioMode && widget.query?.view && (
            <span className="bih-pill bih-pill-neutral" style={{ fontSize: '11px' }}>
              {widget.query.view}
            </span>
          )}
          {studioMode && onRequestPatch && (
            <button
              type="button"
              className="bih-patch-btn"
              onClick={() => onRequestPatch(widget)}
              title="锁定此组件进入 Scoped Patch 定点修改模式"
            >
              {isLockedTarget ? '● 定点锁定中' : '定点修改'}
            </button>
          )}
        </div>
      </div>
      {renderInner()}
    </article>
  );
});
