import { useMemo, useState } from 'react';
import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { formatValue, formatWanAxis } from '../runtime/format';
import { escapeHtml } from '../runtime/sanitize';
import { EChartBox } from './EChartBox';

interface HorizontalTabSpec {
  id: string;
  label: string;
  title?: string | null;
  subtitle?: string | null;
  label_mode?: 'percent' | 'wan' | 'currency' | 'number' | null;
  value_mode?: 'additive' | 'rate' | null;
}

export function HorizontalBarBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const tabs = (widget.tabs as HorizontalTabSpec[]) || [];
  const tabField = widget.tab_field as string | undefined;
  const [activeTabId, setActiveTabId] = useState<string>(tabs[0]?.id || '');

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0];
  const labelField = String(widget.label_field || 'label');
  const fullLabelField = (widget.full_label_field as string | undefined) || labelField;
  const valueField = String(widget.value_field || 'val');
  const valueMode = (activeTab?.value_mode || (widget.value_mode as string) || 'additive') as 'additive' | 'rate';
  const valueFormat = (widget.value_format as 'currency' | 'percent' | 'number' | 'wan' | 'integer' | undefined) || (valueMode === 'rate' ? 'percent' : 'currency');
  const labelMode = (activeTab?.label_mode || (widget.label_mode as string) || 'percent') as
    | 'percent'
    | 'wan'
    | 'currency'
    | 'number';
  const sortDesc = widget.sort_desc !== false;
  const maxItems = widget.max_items ? Number(widget.max_items) : null;

  const items = useMemo(() => {
    const raw = data?.rows || [];
    const scoped = tabField && activeTab ? raw.filter((r) => String(r[tabField] ?? '') === activeTab.id) : raw;
    let mapped = scoped
      .map((r) => ({
        lbl: String(r[labelField] ?? '—'),
        full: String(r[fullLabelField] ?? r[labelField] ?? '—'),
        val: Number(r[valueField] ?? 0),
      }))
      .filter((x) => !Number.isNaN(x.val) && (valueMode === 'rate' ? x.val >= 0 : x.val > 0));
    if (sortDesc) {
      mapped = mapped.sort((a, b) => b.val - a.val);
    }
    if (maxItems && mapped.length > maxItems) {
      mapped = mapped.slice(0, maxItems);
    }
    // ECharts horizontal category axis draws index 0 at bottom -> reverse so largest sits at top
    return [...mapped].reverse();
  }, [data?.rows, tabField, activeTab, labelField, fullLabelField, valueField, valueMode, sortDesc, maxItems]);

  const total = useMemo(() => items.reduce((acc, it) => acc + it.val, 0) || 1, [items]);

  const option: EChartsOption = {
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const arr = Array.isArray(params) ? params : [params];
        const first = arr[0] as { dataIndex?: number } | undefined;
        const it = first?.dataIndex !== undefined ? items[first.dataIndex] : undefined;
        if (!it) return '';
        if (valueMode === 'rate') {
          return `${escapeHtml(it.full)}<br/><b>${escapeHtml(formatValue(it.val, valueFormat))}</b>`;
        }
        const pctStr = `${((it.val / total) * 100).toFixed(1)}%`;
        return `${escapeHtml(it.full)}<br/><b>${escapeHtml(formatValue(it.val, valueFormat))}</b>（${pctStr}）`;
      },
    },
    grid: { left: 8, right: 58, top: 10, bottom: 16, containLabel: true },
    xAxis: {
      type: 'value',
      splitNumber: 3,
      axisLabel: {
        color: theme.tokens.textMuted,
        hideOverlap: true,
        formatter: (v: number) =>
          valueMode === 'rate'
            ? `${Number.isInteger(v) ? v : v.toFixed(1)}%`
            : formatWanAxis(v),
      },
      splitLine: { lineStyle: { color: theme.tokens.gridLine } },
    },
    yAxis: {
      type: 'category',
      data: items.map((x) => x.lbl),
      axisLabel: { color: theme.tokens.text, fontSize: 12 },
      axisLine: { lineStyle: { color: theme.tokens.border } },
    },
    series: [
      {
        type: 'bar',
        barMaxWidth: 26,
        data: items.map((x) => Number(x.val.toFixed(2))),
        itemStyle: { color: theme.palette[0], borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          color: theme.tokens.text,
          fontSize: 11.5,
          formatter: (p: unknown) => {
            const v = Number((p as { value?: number }).value ?? 0);
            if (valueMode === 'rate') {
              return formatValue(v, valueFormat);
            }
            if (labelMode === 'percent') return `${((v / total) * 100).toFixed(1)}%`;
            if (labelMode === 'wan') return formatValue(v, 'wan');
            if (labelMode === 'currency') return formatValue(v, 'currency');
            return formatValue(v, 'integer');
          },
        },
      },
    ],
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      {tabs.length > 0 && (
        <div className="bih-hbar-tabs-row">
          <span className="bih-widget-sub" style={{ margin: 0 }}>
            {activeTab?.subtitle || widget.subtitle || ''}
          </span>
          <span className="bih-seg bih-seg-sm" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={t.id === activeTab?.id}
                className={t.id === activeTab?.id ? 'on' : ''}
                onClick={() => setActiveTabId(t.id)}
              >
                {t.label}
              </button>
            ))}
          </span>
        </div>
      )}
      {items.length === 0 ? (
        <div style={{ height: (widget.height as number) || 300, display: 'grid', placeItems: 'center', color: 'var(--bih-text-muted)', fontSize: '13px' }}>
          当前筛选下暂无数据
        </div>
      ) : (
        <EChartBox option={option} height={(widget.height as number) || 300} />
      )}
    </div>
  );
}
