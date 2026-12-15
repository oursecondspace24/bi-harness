import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
  pointerWithin,
  type CollisionDetection,
  type DragMoveEvent,
  DragOverlay,
} from '@dnd-kit/core';
import React, { useState, useEffect, useMemo } from 'react';
import { cardIndex, cardPath, isContainer } from '../components/CardNodes';
import { Select } from '../components/ui';
import { PageCanvas } from '../components/PageCanvas';
import type { WidgetSpec, CustomComponentSpec, MetricTreeData } from '../types';
import { WidgetFrame } from './WidgetFrame';
import { RawCardFrame } from './RawCardFrame';
import { NativeDialog } from './NativeDialog';
import { AddWidget } from './WidgetInspector';
import { useCanvas, applyFilters, moveWidget, editTree, setCanvas, mutate } from './canvasStore';
import { IconPlus, IconLayers } from '../components/Icons';

const infoKeys = {
  title: '看板标题',
  subtitle: '副标题',
  org_badge: '组织标识',
  data_range: '数据周期说明',
  caliber_note: '口径说明',
};
type BoardInfo = Record<keyof typeof infoKeys, string> & { metadata_revision: string };

// A pointer inside overlapping drop targets belongs to the deepest card.
const cardCollision: CollisionDetection = (args) => {
  if (!args.pointerCoordinates) return closestCenter(args);
  const hits = pointerWithin(args);
  const area = (id: string | number) => {
    const r = args.droppableRects.get(id);
    return r ? r.width * r.height : Infinity;
  };
  return hits.sort((a, b) => area(a.id) - area(b.id));
};

export function cardPlacement(event: Pick<DragMoveEvent, 'activatorEvent' | 'delta' | 'over'>, target: WidgetSpec) {
  if (target.hero_card) return '';
  const { over, activatorEvent, delta } = event;
  if (!over || !('clientY' in activatorEvent)) return 'after';
  const y = Number(activatorEvent.clientY) + delta.y - over.rect.top;
  const edge = Math.min(20, over.rect.height / 4);
  if (isContainer(target) && y > edge && y < over.rect.height - edge) return 'inside';
  return y < over.rect.height / 2 ? 'before' : 'after';
}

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
  const { page, byId, selected, results, loading, filters, editing, focus, history, busy, notice, metadataRevision } =
    useCanvas();
  const current = selected ? byId[selected] : undefined;
  const path = cardPath(current, byId);
  const children = useMemo(() => cardIndex(page?.widgets || []), [page?.widgets]);
  const [insertInto, setInsertInto] = useState('');
  const toggle = () => setCanvas({ editing: !editing, selected: null });
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        !page ||
        focus ||
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing ||
        (e.target as Element)?.closest?.('input,textarea,select,[contenteditable],dialog') ||
        document.querySelector('dialog[open]')
      )
        return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        toggle();
      }
      if (editing && e.key === 'Escape') setCanvas(current ? { selected: null } : { editing: false });
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [page, focus, editing, current]);
  const [info, setInfo] = useState<BoardInfo | null>(null);
  const [add, setAdd] = useState(false);
  const [drag, setDrag] = useState('');
  const [placement, setPlacement] = useState('');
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
      studioMode={!focus && editing}
      selectionPath={!focus && editing ? path.map((w) => w.id) : []}
      lockedWidgetId={!focus && editing ? lock : undefined}
      metricTree={tree}
      customComponents={custom}
      loadingWidgetIds={!focus && editing ? loading : undefined}
      frame={(w, child) =>
        focus ? (
          <RawCardFrame widget={w} reference={reference}>
            {child}
          </RawCardFrame>
        ) : (
              <WidgetFrame
                widget={w}
                inspect={inspect}
                reference={reference}
                placement={placement}
                inSelection={editing && !!current && current.id !== w.id && cardPath(w, byId).includes(current)}
                addChild={() => {
                  setInsertInto(w.id);
                  setAdd(true);
                }}
              >
                {child}
              </WidgetFrame>
        )
      }
    />
  );
  if (focus) return <div className="st-dashboard">{node}</div>;
  function layers(parent: string, level: number): React.ReactNode {
    const siblings = children.get(parent);
    if (!siblings) return null;
    // Only the layer picker is reordered. Drag indices use the persisted order.
    const ordered = parent ? siblings : [...siblings].sort((a, b) => Number(!!b.hero_card) - Number(!!a.hero_card));
    return ordered.map((w) => (
      <React.Fragment key={w.id}>
        <option value={w.id}>
          {'　'.repeat(level)}
          {w.hero_card ? '页首 · ' : isContainer(w) ? '▧ ' : ''}
          {w.title || w.id}
        </option>
        {layers(w.id, level + 1)}
      </React.Fragment>
    ));
  }
  function locate(w: WidgetSpec) {
    setCanvas({ selected: w.id, editing: true });
    const selector = `[data-widget-id="${CSS.escape(w.id)}"]`;
    requestAnimationFrame(() => {
      if (useCanvas.getState().selected === w.id) document.querySelector(selector)?.scrollIntoView({ block: 'center' });
    });
  }
  const last = page.widgets.find((w) => w.id === history.widget_id);
  return (
    <div className="st-dashboard">
      {!focus && (
        <div className="canvas-tools" data-editor-only="">
          <button aria-pressed={editing} title="编辑布局 · ⌘/Ctrl + E" onClick={toggle}>
            {editing ? '完成编辑' : '编辑布局'}
          </button>
          <button
            onClick={() => {
              setInsertInto(isContainer(current) ? current!.id : current?.parent_id || '');
              setAdd(true);
            }}
          >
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
          {editing && (
            <Select
              aria-label="卡片层级"
              value={selected || ''}
              onChange={(e) => {
                const w = byId[e.target.value];
                if (w) locate(w);
              }}
            >
              <option value="">卡片层级</option>
              {layers('', 0)}
            </Select>
          )}
          {last && !editing && (
            <button title="定位最近更新的组件" onClick={() => locate(last)}>
              最近更新 · {last.title}
            </button>
          )}
        </div>
      )}
      {editing && current && (
        <nav className="card-crumbs" data-editor-only="" aria-label="卡片路径">
          {path.map((w) => (
            <button type="button" key={w.id} aria-current={w === current} onClick={() => locate(w)}>
              {w.title}
            </button>
          ))}
          {current.parent_id && (
            <button type="button" onClick={() => void editTree(current, 'move', null)}>
              移到顶层
            </button>
          )}
        </nav>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={cardCollision}
        onDragStart={(e) => {
          setDrag(String(e.active.id));
          setPlacement('');
        }}
        onDragMove={(event) => {
          const dest = event.over && byId[String(event.over.id)];
          setPlacement(dest ? cardPlacement(event, dest) : '');
        }}
        onDragCancel={() => setDrag('')}
        onDragEnd={(event) => {
          const { active, over } = event;
          setDrag('');
          if (!over || active.id === over.id) return;
          const w = byId[String(active.id)],
            dest = byId[String(over.id)];
          if (!w || !dest || w.hero_card || dest.hero_card || cardPath(dest, byId).includes(w)) return;
          const point = cardPlacement(event, dest);
          if (point === 'inside') {
            void editTree(w, 'move', dest.id);
            return;
          }
          const siblings = children.get(dest.parent_id || '') || [];
          if ((w.parent_id || '') === (dest.parent_id || '')) {
            const from = siblings.indexOf(w),
              to = siblings.indexOf(dest);
            if (to - Number(from < to) + Number(point === 'after') !== from)
              void moveWidget(w.id, dest.id, point === 'after');
          } else void editTree(w, 'move', dest.parent_id || null, siblings.indexOf(dest) + Number(point === 'after'));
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
        key={`${page.project_id}:${insertInto}`}
        parentId={insertInto}
        open={add}
        close={() => setAdd(false)}
        select={inspect}
        componentIds={Object.keys(custom)}
      />
    </div>
  );
}
