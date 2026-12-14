import { useEffect, useRef } from 'react';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { interpolateRowTemplate } from '../runtime/format';
import { renderSafeMarkdownInto } from '../runtime/sanitize';

export function InsightMarkdownBlock({
  widget,
  data,
  insights,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  insights: Record<string, string>;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const slot = widget.slot as string | undefined;
  const variant = (widget.variant as 'callout' | 'banner' | 'subtle') || 'callout';
  const tpl = widget.template as string | undefined;

  const markdown = tpl
    ? interpolateRowTemplate(tpl, data?.rows?.[0])
    : data?.markdown ||
      (widget.markdown as string | undefined) ||
      (slot ? insights[slot] : '') ||
      '_暂无结论文案，请通过 `insight set` 更新。_';

  const badge = String(widget.badge || '诊断');
  const refs = (widget.lineage_refs as string[]) || [];

  useEffect(() => {
    if (bodyRef.current && variant === 'callout') {
      void renderSafeMarkdownInto(bodyRef.current, markdown);
    }
  }, [markdown, variant]);

  if (variant === 'banner') {
    return <div className="bih-banner tabular">{markdown}</div>;
  }

  if (variant === 'subtle') {
    return <p className="bih-subtle-note tabular">{markdown}</p>;
  }

  return (
    <div className="insight-callout">
      <span className="insight-badge">{badge}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div ref={bodyRef} className="insight-body" />
        {refs.length > 0 && (
          <div className="insight-refs">
            {refs.map((r) => (
              <span key={r} className="bih-pill bih-pill-neutral" style={{ fontSize: '11px' }}>
                溯源: {r}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
