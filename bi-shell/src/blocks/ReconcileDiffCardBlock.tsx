import type { WidgetSpec } from '../types';
import { formatValue } from '../runtime/format';

interface RootCauseItem {
  root_cause: string;
  key_count: number;
  diff_sum: number;
}

const CAUSE_LABELS: Record<string, string> = {
  LEFT_ONLY_ORPHAN: '左表孤儿记录',
  RIGHT_ONLY_ORPHAN: '右表孤儿记录',
  VALUE_MISMATCH: '金额/口径差异',
  DUPLICATE_KEY_FANOUT: '重复主键膨胀',
  NEGATIVE_OR_REFUND: '退单冲红/负值',
  MATCHED: '完全对齐',
};

export function ReconcileDiffCardBlock({ widget }: { widget: WidgetSpec }) {
  const leftLabel = String(widget.left_label || '左表口径');
  const rightLabel = String(widget.right_label || '右表口径');
  const leftVal = Number(widget.left_value ?? 0);
  const rightVal = Number(widget.right_value ?? 0);
  const diffVal = Number(widget.diff_value ?? leftVal - rightVal);
  const diffPct = Number(widget.diff_pct ?? 0);
  const status = String(widget.status || (Math.abs(diffVal) < 0.01 ? 'matched' : 'warning'));
  const rootCauses = (widget.root_causes as RootCauseItem[]) || [];

  const statusColor =
    status === 'matched' ? 'var(--bih-positive)' : status === 'mismatch' ? 'var(--bih-negative)' : 'var(--bih-warning)';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div className="reconcile-grid">
        <div className="reconcile-metric">
          <div className="lbl">{leftLabel}</div>
          <div className="val tabular">{formatValue(leftVal, 'currency')}</div>
        </div>
        <div className="reconcile-metric">
          <div className="lbl">{rightLabel}</div>
          <div className="val tabular">{formatValue(rightVal, 'currency')}</div>
        </div>
        <div className="reconcile-metric" style={{ borderColor: statusColor }}>
          <div className="lbl">总量差额 (左 - 右)</div>
          <div className="val tabular" style={{ color: statusColor }}>
            {diffVal > 0 ? '+' : ''}
            {formatValue(diffVal, 'currency')}
          </div>
          <div className="tabular" style={{ fontSize: '12px', color: statusColor, marginTop: '2px' }}>
            差异率 {diffPct > 0 ? '+' : ''}
            {diffPct.toFixed(2)}%
          </div>
        </div>
      </div>

      {rootCauses.length > 0 && (
        <div className="reconcile-causes">
          {rootCauses.map((rc) => (
            <span
              key={rc.root_cause}
              className={`bih-pill tabular ${rc.root_cause === 'MATCHED' ? 'bih-pill-phase2' : 'bih-pill-phase1'}`}
            >
              <strong>{CAUSE_LABELS[rc.root_cause] || rc.root_cause}</strong>
              <span>· {rc.key_count} 键</span>
              <span>
                · 差额 {rc.diff_sum > 0 ? '+' : ''}
                {formatValue(rc.diff_sum, 'currency')}
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
