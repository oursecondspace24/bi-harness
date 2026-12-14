import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { EChartBox } from './EChartBox';

export function SegmentMatrixBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const rows = data?.rows || [];
  const labelField = String(widget.label_field || 'label');
  const xField = String(widget.x_field || 'x');
  const yField = String(widget.y_field || 'y');
  const sizeField = widget.size_field as string | undefined;
  const catField = widget.category_field as string | undefined;

  const categories = catField
    ? Array.from(new Set(rows.map((r) => String(r[catField] ?? '默认'))))
    : ['全部'];

  const maxSize = sizeField ? Math.max(...rows.map((r) => Math.abs(Number(r[sizeField] ?? 1))), 1) : 1;

  const series: EChartsOption['series'] = categories.map((cat, idx) => {
    const subset = catField ? rows.filter((r) => String(r[catField] ?? '默认') === cat) : rows;
    return {
      name: cat,
      type: 'scatter',
      itemStyle: { color: theme.palette[idx % theme.palette.length], opacity: 0.85 },
      symbolSize: (val: number[]) => {
        if (!sizeField) return 18;
        const ratio = Math.sqrt(Math.max(0.05, Math.abs(val[2] || 0) / maxSize));
        return Math.round(14 + ratio * 34);
      },
      label: {
        show: true,
        position: 'top',
        color: theme.tokens.text,
        fontSize: 11,
        formatter: (p: unknown) => {
          const item = p as { data?: unknown[] };
          return String(item.data?.[3] ?? '');
        },
      },
      data: subset.map((r) => [
        Number(r[xField] ?? 0),
        Number(r[yField] ?? 0),
        sizeField ? Number(r[sizeField] ?? 1) : 1,
        String(r[labelField] ?? ''),
      ]),
    };
  });

  const option: EChartsOption = {
    tooltip: { trigger: 'item' },
    legend: { top: 0, textStyle: { color: theme.tokens.textMuted } },
    grid: { left: 56, right: 24, top: 38, bottom: 42 },
    xAxis: {
      type: 'value',
      name: (widget.x_label as string) || xField,
      nameLocation: 'middle',
      nameGap: 24,
      axisLabel: { color: theme.tokens.textMuted },
      splitLine: { lineStyle: { color: theme.tokens.gridLine } },
    },
    yAxis: {
      type: 'value',
      name: (widget.y_label as string) || yField,
      axisLabel: { color: theme.tokens.textMuted },
      splitLine: { lineStyle: { color: theme.tokens.gridLine } },
    },
    series,
  };

  return <EChartBox option={option} height={(widget.height as number) || 310} />;
}
