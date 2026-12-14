import { useMemo } from 'react';
import type { EChartsOption } from 'echarts';
import type { ThemePalette } from '../themes/tokens';
import type { WidgetSpec } from '../types';
import { resolveEChartsCustomOption } from '../runtime/echartsGuard';
import { EChartBox } from './EChartBox';

export function EChartsCustomBlock({
  widget,
  theme,
}: {
  widget: WidgetSpec;
  theme: ThemePalette;
}) {
  const { option, error } = useMemo(() => {
    try {
      const resolved = resolveEChartsCustomOption(widget.option || {}, theme) as EChartsOption;
      return { option: resolved, error: null };
    } catch (err) {
      return { option: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [widget.option, theme]);

  if (error || !option) {
    return (
      <div style={{ padding: '14px', borderRadius: '8px', background: 'var(--bih-negative-bg)', color: 'var(--bih-negative)', fontSize: '13px' }}>
        静态契约校验阻断：{error}
      </div>
    );
  }

  return <EChartBox option={option} height={(widget.height as number) || 300} />;
}
