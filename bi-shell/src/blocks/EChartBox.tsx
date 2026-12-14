import { useEffect, useRef, useState } from 'react';
import type { ECharts, EChartsOption } from 'echarts';

interface EChartBoxProps {
  option: EChartsOption;
  height?: number;
}

export function EChartBox({ option, height = 310 }: EChartBoxProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [chart, setChart] = useState<ECharts | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let stale = false;
    let instance: ECharts | undefined;
    let observer: ResizeObserver | undefined;
    // Studio does not need the chart engine on its home screen or in tabular
    // workspaces. The single-file export build still inlines this dependency.
    void import('echarts')
      .then(({ init }) => {
        if (stale) return;
        instance = init(el);
        observer = new ResizeObserver(() => instance?.resize());
        observer.observe(el);
        setChart(instance);
      })
      .catch((err) => {
        if (!stale) setError(String(err));
      });
    return () => {
      stale = true;
      observer?.disconnect();
      instance?.dispose();
    };
  }, []);

  useEffect(() => {
    if (!chart || chart.isDisposed()) return;
    try {
      chart.setOption(option, { notMerge: true });
      setError('');
    } catch (err) {
      setError(`图表配置有误：${String(err)}`);
    }
  }, [option, chart]);

  return (
    <>
      {error && <div role="alert">{error}</div>}
      <div ref={containerRef} aria-busy={!chart && !error} style={{ width: '100%', height: `${height}px` }} />
    </>
  );
}
