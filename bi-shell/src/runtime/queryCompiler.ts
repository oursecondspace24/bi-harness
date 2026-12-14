import type { MeasureSpec, QuerySpec, WidgetSpec } from '../types';

export interface CompiledClientQuery {
  sql: string;
  view: string;
  appliedFilters: Record<string, unknown>;
}

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FILTER_TPL_RE = /\{\{filter\.([a-zA-Z0-9_]+)\}\}/g;

const MACRO_NAMES = [
  'data_date',
  'data_date_month_start',
  'data_date_ytd_start',
  'data_date_quarter_start',
  'data_date_prev_day',
  'data_date_month',
  'data_date_year',
] as const;

type DateMacroName = (typeof MACRO_NAMES)[number];
const QUOTED_MACRO_RE = new RegExp(`'\\{\\{(${MACRO_NAMES.join('|')})\\}\\}'`, 'g');
const BARE_MACRO_RE = new RegExp(`\\{\\{(${MACRO_NAMES.join('|')})\\}\\}`, 'g');
const DYNAMIC_PRESET_KEYS = new Set(['today', 'last_7d', 'last_30d', 'mtd', 'qtd', 'ytd', 'all']);

function formatIsoUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseIsoDateUtc(raw?: string | null): Date {
  const s = String(raw ?? '').trim();
  if (ISO_DATE_RE.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (!Number.isNaN(dt.getTime())) return dt;
  }
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

export function buildDateMacros(dataDate?: string | null): Record<DateMacroName, string> {
  const d = parseIsoDateUtc(dataDate);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth(); // 0-indexed
  const qMonth = Math.floor(m / 3) * 3;
  const prev = new Date(d.getTime() - 86400_000);
  return {
    data_date: formatIsoUtc(d),
    data_date_month_start: formatIsoUtc(new Date(Date.UTC(y, m, 1))),
    data_date_ytd_start: formatIsoUtc(new Date(Date.UTC(y, 0, 1))),
    data_date_quarter_start: formatIsoUtc(new Date(Date.UTC(y, qMonth, 1))),
    data_date_prev_day: formatIsoUtc(prev),
    data_date_month: `${y}-${String(m + 1).padStart(2, '0')}`,
    data_date_year: `${y}`,
  };
}

export function expandPlainDateToken(raw?: string | null, dataDate?: string | null): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const macros = buildDateMacros(dataDate);
  return s.replace(BARE_MACRO_RE, (_m, k: DateMacroName) => macros[k]);
}

export function expandDateMacros(sql: string, dataDate?: string | null): string {
  if (!sql.includes('{{')) return sql;
  const macros = buildDateMacros(dataDate);
  return sql
    .replace(QUOTED_MACRO_RE, (_m, k: DateMacroName) => `'${macros[k]}'`)
    .replace(BARE_MACRO_RE, (_m, k: DateMacroName) => `'${macros[k]}'`);
}

export function resolveDynamicDatePreset(
  value: unknown,
  dataDate?: string | null,
  minDate?: string | null,
): { start?: string; end?: string } | null {
  const d = parseIsoDateUtc(dataDate);
  const macros = buildDateMacros(formatIsoUtc(d));

  let presetKey: string | null = null;
  if (typeof value === 'string' && DYNAMIC_PRESET_KEYS.has(value.trim().toLowerCase())) {
    presetKey = value.trim().toLowerCase();
  } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const pk = (value as { preset?: unknown }).preset;
    if (typeof pk === 'string' && DYNAMIC_PRESET_KEYS.has(pk.trim().toLowerCase())) {
      presetKey = pk.trim().toLowerCase();
    }
  }

  if (presetKey) {
    if (presetKey === 'today') return { start: macros.data_date, end: macros.data_date };
    if (presetKey === 'last_7d') {
      return { start: formatIsoUtc(new Date(d.getTime() - 6 * 86400_000)), end: macros.data_date };
    }
    if (presetKey === 'last_30d') {
      return { start: formatIsoUtc(new Date(d.getTime() - 29 * 86400_000)), end: macros.data_date };
    }
    if (presetKey === 'mtd') return { start: macros.data_date_month_start, end: macros.data_date };
    if (presetKey === 'qtd') return { start: macros.data_date_quarter_start, end: macros.data_date };
    if (presetKey === 'ytd') return { start: macros.data_date_ytd_start, end: macros.data_date };
    if (presetKey === 'all') {
      const fallbackMin =
        minDate && ISO_DATE_RE.test(minDate) ? minDate : `${d.getUTCFullYear() - 1}-01-01`;
      return { start: fallbackMin, end: macros.data_date };
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as { start?: unknown; end?: unknown };
    if ('start' in obj || 'end' in obj) {
      const start = obj.start !== undefined ? expandPlainDateToken(String(obj.start), macros.data_date) : null;
      const end = obj.end !== undefined ? expandPlainDateToken(String(obj.end), macros.data_date) : null;
      const out: { start?: string; end?: string } = {};
      if (start) out.start = start;
      if (end) out.end = end;
      return out;
    }
  }
  return null;
}

export function resolveFilterDefaults(
  filters: Record<string, unknown>,
  dataDate?: string | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(filters || {})) {
    // Bare 'ALL' / 'all' is the universal sentinel for unfiltered select/toggle controls.
    if (typeof v === 'string' && v.trim().toLowerCase() === 'all') {
      out[k] = v;
      continue;
    }
    const dyn = resolveDynamicDatePreset(v, dataDate);
    if (dyn !== null) {
      out[k] = dyn;
    } else if (typeof v === 'string' && v.includes('{{')) {
      out[k] = expandPlainDateToken(v, dataDate);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Statically analyze which filter IDs a widget depends on, enabling incremental WASM recomputation.
 */
export function getWidgetFilterDependencies(
  widget: WidgetSpec,
  allFilterIds: string[],
  tableSchemas?: Record<string, string[]>,
): Set<string> {
  const deps = new Set<string>();
  const q = widget.query;
  if (!q) return deps;

  const ignored = new Set(q.ignore_filters || []);
  const bindings = q.filter_bindings || {};
  const sqlTpl = q.sql_query || '';

  // 1. Explicit {{filter.<id>}} and {{date_start}}/{{date_end}} in sql_query always create dependencies
  if (sqlTpl) {
    FILTER_TPL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FILTER_TPL_RE.exec(sqlTpl)) !== null) {
      deps.add(m[1]);
    }
    if (sqlTpl.includes('{{date_start}}') || sqlTpl.includes('{{date_end}}')) {
      deps.add(q.date_filter_id || 'date_range');
      if (q.date_filter_id && q.date_filter_id !== 'date_range') {
        deps.add('date_range');
      }
    }
  }

  // 2. Pushdown filter_bindings / global filters (unless ignore_filters includes '*')
  if (!ignored.has('*')) {
    const hasFullPushdown = !sqlTpl || sqlTpl.includes('{{filters}}');
    const hasDimPushdown = sqlTpl.includes('{{dim_filters}}');
    if (hasFullPushdown || hasDimPushdown) {
      const viewCols = tableSchemas?.[q.view] ? new Set(tableSchemas[q.view]) : null;
      const candidateIds = new Set<string>([...Object.keys(bindings), ...allFilterIds]);
      const dateKey = q.date_filter_id || 'date_range';
      for (const fid of candidateIds) {
        if (ignored.has(fid)) continue;
        // If sql_query ONLY injects {{dim_filters}} (not {{filters}}), date_range is excluded from dim_clauses
        if (!hasFullPushdown && hasDimPushdown && (fid === 'date_range' || fid === dateKey)) {
          continue;
        }
        const targetCol = bindings[fid] ?? fid;
        if (!viewCols || viewCols.has(targetCol)) {
          deps.add(fid);
        }
      }
    }

    // 3. Optional sparkline views on kpi_strip
    if (widget.type === 'kpi_strip' && Array.isArray(widget.items)) {
      for (const item of widget.items as Array<Record<string, unknown>>) {
        const sv = item.sparkline_view as string | undefined;
        if (!sv) continue;
        const svCols = tableSchemas?.[sv] ? new Set(tableSchemas[sv]) : null;
        for (const fid of [...Object.keys(bindings), ...allFilterIds]) {
          if (ignored.has(fid)) continue;
          const targetCol = bindings[fid] ?? fid;
          if (!svCols || svCols.has(targetCol)) {
            deps.add(fid);
          }
        }
      }
    }
  }

  return deps;
}

export function diffFilterKeys(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): Set<string> {
  const changed = new Set<string>();
  const keys = new Set<string>([...Object.keys(prev || {}), ...Object.keys(next || {})]);
  for (const k of keys) {
    if (JSON.stringify(prev?.[k] ?? null) !== JSON.stringify(next?.[k] ?? null)) {
      changed.add(k);
    }
  }
  return changed;
}

function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function sqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return `'${String(val).replace(/'/g, "''")}'`;
}

function safeDateLiteral(val: unknown, fallback: string): string {
  const s = String(val ?? '').trim();
  if (ISO_DATE_RE.test(s)) return `'${s}'`;
  if (ISO_DATE_RE.test(fallback)) return `'${fallback}'`;
  return "'2026-01-01'";
}

function compileMeasure(m: MeasureSpec, validCols: Set<string>): string {
  const alias = quoteIdent(m.alias);
  const op = (m.op || 'sum').toLowerCase();
  let expr = '';

  if (op === 'sum' || op === 'avg' || op === 'min' || op === 'max' || op === 'count') {
    if (op === 'count' && (!m.column || m.column === '*')) {
      expr = 'COUNT(*)';
    } else {
      if (!m.column || !validCols.has(m.column)) {
        throw new Error(`Measure '${m.alias}' references unknown column '${m.column}'`);
      }
      expr = `${op.toUpperCase()}(${quoteIdent(m.column)})`;
    }
  } else if (op === 'count_distinct') {
    if (!m.column || !validCols.has(m.column)) {
      throw new Error(`Measure '${m.alias}' references unknown column '${m.column}'`);
    }
    expr = m.where
      ? `COUNT(DISTINCT CASE WHEN (${m.where}) THEN ${quoteIdent(m.column)} END)`
      : `COUNT(DISTINCT ${quoteIdent(m.column)})`;
  } else if (op === 'ratio') {
    if (!m.numerator || !m.denominator) {
      throw new Error(`Ratio measure '${m.alias}' requires numerator and denominator`);
    }
    const scale = m.scale ?? 1.0;
    const prefix = scale !== 1.0 ? `${scale} * ` : '';
    expr = `(${prefix}CAST((${m.numerator}) AS DOUBLE) / NULLIF(CAST((${m.denominator}) AS DOUBLE), 0.0))`;
  } else if (op === 'expr') {
    if (!m.expr) throw new Error(`Expr measure '${m.alias}' requires expr`);
    expr = `(${m.expr})`;
  } else {
    throw new Error(`Unsupported measure op '${op}'`);
  }

  if (m.round !== null && m.round !== undefined) {
    expr = `ROUND(CAST(${expr} AS DOUBLE), ${Math.trunc(m.round)})`;
  }
  return `${expr} AS ${alias}`;
}

/**
 * TypeScript twin of Python `bi_harness.query.compiler.compile_semantic_query`.
 * Used by DuckDB-WASM offline reports to push active_global_filters down to pruned views.
 */
export function compileClientSemanticQuery(
  querySpec: QuerySpec,
  validColumnNames: string[],
  activeGlobalFilters: Record<string, unknown> = {},
  dataDate?: string | null,
): CompiledClientQuery {
  const validCols = new Set(validColumnNames);
  const view = querySpec.view;
  const clauses: string[] = [];
  const dimClauses: string[] = [];
  const appliedFilters: Record<string, unknown> = {};
  const macros = buildDateMacros(dataDate);
  const resolvedFilters = resolveFilterDefaults(activeGlobalFilters || {}, macros.data_date);

  for (const flt of querySpec.filters || []) {
    if (!validCols.has(flt.column)) {
      throw new Error(`Static filter references unknown column '${flt.column}'`);
    }
    const qc = quoteIdent(flt.column);
    const op = flt.op.toLowerCase();
    let clause = '';
    if (op === 'eq') clause = `${qc} = ${sqlLiteral(flt.value)}`;
    else if (op === 'neq') clause = `${qc} <> ${sqlLiteral(flt.value)}`;
    else if (op === 'gt') clause = `${qc} > ${sqlLiteral(flt.value)}`;
    else if (op === 'gte') clause = `${qc} >= ${sqlLiteral(flt.value)}`;
    else if (op === 'lt') clause = `${qc} < ${sqlLiteral(flt.value)}`;
    else if (op === 'lte') clause = `${qc} <= ${sqlLiteral(flt.value)}`;
    else if (op === 'in' && Array.isArray(flt.value) && flt.value.length > 0) {
      clause = `${qc} IN (${flt.value.map(sqlLiteral).join(', ')})`;
    } else if (op === 'not_in' && Array.isArray(flt.value) && flt.value.length > 0) {
      clause = `${qc} NOT IN (${flt.value.map(sqlLiteral).join(', ')})`;
    } else if (op === 'is_null') clause = `${qc} IS NULL`;
    else if (op === 'is_not_null') clause = `${qc} IS NOT NULL`;
    else if (op === 'between' && Array.isArray(flt.value) && flt.value.length === 2) {
      clause = `${qc} BETWEEN ${sqlLiteral(flt.value[0])} AND ${sqlLiteral(flt.value[1])}`;
    }
    if (clause) {
      clauses.push(clause);
      dimClauses.push(clause);
    }
  }

  const ignored = new Set(querySpec.ignore_filters || []);
  const bindings = querySpec.filter_bindings || {};

  if (!ignored.has('*')) {
    for (const [fId, fVal] of Object.entries(resolvedFilters)) {
      if (ignored.has(fId) || fVal === null || fVal === undefined || fVal === '' || fVal === 'ALL') {
        continue;
      }
      const targetCol = bindings[fId] ?? fId;
      if (!validCols.has(targetCol)) continue;
      const qc = quoteIdent(targetCol);

      if (typeof fVal === 'object' && !Array.isArray(fVal)) {
        const range = fVal as { start?: string; end?: string };
        if (range.start) {
          clauses.push(`TRY_CAST(${qc} AS DATE) >= CAST(${sqlLiteral(range.start)} AS DATE)`);
        }
        if (range.end) {
          clauses.push(`TRY_CAST(${qc} AS DATE) <= CAST(${sqlLiteral(range.end)} AS DATE)`);
        }
        if (range.start || range.end) appliedFilters[fId] = fVal;
      } else if (Array.isArray(fVal)) {
        const clean = fVal.filter((v) => v !== null && v !== undefined && v !== '' && v !== 'ALL');
        if (clean.length > 0) {
          const expr = `${qc} IN (${clean.map(sqlLiteral).join(', ')})`;
          clauses.push(expr);
          dimClauses.push(expr);
          appliedFilters[fId] = clean;
        }
      } else {
        const expr = `${qc} = ${sqlLiteral(fVal)}`;
        clauses.push(expr);
        dimClauses.push(expr);
        appliedFilters[fId] = fVal;
      }
    }
  }

  if (querySpec.sql_query) {
    const whereExpr = clauses.length > 0 ? clauses.join(' AND ') : '1=1';
    const dimWhereExpr = dimClauses.length > 0 ? dimClauses.join(' AND ') : '1=1';
    const defStart = expandPlainDateToken(querySpec.default_date_start, macros.data_date) || macros.data_date_ytd_start;
    const defEnd = expandPlainDateToken(querySpec.default_date_end, macros.data_date) || macros.data_date;
    const dateKey = String(querySpec.date_filter_id || 'date_range');
    const rawRange = (resolvedFilters?.[dateKey] ?? resolvedFilters?.date_range) as
      | { start?: string; end?: string }
      | undefined;
    const dateStartLit = safeDateLiteral(rawRange?.start, defStart);
    const dateEndLit = safeDateLiteral(rawRange?.end, defEnd);
    const defaults = querySpec.filter_defaults || {};

    let sql = querySpec.sql_query
      .trim()
      .replace(/;$/, '')
      .replaceAll('{{filters}}', whereExpr)
      .replaceAll('{{dim_filters}}', dimWhereExpr)
      .replaceAll('{{date_start}}', dateStartLit)
      .replaceAll('{{date_end}}', dateEndLit);

    sql = expandDateMacros(sql, macros.data_date);

    sql = sql.replace(FILTER_TPL_RE, (_m, fid: string) => {
      let val = resolvedFilters?.[fid];
      if (val === null || val === undefined || val === '') {
        val = defaults[fid] ?? 'ALL';
      }
      if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
        const obj = val as { start?: string; end?: string };
        return sqlLiteral(obj.end || obj.start || '');
      }
      return sqlLiteral(val);
    });

    return {
      sql,
      view,
      appliedFilters,
    };
  }

  const dims = querySpec.dimensions || [];
  const measures = querySpec.measures || [];
  const selectParts: string[] = [];
  const groupByParts: string[] = [];

  if (dims.length > 0 || measures.length > 0) {
    for (const d of dims) {
      if (!validCols.has(d)) throw new Error(`Unknown dimension '${d}'`);
      selectParts.push(quoteIdent(d));
      groupByParts.push(quoteIdent(d));
    }
    for (const m of measures) {
      selectParts.push(compileMeasure(m, validCols));
    }
  } else {
    const selected = querySpec.columns && querySpec.columns.length > 0 ? querySpec.columns : validColumnNames;
    for (const col of selected) {
      if (!validCols.has(col)) throw new Error(`Unknown column '${col}'`);
      selectParts.push(quoteIdent(col));
    }
  }

  const lines = [`SELECT ${selectParts.join(', ')}`, `FROM ${quoteIdent(view)}`];
  if (clauses.length > 0) lines.push(`WHERE ${clauses.join(' AND ')}`);
  if (groupByParts.length > 0) lines.push(`GROUP BY ${groupByParts.join(', ')}`);

  if (querySpec.sort && querySpec.sort.length > 0) {
    const orderBits = querySpec.sort.map(
      (s) => `${quoteIdent(s.field)} ${s.direction.toUpperCase() === 'DESC' ? 'DESC' : 'ASC'}`,
    );
    lines.push(`ORDER BY ${orderBits.join(', ')}`);
  }

  if (querySpec.limit !== null && querySpec.limit !== undefined) {
    const lim = Math.max(1, Math.min(Math.trunc(querySpec.limit), 10000));
    lines.push(`LIMIT ${lim}`);
  }

  return {
    sql: lines.join('\n'),
    view,
    appliedFilters,
  };
}
