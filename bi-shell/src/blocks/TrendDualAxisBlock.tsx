import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { downloadRowsAsCsv, formatValue, formatWanAxis, interpolateRowTemplate } from '../runtime/format';
import { escapeHtml } from '../runtime/sanitize';
import { EChartBox } from './EChartBox';

type YAxisFormat = 'raw' | 'wan' | 'percent' | 'currency' | 'number';
type ValueFmt = 'currency' | 'percent' | 'number' | 'integer' | 'decimal' | 'wan';

interface SeriesDef {
  field: string;
  name?: string;
  chart_type?: 'bar' | 'line';
  area?: boolean;
  color_idx?: number;
  value_format?: ValueFmt;
}

function axisFormatterFor(fmt: YAxisFormat): ((v: number) => string) | undefined {
  if (fmt === 'wan') return (v: number) => formatWanAxis(v);
  if (fmt === 'percent') return (v: number) => `${Number.isInteger(v) ? v : v.toFixed(1)}%`;
  if (fmt === 'currency') {
    return (v: number) => (Math.abs(v) >= 1e4 ? `¥${formatWanAxis(v)}` : `¥${Math.round(v).toLocaleString('zh-CN')}`);
  }
  if (fmt === 'number') {
    return (v: number) => v.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  }
  return undefined;
}

function inferTooltipFormat(yFmt: YAxisFormat, explicit?: ValueFmt): ValueFmt {
  if (explicit) return explicit;
  if (yFmt === 'percent') return 'percent';
  if (yFmt === 'currency' || yFmt === 'wan') return 'currency';
  return 'number';
}

export function TrendDualAxisBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const rows = data?.rows || [];
  const xField = String(widget.x_field || '');
  const leftSeries = (widget.left_series as SeriesDef[]) || [];
  const rightSeries = (widget.right_series as SeriesDef[]) || [];
  const leftYFmt = ((widget.left_y_format as YAxisFormat) || 'raw') as YAxisFormat;
  const rightYFmt = ((widget.right_y_format as YAxisFormat) || 'raw') as YAxisFormat;
  const showBarLabels = Boolean(widget.show_bar_labels);
  const headlineTpl = widget.headline_template as string | undefined;
  const footerTpl = widget.footer_template as string | undefined;
  const dlFilename = widget.download_filename as string | undefined;

  const xData = rows.map((r) => String(r[xField] ?? ''));
  const seriesFormatByName: Record<string, ValueFmt> = {};

  const series: EChartsOption['series'] = [];
  leftSeries.forEach((s, idx) => {
    const isLine = s.chart_type === 'line';
    const col = theme.palette[(s.color_idx ?? idx) % theme.palette.length];
    const sName = s.name || s.field;
    const sFmt = inferTooltipFormat(leftYFmt, s.value_format);
    seriesFormatByName[sName] = sFmt;
    series.push({
      name: sName,
      type: isLine ? 'line' : 'bar',
      yAxisIndex: 0,
      smooth: isLine,
      barMaxWidth: 32,
      areaStyle: isLine && s.area ? { opacity: 0.16, color: col } : undefined,
      itemStyle: { color: col, borderRadius: isLine ? 0 : [4, 4, 0, 0] },
      label:
        !isLine && showBarLabels
          ? {
              show: true,
              position: 'top',
              formatter: (p: unknown) => {
                const v = Number((p as { value?: number }).value ?? 0);
                if (sFmt === 'percent') return v > 0 ? formatValue(v, 'percent') : '';
                return v > 0 ? String(Math.round(v)) : '';
              },
            }
          : undefined,
      data: rows.map((r) => {
        const v = r[s.field];
        return v === null || v === undefined ? null : Number(v);
      }),
    });
  });

  rightSeries.forEach((s, idx) => {
    const isBar = s.chart_type === 'bar';
    const col = theme.palette[(s.color_idx ?? leftSeries.length + idx) % theme.palette.length];
    const sName = s.name || s.field;
    seriesFormatByName[sName] = inferTooltipFormat(rightYFmt, s.value_format);
    series.push({
      name: sName,
      type: isBar ? 'bar' : 'line',
      yAxisIndex: 1,
      smooth: !isBar,
      symbolSize: 6,
      lineStyle: { width: 2.2 },
      itemStyle: { color: col },
      data: rows.map((r) => {
        const v = r[s.field];
        return v === null || v === undefined ? null : Number(v);
      }),
    });
  });

  // ECharts ties markLine to a series. Attach once per axis, not per metric.
  const references = (widget.reference_lines || []) as Array<{ axis?: string; value: number; label?: string }>;
  for (const axis of ['left', 'right']) {
    const first = axis === 'left' ? (leftSeries.length ? series[0] : null) : series[leftSeries.length];
    const data = references
      .filter((v) => (v.axis || 'left') === axis && Number.isFinite(v.value))
      .map((v) => ({ name: v.label || '', yAxis: v.value }));
    if (first && data.length)
      Object.assign(first, {
        markLine: { symbol: 'none', silent: true, label: { formatter: '{b} {c}', position: 'insideEndTop' }, data },
      });
  }

  const yAxes: EChartsOption['yAxis'] = [
    {
      type: 'value',
      name: (widget.left_axis_name as string) || undefined,
      splitNumber: 4,
      nameTextStyle: { color: theme.tokens.textMuted, fontSize: 11 },
      axisLabel: {
        color: theme.tokens.textMuted,
        formatter: axisFormatterFor(leftYFmt),
      },
      splitLine: { lineStyle: { color: theme.tokens.gridLine } },
    },
  ];

  if (rightSeries.length > 0) {
    (yAxes as Array<Record<string, unknown>>).push({
      type: 'value',
      name: (widget.right_axis_name as string) || undefined,
      splitNumber: 4,
      nameTextStyle: { color: theme.tokens.textMuted, fontSize: 11 },
      axisLabel: {
        color: theme.tokens.textMuted,
        formatter: axisFormatterFor(rightYFmt),
      },
      splitLine: { show: false },
    });
  }

  const hasAxisTitles = Boolean(widget.left_axis_name || widget.right_axis_name);
  const option: EChartsOption = {
    tooltip: {
      trigger: 'axis',
      formatter: (params: unknown) => {
        const list = Array.isArray(params) ? params : [params];
        if (list.length === 0) return '';
        const header = escapeHtml(
          (list[0] as { axisValueLabel?: unknown; name?: unknown })?.axisValueLabel ??
            (list[0] as { name?: unknown })?.name ??
            '',
        );
        const lines = [header];
        for (const item of list as Array<{ marker?: string; seriesName?: string; value?: unknown }>) {
          const sName = String(item.seriesName || '');
          const fmt = seriesFormatByName[sName] || 'number';
          const formatted = item.value === null || item.value === undefined ? '—' : formatValue(item.value, fmt);
          lines.push(`${item.marker || ''}${escapeHtml(sName)}：<b>${escapeHtml(formatted)}</b>`);
        }
        return lines.join('<br/>');
      },
    },
    legend: { top: 0, textStyle: { color: theme.tokens.textMuted, fontSize: 12 } },
    grid: { left: 12, right: 14, top: hasAxisTitles ? 50 : 38, bottom: 18, containLabel: true },
    xAxis: {
      type: 'category',
      data: xData,
      axisLabel: { color: theme.tokens.textMuted, hideOverlap: true },
      axisLine: { lineStyle: { color: theme.tokens.border } },
    },
    yAxis: yAxes,
    series,
  };

  const firstRow = rows[0];
  const headline = headlineTpl ? interpolateRowTemplate(headlineTpl, firstRow) : null;
  const footer = footerTpl ? interpolateRowTemplate(footerTpl, firstRow) : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      {(headline || dlFilename) && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          {headline ? (
            <div className="tabular" style={{ fontSize: '22px', fontWeight: 800, color: 'var(--bih-text)' }}>
              {headline}
            </div>
          ) : (
            <span />
          )}
          {dlFilename && (
            <button
              type="button"
              className="bih-dlb"
              onClick={() => downloadRowsAsCsv(dlFilename, data?.columns || [], rows)}
            >
              下载明细
            </button>
          )}
        </div>
      )}
      <EChartBox option={option} height={(widget.height as number) || 300} />
      {footer && <div className="bih-widget-sub">{footer}</div>}
    </div>
  );
}
