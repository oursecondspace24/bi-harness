import { useDraggable, useDroppable } from "@dnd-kit/core";
import { useState, type ReactNode } from "react";
import type { WidgetSpec } from "../types";
import {
  refreshWidget,
  saveWidget,
  useCanvas,
  editTree,
  setCanvas,
} from "./canvasStore";
import { cardStyle, isContainer } from "../components/CardNodes";
import { CardCaptureActions } from "./PreviewBridge";
import { IconMore, IconRefresh } from "../components/Icons";
import { useReferenceHold } from "./useReferenceHold";

export function WidgetFrame({
  widget: w,
  children,
  inspect,
  reference,
  inSelection,
  placement,
  addChild,
}: {
  inSelection?: boolean;
  placement?: string;
  addChild: () => void;
  widget: WidgetSpec;
  children: ReactNode;
  inspect: (w: WidgetSpec) => void;
  reference: (w: WidgetSpec) => void;
}) {
  const editing = useCanvas((s) => s.editing),
    chosen = useCanvas((s) => s.selected === w.id),
    target = useCanvas((s) => s.target === w.id),
    error = useCanvas((s) => s.errors[w.id]);
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: w.id,
    disabled: !editing,
  });
  const drop = useDroppable({ id: w.id, disabled: !editing });
  const [size, setSize] = useState<{ span: number; height?: number } | null>(
    null,
  );
  const { showReference, onPointerDown, onClickCapture, dismissReference } =
    useReferenceHold(!editing, () => reference(w));
  const chart = [
    "cohort_heatmap",
    "distribution_hist",
    "trend_dual_axis",
    "funnel_conversion",
    "segment_matrix",
    "horizontal_bar",
    "stacked_breakdown",
    "echarts_custom",
  ].includes(w.type);
  const full = w.type === "control_bar" || w.variant === "banner";
  return (
    <div
      ref={(n) => {
        setNodeRef(n);
        drop.setNodeRef(n);
      }}
      id={w.section_card ? `section-${w.section}` : undefined}
      data-widget-id={w.id}
      data-placement={drop.isOver ? placement : undefined}
      className={`${editing ? "studio-frame editing-frame" : "bih-preview-hold-frame"} bih-card-frame bih-node-${w.type} ${w.section_card ? "bih-section-card" : ""} ${inSelection ? "in-selection" : ""} ${chosen ? "chosen" : ""} ${target ? "target" : ""} ${isDragging ? "moving" : drop.isOver ? "destination" : ""}`}
      data-section-card={w.section_card ? "" : undefined}
      style={{
        ...cardStyle(w, size?.span),
        ...(size?.height ? { minHeight: size.height } : {}),
      }}
      onPointerDown={onPointerDown}
      onClickCapture={onClickCapture}
      onClick={(e) => {
        if (!editing) return;
        e.stopPropagation();
        if (!(e.target as Element).closest("[data-editor-only]"))
          setCanvas({ selected: w.id });
      }}
    >
      {!editing && showReference && (
        <button
          type="button"
          data-editor-only=""
          data-card-reference-action=""
          className="bih-reference-hold"
          aria-label={`引用卡片 ${w.title}`}
          title={`引用卡片 ${w.title}`}
          onClick={(event) => {
            event.stopPropagation();
            dismissReference();
            reference(w);
          }}
        >
          引用卡片
        </button>
      )}
      {chosen && editing && (
        <div
          data-editor-only=""
          className="frame-tools"
          role="toolbar"
          aria-label={`编辑 ${w.title}`}
        >
          <button
            type="button"
            className="grip"
            title="拖动排序或放入容器"
            {...attributes}
            {...listeners}
          >
            ⠿
          </button>
          <button
            type="button"
            onClick={() => reference(w)}
            title={`引用卡片 ${w.title}`}
          >
            引用卡片
          </button>
          <button type="button" onClick={() => inspect(w)}>
            属性
          </button>
          {isContainer(w) && (
            <button type="button" onClick={addChild}>
              ＋ 子项
            </button>
          )}
          <details
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget))
                e.currentTarget.open = false;
            }}
          >
            <summary aria-label="卡片操作">
              <IconMore />
            </summary>
            <div
              className="st-menu"
              onClick={(e) =>
                e.currentTarget.parentElement!.removeAttribute("open")
              }
            >
              <CardCaptureActions widget={w} />
              {w.query && (
                <button type="button" onClick={() => void refreshWidget(w.id)}>
                  <IconRefresh size={13} />
                  刷新数据
                </button>
              )}
              <button onClick={() => void editTree(w, "copy")}>复制卡片</button>
              <button
                className="danger"
                onClick={() => void editTree(w, "delete")}
              >
                删除卡片
              </button>
            </div>
          </details>
        </div>
      )}
      {children}
      {editing &&
        ((w.type === "control_bar" && !(w.controls as unknown[])?.length) ||
          (w.type === "metric_flow" && !(w.steps as unknown[])?.length) ||
          (w.type === "kpi_strip" && !(w.items as unknown[])?.length) ||
          (w.type === "image" && !w.src)) && (
          <button
            data-editor-only=""
            className="frame-empty"
            onClick={() => inspect(w)}
          >
            配置「{w.title}」
          </button>
        )}
      {editing && error && (
        <div data-editor-only="" className="widget-error">
          {" "}
          <button onClick={() => void refreshWidget(w.id)}>重试</button>
        </div>
      )}
      {editing && chosen && !full && (
        <button
          type="button"
          data-editor-only=""
          title="拖动调节大小"
          className="frame-resize"
          onPointerDown={(e) => {
            const revision = useCanvas.getState().revisions[w.id];
            const grip = e.currentTarget;
            grip.setPointerCapture(e.pointerId);
            const grid = grip.parentElement!.parentElement!;
            const step = Math.max(
              1,
              (grid.clientWidth +
                (parseFloat(getComputedStyle(grid).columnGap) || 0)) /
                12,
            );
            const x = e.clientX,
              y = e.clientY;
            let value: { span: number; height?: number } | null = null;
            grip.onpointermove = (ev) => {
              value = {
                span: Math.max(
                  1,
                  Math.min(
                    12,
                    (w.span || 12) + Math.round((ev.clientX - x) / step),
                  ),
                ),
                ...(chart
                  ? {
                      height: Math.max(
                        120,
                        (w.height || 300) + Math.round(ev.clientY - y),
                      ),
                    }
                  : {}),
              };
              setSize(value);
            };
            const end = () => {
              grip.onpointermove = null;
              grip.onpointerup = null;
              grip.onpointercancel = null;
              setSize(null);
            };
            grip.onpointerup = () => {
              if (value) void saveWidget(w, value, false, revision);
              end();
            };
            grip.onpointercancel = end;
          }}
        >
          ◢
        </button>
      )}
      {size && (
        <span data-editor-only="" className="frame-size">
          {size.span} / 12 {size.height ? `· ${size.height}px` : ""}
        </span>
      )}
    </div>
  );
}
