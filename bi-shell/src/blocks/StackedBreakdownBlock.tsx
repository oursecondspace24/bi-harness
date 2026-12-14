import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { downloadRowsAsCsv, formatValue, formatWanAxis } from '../runtime/format';
import { EChartBox } from './EChartBox';

export function StackedBreakdownBlock({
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
  const seriesField = widget.series_field as string | undefined;
  const yField = widget.y_field as string | undefined;
  const chartMode = (widget.chart_mode as 'bar' | 'area' | 'percent_bar') || 'bar';
  const yFmt = (widget.y_format as 'raw' | 'wan') || 'raw';
  const showTotalInX = Boolean(widget.show_total_in_x);
  const totalUnit = String(widget.total_unit || '');
  const dlFilename = widget.download_filename as string | undefined;
  const footerNote = widget.footer_note as string | undefined;
  const detailFoldSummary = widget.collapsible_detail_summary as string | undefined;
  const vFields = (widget.value_fields as Array<{ field: string; name?: string }>) || [];

  const xValues = Array.from(new Set(rows.map((r) => String(r[xField] ?? ''))));
  const seriesNames = seriesField
    ? Array.from(new Set(rows.map((r) => String(r[seriesField] ?? '未知'))))
    : ((widget.value_fields as Array<{ field: string; name?: string }>) || []).map((f) => f.name || f.field);

  const matrix = new Map<string, Map<string, number | null>>();
  for (const x of xValues) matrix.set(x, new Map());

  if (seriesField && yField) {
    for (const r of rows) {
      const xv = String(r[xField] ?? '');
      const sv = String(r[seriesField] ?? '未知');
      const yv = r[yField] === null || r[yField] === undefined ? 0 : Number(r[yField]);
      matrix.get(xv)?.set(sv, (matrix.get(xv)?.get(sv) || 0) + yv);
    }
  } else {
    const vFields = (widget.value_fields as Array<{ field: string; name?: string }>) || [];
    for (const r of rows) {
      const xv = String(r[xField] ?? '');
      for (const vf of vFields) {
        const raw = r[vf.field];
        matrix.get(xv)?.set(vf.name || vf.field, raw === null || raw === undefined ? null : Number(raw));
      }
    }
  }

  const xLabels = showTotalInX
    ? xValues.map((x) => {
        const tot = Array.from(matrix.get(x)?.values() || []).reduce<number>((a, b) => a + (b ?? 0), 0);
        return `${x}\n${Math.round(tot).toLocaleString('zh-CN')}${totalUnit}`;
      })
    : xValues;

  const series: EChartsOption['series'] = seriesNames.map((sname, idx) => {
    const vals = xValues.map((x) => {
      const raw = matrix.get(x)?.get(sname);
      if (raw === null || raw === undefined) return null;
      if (chartMode === 'percent_bar') {
        const total = Array.from(matrix.get(x)?.values() || []).reduce<number>((a, b) => a + (b ?? 0), 0);
        return total > 0 ? Number(((raw / total) * 100).toFixed(2)) : 0;
      }
      return raw;
    });
    const customColors = Array.isArray(widget.colors) ? (widget.colors as string[]) : null;
    return {
      name: sname,
      type: chartMode === 'area' ? 'line' : 'bar',
      stack: 'total',
      areaStyle: chartMode === 'area' ? { opacity: 0.3 } : undefined,
      barMaxWidth: 38,
      itemStyle: { color: customColors?.[idx] || theme.palette[idx % theme.palette.length] },
      data: vals,
    };
  });

  const option: EChartsOption = {
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { top: 0, textStyle: { color: theme.tokens.textMuted, fontSize: 12 } },
    grid: { left: 12, right: 18, top: 38, bottom: showTotalInX ? 28 : 18, containLabel: true },
    xAxis: {
      type: 'category',
      data: xLabels,
      axisLabel: { color: theme.tokens.textMuted, hideOverlap: !showTotalInX },
      axisLine: { lineStyle: { color: theme.tokens.border } },
    },
    yAxis: {
      type: 'value',
      max: chartMode === 'percent_bar' ? 100 : undefined,
      axisLabel: {
        color: theme.tokens.textMuted,
        formatter:
          chartMode === 'percent_bar'
            ? '{value}%'
            : yFmt === 'wan'
              ? (v: number) => formatWanAxis(v)
              : undefined,
      },
      splitLine: { lineStyle: { color: theme.tokens.gridLine } },
    },
    series,
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', position: 'relative' }}>
      {dlFilename && (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="bih-dlb"
            onClick={() => downloadRowsAsCsv(dlFilename, data?.columns || [], rows)}
          >
            下载测算明细
          </button>
        </div>
      )}
      <EChartBox option={option} height={(widget.height as number) || 300} />
      {detailFoldSummary ? (
        <details className="bih-cfold" style={{ marginTop: '8px' }}>
          <summary>{detailFoldSummary}</summary>
          <div className="bih-cfold-body">
            {vFields.length > 0 && rows.length > 0 && (
              <div className="bih-table-wrap bih-table-wrap-navy" tabIndex={0} role="region" aria-label="逐月测算明细">
                <table className="bih-table bih-table-navy">
                  <thead>
                    <tr>
                      <th scope="col" style={{ textAlign: 'left' }}>月份</th>
                      {vFields.map((vf) => (
                        <th key={vf.field} scope="col" style={{ textAlign: 'right' }}>
                          {vf.name || vf.field}
                        </th>
                      ))}
                      <th scope="col" style={{ textAlign: 'right' }}>合计测算</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, rIdx) => {
                      const tot = vFields.reduce((acc, vf) => acc + (r[vf.field] == null ? 0 : Number(r[vf.field]) || 0), 0);
                      const lbl = String(r.m ?? r[xField] ?? '');
                      return (
                        <tr key={rIdx}>
                          <td style={{ textAlign: 'left', fontWeight: 700 }}>{lbl}</td>
                          {vFields.map((vf) => (
                            <td key={vf.field} style={{ textAlign: 'right' }} className="tabular">
                              {r[vf.field] == null ? '—' : formatValue(r[vf.field], 'currency')}
                            </td>
                          ))}
                          <td style={{ textAlign: 'right', fontWeight: 700 }} className="tabular">
                            {formatValue(tot, 'currency')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {footerNote && <div className="bih-widget-sub" style={{ marginTop: '10px' }}>{footerNote}</div>}
          </div>
        </details>
      ) : (
        footerNote && <div className="bih-widget-sub">{footerNote}</div>
      )}
    </div>
  );
}
