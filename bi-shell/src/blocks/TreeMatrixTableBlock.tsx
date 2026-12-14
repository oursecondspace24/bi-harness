import { useMemo, useState } from 'react';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { downloadRowsAsCsv, formatValue } from '../runtime/format';

interface WeeklyTreeRow {
  row_id: string;
  parent_id?: string | null;
  level: number;
  label: string;
  value_format?: 'currency' | 'integer' | 'decimal';
  no_avg?: boolean;
  w0?: number | null;
  w1?: number | null;
  w2?: number | null;
  w3?: number | null;
  rw?: number | null;
  dw?: number | null;
  m?: number | null;
  m_avg?: number | null;
  rm?: number | null;
  dm?: number | null;
  q?: number | null;
  q_avg?: number | null;
  rq?: number | null;
  dq?: number | null;
  y?: number | null;
  y_avg?: number | null;
  period_desc?: string | null;
}

const HEADERS = [
  'T-3期',
  'T-2期',
  '上周',
  '本周',
  '环比%',
  '绝对值',
  'MTD',
  'MTD·日均',
  '月环比',
  '绝对值',
  'QTD',
  'QTD·日均',
  '季度环比',
  '绝对值',
  'YTD',
  'YTD·日均',
];

function fmtCell(val: unknown, mode: 'currency' | 'integer' | 'decimal', isAvg = false): string {
  if (val === null || val === undefined || val === '') return '—';
  const n = Number(val);
  if (Number.isNaN(n) || !Number.isFinite(n)) return '—';
  if (mode === 'currency') return formatValue(n, 'currency');
  if (isAvg && n > 0 && n < 10) return n.toFixed(1);
  return formatValue(n, mode);
}

function fmtSigned(val: unknown, mode: 'currency' | 'integer' | 'decimal' | 'pct'): string {
  if (val === null || val === undefined || val === '') return '—';
  const n = Number(val);
  if (Number.isNaN(n) || !Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (mode === 'pct') return `${sign}${(abs * 100).toFixed(2)}%`;
  if (mode === 'currency') return `${sign}${formatValue(abs, 'currency')}`;
  return `${sign}${formatValue(abs, mode)}`;
}

function deltaCls(val: unknown): string {
  if (val === null || val === undefined || val === '') return 'neu';
  const n = Number(val);
  if (Number.isNaN(n) || !Number.isFinite(n) || Math.abs(n) < 1e-9) return 'neu';
  return n > 0 ? 'pos' : 'neg';
}

export function TreeMatrixTableBlock({
  widget,
  data,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
}) {
  const rows: WeeklyTreeRow[] = useMemo(() => {
    const src = (data?.rows || []) as Array<Record<string, unknown>>;
    return src.map((r, i) => ({
      row_id: String(r.row_id ?? `r_${i}`),
      parent_id: r.parent_id ? String(r.parent_id) : null,
      level: Number(r.level ?? 0),
      label: String(r.label ?? ''),
      value_format: (r.value_format as 'currency' | 'integer' | 'decimal') || 'currency',
      no_avg: Boolean(r.no_avg),
      w0: r.w0 !== undefined && r.w0 !== null ? Number(r.w0) : null,
      w1: r.w1 !== undefined && r.w1 !== null ? Number(r.w1) : null,
      w2: r.w2 !== undefined && r.w2 !== null ? Number(r.w2) : null,
      w3: r.w3 !== undefined && r.w3 !== null ? Number(r.w3) : null,
      rw: r.rw !== undefined && r.rw !== null ? Number(r.rw) : null,
      dw: r.dw !== undefined && r.dw !== null ? Number(r.dw) : null,
      m: r.m !== undefined && r.m !== null ? Number(r.m) : null,
      m_avg: r.m_avg !== undefined && r.m_avg !== null ? Number(r.m_avg) : null,
      rm: r.rm !== undefined && r.rm !== null ? Number(r.rm) : null,
      dm: r.dm !== undefined && r.dm !== null ? Number(r.dm) : null,
      q: r.q !== undefined && r.q !== null ? Number(r.q) : null,
      q_avg: r.q_avg !== undefined && r.q_avg !== null ? Number(r.q_avg) : null,
      rq: r.rq !== undefined && r.rq !== null ? Number(r.rq) : null,
      dq: r.dq !== undefined && r.dq !== null ? Number(r.dq) : null,
      y: r.y !== undefined && r.y !== null ? Number(r.y) : null,
      y_avg: r.y_avg !== undefined && r.y_avg !== null ? Number(r.y_avg) : null,
      period_desc: r.period_desc ? String(r.period_desc) : null,
    }));
  }, [data?.rows]);

  const parentSet = useMemo(() => {
    const s = new Set<string>();
    for (const r of rows) {
      if (r.parent_id) s.add(r.parent_id);
    }
    return s;
  }, [rows]);

  const ancestorMap = useMemo(() => {
    const byId = new Map(rows.map((r) => [r.row_id, r]));
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const ancs: string[] = [];
      let cur = r.parent_id;
      let guard = 0;
      while (cur && guard < 10) {
        ancs.push(cur);
        cur = byId.get(cur)?.parent_id || null;
        guard += 1;
      }
      out.set(r.row_id, ancs);
    }
    return out;
  }, [rows]);

  const defaultOpen = widget.default_expanded !== false;
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const isExpanded = (id: string) => (id in collapsed ? !collapsed[id] : defaultOpen);
  const anyExpanded = useMemo(() => Array.from(parentSet).some((id) => isExpanded(id)), [parentSet, collapsed, defaultOpen]);

  const toggleAll = () => {
    const nextCollapsed: Record<string, boolean> = {};
    for (const id of parentSet) {
      nextCollapsed[id] = anyExpanded;
    }
    setCollapsed(nextCollapsed);
  };

  const toggleOne = (id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: isExpanded(id) }));
  };

  const entityLabel = String(widget.entity_label || '核心指标');
  const unitNote = String(widget.unit_note || '周报核心指标 · 金额单位：元');
  const periodDesc = rows[0]?.period_desc || (widget.subtitle as string) || '';
  const footerNote = (widget.footer_note as string) || '';
  const dlFilename = widget.download_filename as string | undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div className="bih-wk-bar">
        {parentSet.size > 0 && (
          <button type="button" className="bih-dlb" onClick={toggleAll}>
            {anyExpanded ? '收起下钻' : '展开下钻'}
          </button>
        )}
        {dlFilename && (
          <button
            type="button"
            className="bih-dlb"
            onClick={() =>
              downloadRowsAsCsv(
                dlFilename,
                ['label', 'w0', 'w1', 'w2', 'w3', 'rw', 'dw', 'm', 'm_avg', 'rm', 'dm', 'q', 'q_avg', 'rq', 'dq', 'y', 'y_avg'],
                rows as unknown as Array<Record<string, unknown>>,
              )
            }
          >
            下载周报明细
          </button>
        )}
        {periodDesc && <span className="bih-wk-desc">{periodDesc}</span>}
      </div>

      <div className="bih-wk-wrap" tabIndex={0} role="region" aria-label="周报核心指标，可横向滚动">
        <table className="bih-wk">
          <thead>
            <tr>
              <th>
                {entityLabel}
                <small>{unitNote}</small>
              </th>
              {HEADERS.map((h, i) => (
                <th key={`${h}_${i}`}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const ancs = ancestorMap.get(r.row_id) || [];
              const hidden = ancs.some((aid) => !isExpanded(aid));
              if (hidden) return null;
              const hasKids = parentSet.has(r.row_id);
              const exp = isExpanded(r.row_id);
              const mode = r.value_format || 'currency';

              return (
                <tr key={r.row_id} className={`lv${Math.min(3, r.level)}${hasKids ? ' has-kids' : ''}`}>
                  <th scope="row" onClick={hasKids ? () => toggleOne(r.row_id) : undefined}>
                    {hasKids && (
                      <button type="button" className="bih-wk-exp" aria-expanded={exp}>
                        {exp ? '▾' : '▸'}
                      </button>
                    )}
                    {r.label}
                  </th>
                  <td>{fmtCell(r.w0, mode)}</td>
                  <td>{fmtCell(r.w1, mode)}</td>
                  <td>{fmtCell(r.w2, mode)}</td>
                  <td>{fmtCell(r.w3, mode)}</td>
                  <td className={deltaCls(r.rw)}>{fmtSigned(r.rw, 'pct')}</td>
                  <td className={deltaCls(r.dw)}>{fmtSigned(r.dw, mode)}</td>
                  <td>{fmtCell(r.m, mode)}</td>
                  <td>{r.no_avg ? '—' : fmtCell(r.m_avg, mode, true)}</td>
                  <td className={deltaCls(r.rm)}>{fmtSigned(r.rm, 'pct')}</td>
                  <td className={deltaCls(r.dm)}>{fmtSigned(r.dm, mode)}</td>
                  <td>{fmtCell(r.q, mode)}</td>
                  <td>{r.no_avg ? '—' : fmtCell(r.q_avg, mode, true)}</td>
                  <td className={deltaCls(r.rq)}>{fmtSigned(r.rq, 'pct')}</td>
                  <td className={deltaCls(r.dq)}>{fmtSigned(r.dq, mode)}</td>
                  <td>{fmtCell(r.y, mode)}</td>
                  <td>{r.no_avg ? '—' : fmtCell(r.y_avg, mode, true)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {footerNote && <p className="bih-wk-note">{footerNote}</p>}
    </div>
  );
}
