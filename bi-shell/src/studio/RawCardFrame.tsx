import type { ReactNode } from 'react';
import type { WidgetSpec } from '../types';
import { cardStyle } from '../components/CardNodes';
import { useReferenceHold } from './useReferenceHold';

export function RawCardFrame({
  widget,
  children,
  reference,
}: {
  widget: WidgetSpec;
  children: ReactNode;
  reference: (widget: WidgetSpec) => void;
}) {
  const { showReference, onPointerDown, onClickCapture, dismissReference } = useReferenceHold(true, () =>
    reference(widget),
  );

  return (
    <div
      id={widget.section_card ? `section-${widget.section}` : undefined}
      data-widget-id={widget.id}
      data-section-card={widget.section_card ? '' : undefined}
      className={`bih-raw-hold-frame bih-card-frame bih-node-${widget.type} ${widget.section_card ? 'bih-section-card' : ''}`}
      style={cardStyle(widget)}
      onPointerDown={onPointerDown}
      onClickCapture={onClickCapture}
    >
      {showReference && (
        <button
          type="button"
          data-editor-only=""
          data-card-reference-action=""
          className="bih-reference-hold"
          aria-label={`引用卡片 ${widget.title}`}
          title={`引用卡片 ${widget.title}`}
          onClick={(event) => {
            event.stopPropagation();
            dismissReference();
            reference(widget);
          }}
        >
          引用卡片
        </button>
      )}
      {children}
    </div>
  );
}
