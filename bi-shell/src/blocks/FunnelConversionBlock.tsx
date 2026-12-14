import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { EChartBox } from './EChartBox';

export function FunnelConversionBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const rows = data?.rows || [];
  const stageField = String(widget.stage_field || 'stage');
  const valueField = String(widget.value_field || 'value');

  const option: EChartsOption = {
    color: theme.palette,
    tooltip: { trigger: 'item', formatter: '{b}: {c}' },
    series: [
      {
        type: 'funnel',
        left: '10%',
        top: 16,
        bottom: 16,
        width: '80%',
        sort: 'descending',
        gap: 4,
        label: { show: true, position: 'inside', color: '#fff', fontWeight: 600 },
        data: rows.map((r) => ({
          name: String(r[stageField] ?? ''),
          value: Number(r[valueField] ?? 0),
        })),
      },
    ],
  };

  return <EChartBox option={option} height={(widget.height as number) || 290} />;
}
