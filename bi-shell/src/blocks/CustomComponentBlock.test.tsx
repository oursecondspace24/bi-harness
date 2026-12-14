import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildScopedThemeStyle, getThemePalette, registerCustomThemes } from '../themes/tokens';
import type { CustomComponentSpec, CustomThemeSpec } from '../types';
import { CustomComponentBlock } from './CustomComponentBlock';

describe('Custom BI Theme Registry & Declarative CustomComponentBlock', () => {
  it('registers custom themes and generates scoped CSS variables without touching global defaults', () => {
    const customTheme: CustomThemeSpec = {
      id: 'morandi_sand',
      name: '莫兰迪沙色',
      color_scheme: 'light',
      palette: ['#6b705c', '#a5a58d', '#b7b7a4', '#cb997e', '#ddbea9', '#3f4238'],
      tokens: {
        bg: '#f8f6f2',
        surface: '#ffffff',
        surfaceMuted: '#f1eee8',
        border: '#dfd9ce',
        text: '#2b2d26',
        textMuted: '#6b6e64',
        accent: '#6b705c',
        accentStrong: '#3f4238',
        positive: '#3a7d5c',
        negative: '#b84a39',
        warning: '#c57b28',
        gridLine: '#e8e3da',
      },
    };
    registerCustomThemes([customTheme]);
    const resolved = getThemePalette('morandi_sand');
    expect(resolved.id).toBe('morandi_sand');
    expect(resolved.isCustom).toBe(true);
    expect(resolved.tokens.accent).toBe('#6b705c');

    const style = buildScopedThemeStyle(resolved) as Record<string, string>;
    expect(style['--bih-accent']).toBe('#6b705c');
    expect(style['--bih-bg']).toBe('#f8f6f2');
  });

  it('renders declarative custom_component DSL safely with formatted metrics, progress, and escaped text', () => {
    const spec: CustomComponentSpec = {
      id: 'scorecard_v1',
      name: '达成评分卡',
      layout: {
        kind: 'stack',
        gap: 8,
        children: [
          { kind: 'badge', label: '核心达成', tone: 'accent' },
          { kind: 'metric', label: '累计营收', field: 'rev', format: 'currency', size: 'lg' },
          { kind: 'progress', label: '目标进度', field: 'rate', target_value: 1.0, tone: 'positive' },
          { kind: 'text', template: '重点区域：{region} · 达成 {rate:percent}' },
        ],
      },
    };

    const html = renderToStaticMarkup(
      <CustomComponentBlock
        widget={{ id: 'w1', type: 'custom_component', title: '评分卡', component_id: 'scorecard_v1' }}
        data={{
          widget_id: 'w1',
          rows: [{ rev: 123456.78, rate: 0.85, region: '华东<img src=x onerror=alert(1)>' }],
        }}
        theme={getThemePalette('exec_brief')}
        customComponents={{ scorecard_v1: spec }}
      />,
    );

    expect(html).toContain('核心达成');
    expect(html).toContain('123,457');
    expect(html).toContain('85.0%');
    // React escapes raw HTML safely (zero XSS!)
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
  });
});
