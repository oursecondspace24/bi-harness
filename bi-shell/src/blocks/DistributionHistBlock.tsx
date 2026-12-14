import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { EChartBox } from './EChartBox';

export function DistributionHistBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const rows = data?.rows || [];
  const bucketField = String(widget.bucket_field || 'bucket');
  const countField = String(widget.count_field || 'count');
  const percentiles = (widget.percentiles as Record<string, number>) || {};

  const option: EChartsOption = {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    grid: { left: 50, right: 20, top: 24, bottom: 36 },
    xAxis: {
      type: 'category',
      data: rows.map((r) => String(r[bucketField] ?? '')),
      axisLabel: { color: theme.tokens.textMuted },
      axisLine: { lineStyle: { color: theme.tokens.border } },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: theme.tokens.textMuted },
      splitLine: { lineStyle: { color: theme.tokens.gridLine } },
    },
    series: [
      {
        type: 'bar',
        barCategoryGap: '14%',
        itemStyle: { color: theme.palette[0], borderRadius: [4, 4, 0, 0] },
        data: rows.map((r) => Number(r[countField] ?? 0)),
      },
    ],
  };

  return (
    <div>
      {Object.keys(percentiles).length > 0 && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
          {Object.entries(percentiles).map(([k, v]) => (
            <span key={k} className="bih-pill bih-pill-neutral tabular">
              {k}: {Number(v).toLocaleString('zh-CN')}
            </span>
          ))}
        </div>
      )}
      <EChartBox option={option} height={(widget.height as number) || 280} />
    </div>
  );
}
