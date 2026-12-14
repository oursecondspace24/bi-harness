import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { EChartBox } from './EChartBox';

export function CohortHeatmapBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const rows = data?.rows || [];
  const rowField = String(widget.row_field || 'cohort_month');
  const colField = String(widget.col_field || 'period_idx');
  const valField = String(widget.value_field || 'retention_rate');

  const yCats = Array.from(new Set(rows.map((r) => String(r[rowField] ?? ''))));
  const xCats = Array.from(new Set(rows.map((r) => String(r[colField] ?? ''))));
  const points = rows.map((r) => [
    xCats.indexOf(String(r[colField] ?? '')),
    yCats.indexOf(String(r[rowField] ?? '')),
    Number(r[valField] ?? 0),
  ]);
  const vals = points.map((p) => p[2]);
  const maxVal = vals.length ? Math.max(...vals) : 100;

  const option: EChartsOption = {
    tooltip: { position: 'top' },
    grid: { left: 80, right: 24, top: 18, bottom: 48 },
    xAxis: { type: 'category', data: xCats, axisLabel: { color: theme.tokens.textMuted } },
    yAxis: { type: 'category', data: yCats, inverse: true, axisLabel: { color: theme.tokens.textMuted } },
    visualMap: {
      min: 0,
      max: maxVal || 100,
      calculable: true,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      inRange: {
        color: [theme.tokens.surfaceMuted, theme.palette[1], theme.palette[0]],
      },
      textStyle: { color: theme.tokens.textMuted },
    },
    series: [
      {
        type: 'heatmap',
        data: points,
        label: { show: true, fontSize: 11 },
      },
    ],
  };

  return <EChartBox option={option} height={(widget.height as number) || 320} />;
}
