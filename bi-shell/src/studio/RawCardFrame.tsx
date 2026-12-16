import type { ReactNode } from 'react';
import type { WidgetSpec } from '../types';
import { cardFrameProps, cardStyle } from '../components/CardNodes';
import { attachCardScreenshot } from './PreviewBridge';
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
  const { showReference, anchor, onPointerDown, onContextMenu, onClickCapture, dismissReference } = useReferenceHold(
    true,
    () => reference(widget),
  );
  const Frame = widget.hero_card ? 'header' : 'div';

  return (
    <Frame
      {...cardFrameProps(widget, 'bih-raw-hold-frame')}
      style={cardStyle(widget)}
      onPointerDown={onPointerDown}
      onContextMenu={onContextMenu}
      onClickCapture={onClickCapture}
    >
      {showReference && (
        <div
          role="menu"
          data-editor-only=""
          data-card-reference-action=""
          className="bih-reference-hold bih-reference-menu"
          style={anchor ? { left: anchor.x, top: anchor.y, right: 'auto' } : undefined}
        >
          <button
            type="button"
            data-editor-only=""
            data-card-reference-action=""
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
          <button
            type="button"
            data-editor-only=""
            data-card-reference-action=""
            aria-label={`引用并截图 ${widget.title}`}
            title={`引用并截取 ${widget.title} 的 PNG 附图`}
            onClick={(event) => {
              event.stopPropagation();
              dismissReference();
              reference(widget);
              void attachCardScreenshot(widget);
            }}
          >
            引用并截图
          </button>
        </div>
      )}
      {children}
    </Frame>
  );
}
