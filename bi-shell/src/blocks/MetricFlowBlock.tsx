import { Fragment } from 'react';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { formatValue, interpolateRowTemplate } from '../runtime/format';

interface FlowStep {
  title: string;
  value_field: string;
  format?: 'currency' | 'number' | 'percent' | 'integer' | 'decimal';
  sub_label?: string | null;
  pill_field?: string | null;
  pill_template?: string | null;
  tone?: 'blue' | 'green' | 'main';
  operator_after?: '+' | '=' | '→' | '−' | null;
}

export function MetricFlowBlock({
  widget,
  data,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
}) {
  const steps = (widget.steps as FlowStep[]) || [];
  const row = data?.rows?.[0] || {};

  return (
    <div className="bih-flow">
      {steps.map((step, idx) => {
        const tone = step.tone || 'blue';
        const pillText = step.pill_template
          ? interpolateRowTemplate(step.pill_template, row)
          : step.pill_field
            ? String(row[step.pill_field] ?? '—')
            : null;
        return (
          <Fragment key={`${step.value_field}_${idx}`}>
            <div className={`bih-flow-card tone-${tone}`}>
              <div className="bih-flow-title">{step.title}</div>
              <div className="bih-flow-val tabular">{formatValue(row[step.value_field], step.format || 'currency')}</div>
              {step.sub_label && <div className="bih-flow-sub">{step.sub_label}</div>}
              {pillText && <div className="bih-flow-pill tabular">{pillText}</div>}
            </div>
            {step.operator_after && (
              <div className="bih-flow-op" aria-hidden="true">
                {step.operator_after}
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
