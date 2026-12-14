import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
  DragOverlay,
} from '@dnd-kit/core';
import { useState } from 'react';
import { PageCanvas } from '../components/PageCanvas';
import type { WidgetSpec, CustomComponentSpec, MetricTreeData } from '../types';
import { WidgetFrame } from './WidgetFrame';
import { NativeDialog } from './NativeDialog';
import { AddWidget } from './WidgetInspector';
import { useCanvas, applyFilters, moveWidget, setCanvas, mutate } from './canvasStore';
import { IconPlus, IconLayers } from '../components/Icons';

const infoKeys = {
  title: '看板标题',
  subtitle: '副标题',
  org_badge: '组织标识',
  data_range: '数据周期说明',
  caliber_note: '口径说明',
};
type BoardInfo = Record<keyof typeof infoKeys, string> & { metadata_revision: string };

export function StudioCanvas({
  inspect,
  reference,
  catalog,
  custom,
  tree,
  lock,
}: {
  inspect: (w: WidgetSpec) => void;
  reference: (w: WidgetSpec) => void;
  catalog: () => void;
  custom: Record<string, CustomComponentSpec>;
  tree?: MetricTreeData | null;
  lock?: string | null;
}) {
  const { page, results, loading, filters, editing, focus, history, busy, notice, metadataRevision } = useCanvas();
  const [info, setInfo] = useState<BoardInfo | null>(null);
  const [add, setAdd] = useState(false);
  const [drag, setDrag] = useState('');
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor),
  );
  if (!page) return null;
  const node = (
    <PageCanvas
      page={page}
      widgetData={results}
      activeFilters={filters}
      onApplyFilters={applyFilters}
      studioMode={!focus}
      lockedWidgetId={lock}
      metricTree={tree}
      customComponents={custom}
      loadingWidgetIds={loading}
      frame={
        focus
          ? undefined
          : (w, child) => (
              <WidgetFrame widget={w} inspect={inspect} reference={reference}>
                {child}
              </WidgetFrame>
            )
      }
    />
  );
  const last = page.widgets.find((w) => w.id === history.widget_id);
  return (
    <div className="st-dashboard">
      {!focus && (
        <div className="canvas-tools">
          <button aria-pressed={editing} onClick={() => setCanvas({ editing: !editing, selected: null })}>
            {editing ? '完成编辑' : '编辑布局'}
          </button>
          <button onClick={() => setAdd(true)}>
            <IconPlus size={14} />
            组件
          </button>
          <button
            onClick={() =>
              setInfo({
                metadata_revision: metadataRevision,
                title: page.title,
                subtitle: page.subtitle || '',
                org_badge: page.org_badge || '',
                data_range: page.data_range || '',
                caliber_note: page.caliber_note || '',
              })
            }
          >
            看板信息
          </button>
          <button onClick={catalog}>
            <IconLayers size={15} />
            组件库
          </button>
          <span />
          {last && (
            <button
              title="定位最近更新的组件"
              onClick={() => {
                document
                  .querySelector(`[data-widget-id="${CSS.escape(last.id)}"]`)
                  ?.scrollIntoView({ block: 'center' });
                setCanvas({ selected: last.id });
              }}
            >
              最近更新 · {last.title}
            </button>
          )}
        </div>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={(e) => setDrag(String(e.active.id))}
        onDragCancel={() => setDrag('')}
        onDragEnd={({ active, over }) => {
          setDrag('');
          if (!over) return;
          const ids = page.widgets.map((w) => w.id);
          void moveWidget(
            String(active.id),
            String(over.id),
            ids.indexOf(String(active.id)) < ids.indexOf(String(over.id)),
          );
        }}
      >
        {node}
        <DragOverlay>
          {drag && <div className="drag-label">{page.widgets.find((w) => w.id === drag)?.title}</div>}
        </DragOverlay>
      </DndContext>
      <NativeDialog
        title="看板信息"
        open={!!info}
        onClose={() => setInfo(null)}
        footer={
          <button
            className="cdx-btn cdx-btn-dark"
            disabled={!info?.title.trim() || !!busy}
            onClick={async () => {
              if (await mutate('/canvas/info', 'PATCH', info)) setInfo(null);
            }}
          >
            保存
          </button>
        }
      >
        {info &&
          Object.entries(infoKeys).map(([key, label]) => (
            <label key={key} className="prop">
              {label}
              <input
                value={info[key as keyof BoardInfo]}
                onChange={(e) => setInfo({ ...info, [key]: e.target.value })}
              />
            </label>
          ))}
        {info && notice && <div role="alert">{notice}</div>}
      </NativeDialog>
      <AddWidget
        key={page.project_id}
        open={add}
        close={() => setAdd(false)}
        select={inspect}
        componentIds={Object.keys(custom)}
      />
      {focus && loading.size > 0 && <small>正在刷新…</small>}
    </div>
  );
}
