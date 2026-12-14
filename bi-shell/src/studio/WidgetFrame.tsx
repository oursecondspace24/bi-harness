import { useDraggable, useDroppable } from '@dnd-kit/core';
import { useState, type ReactNode } from 'react';
import type { WidgetSpec } from '../types';
import { refreshWidget, saveWidget, useCanvas, insertWidget, deleteWidget } from './canvasStore';
import { confirmAction } from '../platform/bridge';
import { IconMore, IconRefresh } from '../components/Icons';

export function WidgetFrame({
  widget: w,
  children,
  inspect,
  reference,
}: {
  widget: WidgetSpec;
  children: ReactNode;
  inspect: (w: WidgetSpec) => void;
  reference: (w: WidgetSpec) => void;
}) {
  const editing = useCanvas((s) => s.editing),
    chosen = useCanvas((s) => s.selected === w.id),
    target = useCanvas((s) => s.target === w.id),
    error = useCanvas((s) => s.errors[w.id]);
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: w.id, disabled: !editing });
  const drop = useDroppable({ id: w.id, disabled: !editing });
  const [size, setSize] = useState<{ span: number; height?: number } | null>(null);
  const chart = [
    'cohort_heatmap',
    'distribution_hist',
    'trend_dual_axis',
    'funnel_conversion',
    'segment_matrix',
    'horizontal_bar',
    'stacked_breakdown',
    'echarts_custom',
  ].includes(w.type);
  const full = w.type === 'control_bar' || w.variant === 'banner';
  return (
    <div
      ref={(n) => {
        setNodeRef(n);
        drop.setNodeRef(n);
      }}
      data-widget-id={w.id}
      className={`studio-frame ${chosen ? 'chosen' : ''} ${target ? 'target' : ''} ${isDragging ? 'moving' : drop.isOver ? 'destination' : ''}`}
      style={{ gridColumn: `span ${full ? 12 : size?.span || w.span || 12}`, minHeight: size?.height }}
      onClick={(e) => {
        if (editing && !(e.target as Element).closest('button,input,select,summary,a,textarea,details')) inspect(w);
      }}
    >
      <div className="frame-tools">
        {editing && (
          <button type="button" className="grip" title="拖动排序" {...attributes} {...listeners}>
            ⠿
          </button>
        )}
        <button type="button" onClick={() => reference(w)} title={`引用 ${w.title}`}>
          @ 引用
        </button>
        <button type="button" onClick={() => inspect(w)}>
          属性
        </button>
        <button type="button" title="刷新此组件" onClick={() => void refreshWidget(w.id)}>
          <IconRefresh size={13} />
        </button>
        <details
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
          }}
        >
          <summary aria-label="组件操作">
            <IconMore />
          </summary>
          <div className="st-menu" onClick={(e) => e.currentTarget.parentElement!.removeAttribute('open')}>
            <button onClick={() => inspect(w)}>查看数据与查询</button>
            <button onClick={() => void insertWidget({ ...w, title: `${w.title} · 副本` })}>复制组件</button>
            <button
              className="danger"
              onClick={async () => {
                const { pid, revisions } = useCanvas.getState();
                if ((await confirmAction(`删除「${w.title}」？`)) && pid === useCanvas.getState().pid)
                  void deleteWidget(w.id, revisions[w.id]);
              }}
            >
              删除组件
            </button>
          </div>
        </details>
      </div>
      {children}
      {((w.type === 'control_bar' && !(w.controls as unknown[])?.length) ||
        (w.type === 'metric_flow' && !(w.steps as unknown[])?.length) ||
        (w.type === 'kpi_strip' && !(w.items as unknown[])?.length)) && (
        <button className="frame-empty" onClick={() => inspect(w)}>
          配置「{w.title}」
        </button>
      )}
      {error && (
        <div role="alert" className="widget-error">
          {error} <button onClick={() => void refreshWidget(w.id)}>重试</button>
        </div>
      )}
      {editing && !full && (
        <button
          type="button"
          title="拖动调节大小"
          className="frame-resize"
          onPointerDown={(e) => {
            const revision = useCanvas.getState().revisions[w.id];
            const grip = e.currentTarget;
            grip.setPointerCapture(e.pointerId);
            const grid = grip.parentElement!.parentElement!;
            const step = (grid.clientWidth + parseFloat(getComputedStyle(grid).columnGap || '0')) / 12;
            const x = e.clientX,
              y = e.clientY;
            let value: { span: number; height?: number } | null = null;
            grip.onpointermove = (ev) => {
              value = {
                span: Math.max(1, Math.min(12, (w.span || 12) + Math.round((ev.clientX - x) / step))),
                ...(chart ? { height: Math.max(120, (w.height || 300) + Math.round(ev.clientY - y)) } : {}),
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
        <span className="frame-size">
          {size.span} / 12 {size.height ? `· ${size.height}px` : ''}
        </span>
      )}
    </div>
  );
}
