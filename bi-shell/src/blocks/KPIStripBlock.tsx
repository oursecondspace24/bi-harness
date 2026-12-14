import type { ThemePalette } from '../themes/tokens';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { formatValue } from '../runtime/format';

interface KPIItem {
  label: string;
  field: string;
  format?: 'currency' | 'number' | 'percent' | 'integer' | 'decimal';
  unit?: string | null;
  featured?: boolean;
  dashed?: boolean;
  delta_field?: string | null;
  delta_label?: string | null;
  inline_sub_field?: string | null;
  inline_sub_label?: string | null;
  inline_sub_format?: 'currency' | 'number' | 'percent' | 'integer' | 'decimal' | null;
  secondary_field?: string | null;
  secondary_label?: string | null;
  secondary_format?: 'currency' | 'number' | 'percent' | 'integer' | 'decimal' | 'text' | null;
  secondary_signed?: boolean;
  target_value?: number | null;
  target_label?: string | null;
  footnote?: string | null;
  footnote_field?: string | null;
}

function MiniSparkline({
  points,
  featured,
  strokeColor,
}: {
  points: number[];
  featured?: boolean;
  strokeColor: string;
}) {
  if (points.length < 2) return null;
  const w = 300;
  const h = 44;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const coords = points
    .map((v, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = h - 3 - ((v - min) / span) * (h - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      style={{ width: '100%', minWidth: 0, height: '44px', display: 'block', marginTop: '6px' }}
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke={featured ? '#8fc0ff' : strokeColor}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={coords}
      />
    </svg>
  );
}

export function KPIStripBlock({
  widget,
  data,
  theme,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  theme: ThemePalette;
}) {
  const items = (widget.items as KPIItem[]) || [];
  const row = data?.rows?.[0] || {};
  const sparklines = data?.sparklines || {};
  const variant = (widget.variant as 'default' | 'hero' | 'mini' | 'forecast') || 'default';
  const columns = widget.columns ? Number(widget.columns) : null;

  const gridStyle = columns
    ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }
    : undefined;

  return (
    <div className={`kpi-grid kpi-variant-${variant}`} style={gridStyle}>
      {items.map((item, idx) => {
        const rawVal = row[item.field];
        const numVal = typeof rawVal === 'number' ? rawVal : Number(rawVal);
        const deltaRaw = item.delta_field ? row[item.delta_field] : null;
        const deltaNum = deltaRaw !== null && deltaRaw !== undefined ? Number(deltaRaw) : null;
        const spRows = sparklines[item.field] || [];
        const spPts = spRows.map((r) => Number(r.val ?? 0)).filter((v) => !Number.isNaN(v));
        const pctTarget =
          item.target_value && !Number.isNaN(numVal) && item.target_value > 0
            ? Math.min(100, Math.max(0, (numVal / item.target_value) * 100))
            : null;

        const inlineVal = item.inline_sub_field ? row[item.inline_sub_field] : null;
        const secVal = item.secondary_field ? row[item.secondary_field] : null;
        const footnoteText = item.footnote_field ? String(row[item.footnote_field] ?? item.footnote ?? '') : item.footnote;

        let secFormatted = '';
        if (secVal !== null && secVal !== undefined && secVal !== '') {
          const fmt = item.secondary_format || 'currency';
          if (item.secondary_signed && typeof Number(secVal) === 'number' && !Number.isNaN(Number(secVal))) {
            const n = Number(secVal);
            secFormatted = `${n >= 0 ? '+' : '-'}${formatValue(Math.abs(n), fmt === 'text' ? 'integer' : fmt)}`;
          } else {
            secFormatted = formatValue(secVal, fmt);
          }
        }

        const cardCls = [
          'kpi-card',
          `kpi-${variant}`,
          item.featured ? 'featured' : '',
          item.dashed ? 'dashed' : '',
          variant === 'forecast' ? (item.dashed ? 'fc-forecast' : 'fc-actual') : '',
        ]
          .filter(Boolean)
          .join(' ');

        return (
          <div key={`${item.field}_${idx}`} className={cardCls}>
            <div>
              {variant === 'forecast' ? (
                <div className="kpi-fc-top">
                  <div className="kpi-label">{item.label}</div>
                  <span className="kpi-fc-tag">{item.dashed ? '预估' : '实际'}</span>
                </div>
              ) : (
                <div className="kpi-label">{item.label}</div>
              )}
              <div className="kpi-value-row">
                <span className="kpi-value tabular">{formatValue(rawVal, item.format || 'number', item.unit)}</span>
                {item.unit && item.format !== 'currency' && item.format !== 'percent' && (
                  <span className="kpi-unit">{item.unit}</span>
                )}
                {inlineVal !== null && inlineVal !== undefined && (
                  <span className="kpi-inline-sub tabular">
                    {item.inline_sub_label ? `${item.inline_sub_label} ` : ''}
                    {formatValue(inlineVal, item.inline_sub_format || 'currency')}
                  </span>
                )}
              </div>

              {secFormatted && (
                <div className="kpi-secondary tabular">
                  {item.secondary_label ? `${item.secondary_label} ` : ''}
                  {secFormatted}
                </div>
              )}

              {deltaNum !== null && !Number.isNaN(deltaNum) && (
                <div className={`kpi-delta tabular ${deltaNum >= 0 ? 'pos' : 'neg'}`}>
                  {item.delta_label ? `${item.delta_label} ` : ''}
                  {deltaNum >= 0 ? '+' : ''}
                  {deltaNum.toFixed(1)}%
                </div>
              )}

              {spPts.length >= 2 && (
                <MiniSparkline points={spPts} featured={item.featured} strokeColor={theme.tokens.accent} />
              )}
            </div>

            {pctTarget !== null && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', marginBottom: '4px', opacity: 0.85 }}>
                  <span>{item.target_label || '目标达成'}</span>
                  <span className="tabular">{pctTarget.toFixed(1)}%</span>
                </div>
                <div className="kpi-progress-track">
                  <div className="kpi-progress-fill" style={{ width: `${pctTarget}%` }} />
                </div>
              </div>
            )}

            {footnoteText && <div className="kpi-footnote">{footnoteText}</div>}
          </div>
        );
      })}
    </div>
  );
}
