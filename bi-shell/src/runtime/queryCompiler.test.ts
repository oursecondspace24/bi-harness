import { describe, expect, it } from 'vitest';
import { formatValue, interpolateRowTemplate } from './format';
import {
  buildDateMacros,
  compileClientSemanticQuery,
  diffFilterKeys,
  expandDateMacros,
  getWidgetFilterDependencies,
  resolveDynamicDatePreset,
} from './queryCompiler';
import { resolveEChartsCustomOption } from './echartsGuard';
import { getThemePalette } from '../themes/tokens';
import { shouldRenderAsDropdown } from '../components/HeroFilterBar';

describe('compileClientSemanticQuery parity with backend', () => {
  const schemaCols = ['order_date', 'order_month', 'plan_tier', 'channel', 'account_id', 'net_amount', 'is_paid_order'];

  it('pushes date_range and select filters down before computing non-additive count_distinct & ratio', () => {
    const res = compileClientSemanticQuery(
      {
        view: 'mart_saas_orders_base',
        dimensions: ['order_month'],
        measures: [
          { alias: 'net_gmv', op: 'sum', column: 'net_amount', round: 2 },
          { alias: 'paid_accounts', op: 'count_distinct', column: 'account_id', where: 'is_paid_order' },
          {
            alias: 'arpu',
            op: 'ratio',
            numerator: 'SUM(net_amount)',
            denominator: 'COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)',
            round: 2,
          },
        ],
        filter_bindings: { date_range: 'order_date', tier: 'plan_tier' },
        sort: [{ field: 'order_month', direction: 'asc' }],
      },
      schemaCols,
      {
        date_range: { start: '2026-02-01', end: '2026-05-31' },
        tier: 'Enterprise',
      },
    );

    expect(res.sql).toContain('TRY_CAST("order_date" AS DATE) >= CAST(\'2026-02-01\' AS DATE)');
    expect(res.sql).toContain('TRY_CAST("order_date" AS DATE) <= CAST(\'2026-05-31\' AS DATE)');
    expect(res.sql).toContain('"plan_tier" = \'Enterprise\'');
    expect(res.sql).toContain('COUNT(DISTINCT CASE WHEN (is_paid_order) THEN "account_id" END) AS "paid_accounts"');
    expect(res.sql).toContain('NULLIF(CAST((COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)) AS DOUBLE), 0.0)');
    expect(res.sql).toContain('GROUP BY "order_month"');
    expect(res.sql).toContain('ORDER BY "order_month" ASC');
  });

  it('honors ignore_filters cleanly', () => {
    const res = compileClientSemanticQuery(
      {
        view: 'mart_saas_orders_base',
        measures: [{ alias: 'total_rows', op: 'count', column: '*' }],
        filter_bindings: { tier: 'plan_tier' },
        ignore_filters: ['tier'],
      },
      schemaCols,
      { tier: 'Starter' },
    );
    expect(res.sql).not.toContain('WHERE');
  });

  it('compiles sql_query placeholders ({{dim_filters}}, {{date_start}}, {{date_end}}, {{filter.<id>}})', () => {
    const res = compileClientSemanticQuery(
      {
        view: 'mart_saas_orders_base',
        sql_query:
          "SELECT {{filter.gran}} AS g, SUM(CASE WHEN order_date BETWEEN CAST({{date_start}} AS DATE) AND CAST({{date_end}} AS DATE) THEN net_amount ELSE 0 END) AS amt FROM mart_saas_orders_base WHERE {{dim_filters}}",
        filter_bindings: { date_range: 'order_date', tier: 'plan_tier' },
        filter_defaults: { gran: 'month' },
        default_date_start: '2026-01-01',
        default_date_end: '2026-11-22',
      },
      schemaCols,
      { date_range: { start: '2026-03-01', end: '2026-06-30' }, tier: 'Enterprise', gran: 'week' },
    );
    expect(res.sql).toContain("'week'");
    expect(res.sql).toContain("'2026-03-01'");
    expect(res.sql).toContain("'2026-06-30'");
    expect(res.sql).toContain('"plan_tier" = \'Enterprise\'');
    expect(res.sql).not.toContain('{{');
  });
});

describe('resolveEChartsCustomOption static guard', () => {
  const theme = getThemePalette('exec_brief');

  it('resolves $palette and $token semantic references', () => {
    const resolved = resolveEChartsCustomOption(
      { series: [{ type: 'bar', itemStyle: { color: '$palette.0' } }], backgroundColor: '$token.surface' },
      theme,
    ) as Record<string, unknown>;
    expect(resolved.backgroundColor).toBe(theme.tokens.surface);
  });

  it('blocks hardcoded hex/rgb colors and JS functions', () => {
    expect(() => resolveEChartsCustomOption({ color: '#ff0000' }, theme)).toThrow();
    expect(() => resolveEChartsCustomOption({ color: 'rgba(10,20,30,0.5)' }, theme)).toThrow();
    expect(() => resolveEChartsCustomOption({ formatter: '(v) => v + 1' }, theme)).toThrow();
  });
});

describe('formatValue & interpolateRowTemplate', () => {
  it('formats sub-1% percentage values without erroneously multiplying by 100', () => {
    expect(formatValue(0.868, 'percent')).toBe('0.9%');
    expect(formatValue(2.67, 'percent')).toBe('2.7%');
    expect(formatValue(0, 'percent')).toBe('0.0%');
  });

  it('interpolates both {field:format} and {{field|format}} templates', () => {
    const row = { win_label: '2026-01-01 ~ 2026-11-22', tot_gmv: 33911044, re_pct: 59.4, first_ord: 5325 };
    expect(
      interpolateRowTemplate('区间（{win_label}）净GMV {tot_gmv:currency}，复购 {re_pct:percent}，{first_ord:integer} 单', row),
    ).toBe('区间（2026-01-01 ~ 2026-11-22）净GMV ¥33,911,044，复购 59.4%，5,325 单');
    expect(interpolateRowTemplate('{{tot_gmv|currency}} / {{re_pct|percent}}', row)).toBe('¥33,911,044 / 59.4%');
  });
});

describe('P1: data_date macros, dynamic presets, incremental filter deps, dropdown heuristic', () => {
  it('expands {{data_date*}} macros and dynamic date presets without hardcoded fallback dates', () => {
    const macros = buildDateMacros('2026-11-24');
    expect(macros.data_date).toBe('2026-11-24');
    expect(macros.data_date_month_start).toBe('2026-11-01');
    expect(macros.data_date_ytd_start).toBe('2026-01-01');
    expect(macros.data_date_quarter_start).toBe('2026-10-01');
    expect(macros.data_date_prev_day).toBe('2026-11-23');

    expect(expandDateMacros("SELECT DATE '{{data_date}}' AS d, {{data_date_month_start}} AS ms", '2026-11-24')).toBe(
      "SELECT DATE '2026-11-24' AS d, '2026-11-01' AS ms",
    );

    expect(resolveDynamicDatePreset('today', '2026-11-24')).toEqual({ start: '2026-11-24', end: '2026-11-24' });
    expect(resolveDynamicDatePreset('last_7d', '2026-11-24')).toEqual({ start: '2026-11-18', end: '2026-11-24' });
    expect(resolveDynamicDatePreset('last_30d', '2026-11-24')).toEqual({ start: '2026-10-26', end: '2026-11-24' });
    expect(resolveDynamicDatePreset('mtd', '2026-11-24')).toEqual({ start: '2026-11-01', end: '2026-11-24' });
    expect(resolveDynamicDatePreset('qtd', '2026-11-24')).toEqual({ start: '2026-10-01', end: '2026-11-24' });
    expect(resolveDynamicDatePreset('ytd', '2026-11-24')).toEqual({ start: '2026-01-01', end: '2026-11-24' });

    const compiled = compileClientSemanticQuery(
      {
        view: 'mart_ent_daily',
        sql_query: 'SELECT * FROM mart_ent_daily WHERE d BETWEEN {{date_start}} AND {{date_end}} AND d <= {{data_date}}',
      },
      ['d', 'dg'],
      {},
      '2026-11-24',
    );
    expect(compiled.sql).toContain("'2026-01-01'");
    expect(compiled.sql).toContain("'2026-11-24'");
    expect(compiled.sql).not.toContain('2026-11-22');
  });

  it('computes exact incremental widget filter dependencies so local filter changes skip unrelated widgets', () => {
    const schemas = {
      mart_ent_daily: ['d', 'dg', 'ind', 'gn'],
      mart_ent_renewal_anchor: ['d', 'dg', 'ind', 'ver_tier', 'due_cnt', 'ren_cnt'],
    };
    const allFilters = ['date_range', 'dg', 'ind', 's04_gran', 's04_ver'];

    const wDaily = {
      id: 'w_daily',
      type: 'kpi_strip',
      title: 'Daily KPI',
      query: {
        view: 'mart_ent_daily',
        sql_query: 'SELECT SUM(gn) FROM mart_ent_daily WHERE {{filters}}',
        filter_bindings: { date_range: 'd', dg: 'dg', ind: 'ind' },
      },
    };
    const wRenewal = {
      id: 'w_ren_trend',
      type: 'trend_dual_axis',
      title: 'Renewal Trend',
      query: {
        view: 'mart_ent_renewal_anchor',
        sql_query: 'SELECT {{filter.s04_gran}} AS g, SUM(ren_cnt) FROM mart_ent_renewal_anchor WHERE {{dim_filters}}',
        filter_bindings: { dg: 'dg', ind: 'ind', s04_ver: 'ver_tier' },
      },
    };

    const dailyDeps = getWidgetFilterDependencies(wDaily, allFilters, schemas);
    const renDeps = getWidgetFilterDependencies(wRenewal, allFilters, schemas);

    expect(dailyDeps.has('s04_gran')).toBe(false);
    expect(dailyDeps.has('s04_ver')).toBe(false);
    expect(dailyDeps.has('dg')).toBe(true);
    expect(dailyDeps.has('date_range')).toBe(true);

    expect(renDeps.has('s04_gran')).toBe(true);
    expect(renDeps.has('s04_ver')).toBe(true);
    expect(renDeps.has('date_range')).toBe(false);

    const changed = diffFilterKeys({ dg: 'ALL', s04_gran: 'month' }, { dg: 'ALL', s04_gran: 'week' });
    expect(Array.from(changed)).toEqual(['s04_gran']);
    expect(dailyDeps.has('s04_gran')).toBe(false);
    expect(renDeps.has('s04_gran')).toBe(true);
  });

  it('renders select as dropdown when display=dropdown or options > 5 (unless display=pills)', () => {
    expect(
      shouldRenderAsDropdown({ id: 'a', label: 'A', type: 'select', display: 'dropdown', options: [{ label: '1', value: '1' }] }),
    ).toBe(true);
    expect(
      shouldRenderAsDropdown({
        id: 'b',
        label: 'B',
        type: 'select',
        display: 'auto',
        options: Array.from({ length: 6 }, (_, i) => ({ label: `O${i}`, value: i })),
      }),
    ).toBe(true);
    expect(
      shouldRenderAsDropdown({
        id: 'c',
        label: 'C',
        type: 'select',
        display: 'pills',
        options: Array.from({ length: 8 }, (_, i) => ({ label: `O${i}`, value: i })),
      }),
    ).toBe(false);
    expect(
      shouldRenderAsDropdown({
        id: 'd',
        label: 'D',
        type: 'select',
        display: 'auto',
        options: [{ label: '1', value: '1' }, { label: '2', value: '2' }],
      }),
    ).toBe(false);
  });
});
