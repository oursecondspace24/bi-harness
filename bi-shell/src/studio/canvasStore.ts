import { create } from 'zustand';
import { embedded, confirmAction, apiFetch, apiUrl } from '../platform/bridge';
import type { HtmlSubcardInfo } from '../blocks/HtmlCard';
import { diffFilterKeys, getWidgetFilterDependencies, resolveFilterDefaults } from '../runtime/queryCompiler';
import type { GlobalFilterSpec, PageSpec, WidgetQueryResult, WidgetSpec } from '../types';

type Filters = Record<string, unknown>;
type History = { undo?: string; redo?: string; widget_id?: string };
type Delta = {
  kind: string;
  fields?: Partial<PageSpec>;
  metadata_revision?: string;
  widget_id: string;
  refresh: string;
  action: string;
  revision: string;
  order?: string[];
  group_id?: string;
};
type ResponseWidget = { widget: WidgetSpec; revision: string; result?: WidgetQueryResult; group_id?: string };
export type CanvasSnapshot = {
  document_id?: string;
  project_id: string;
  metadata_revision: string;
  page: PageSpec | null;
  revisions: Record<string, string>;
  change_cursor: number;
  history: History;
};
export type CanvasState = {
  pid: string;
  documentId: string;
  byId: Record<string, WidgetSpec>;
  positions: Map<string, number>;
  metadataRevision: string;
  page: PageSpec | null;
  filters: Filters;
  results: Record<string, WidgetQueryResult>;
  revisions: Record<string, string>;
  loading: Set<string>;
  errors: Record<string, string>;
  history: History;
  cursor: number;
  selected: string | null;
  target: string | null;
  targetSubcard: HtmlSubcardInfo | null;
  editing: boolean;
  focus: boolean;
  notice: string;
  busy: number;
  conflict?: { current: WidgetSpec; draft: unknown };
};
function empty(): CanvasState {
  return {
    pid: '',
    documentId: '',
    byId: {},
    positions: new Map(),
    metadataRevision: '',
    page: null,
    filters: {},
    results: {},
    revisions: {},
    loading: new Set(),
    errors: {},
    history: {},
    cursor: 0,
    selected: null,
    target: null,
    targetSubcard: null,
    editing: false,
    focus: false,
    notice: '',
    busy: 0,
  };
}
export const useCanvas = create<CanvasState>(() => empty());
const get = useCanvas.getState;
export function setCanvas(
  partial: Partial<CanvasState> | ((state: CanvasState) => Partial<CanvasState>),
  replace?: boolean,
) {
  if (replace) {
    useCanvas.setState(partial as CanvasState, true);
    return;
  }
  useCanvas.setState((state) => {
    const next = typeof partial === 'function' ? partial(state) : partial;
    if ('target' in next && !('targetSubcard' in next) && next.target !== state.target) {
      return { ...next, targetSubcard: null };
    }
    return next;
  });
}

// An inspector edit can still be debounced when the user presses Mod+S. Blurring
// flushes it synchronously; wait for the PATCH response before reading the revision.
export async function settleCanvas() {
  const token = epoch;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest('.inspector')) active.blur();
  if (get().busy) {
    await new Promise<void>((resolve) => {
      const stop = useCanvas.subscribe((state) => {
        if (state.busy) return;
        stop();
        resolve();
      });
    });
  }
  if (token !== epoch) return false;
  if (get().conflict || get().notice) return false;
  if (document.querySelector('.inspector [aria-invalid="true"]')) throw Error('请先修正属性面板中的输入错误。');
  return true;
}
export function path(pid: string, did = '') {
  return `/api/projects/${encodeURIComponent(pid)}` + (did ? `/documents/${did}` : '');
}
export function canvasPath(pid: string) {
  return path(pid, get().pid === pid ? get().documentId : '');
}
function indexed(widgets: WidgetSpec[]) {
  return {
    byId: Object.fromEntries(widgets.map((w) => [w.id, w])),
    positions: new Map(widgets.map((w, i) => [w.id, i])),
  };
}
export async function request<T>(url: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const r = await apiFetch(url, {
    method,
    signal,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data || (data.error && data.kind !== 'missing') || data.status === 'error' || data.ok === false)
    throw Object.assign(new Error(data?.message || data?.detail || data?.error || `HTTP ${r.status}`), {
      current: data?.details?.current,
    });
  return data as T;
}
function controls(page: PageSpec | null) {
  return [
    ...(page?.global_filters || []),
    ...Object.values(page?.section_controls || {}).flat(),
    ...(page?.widgets || []).flatMap((w) => (w.type === 'control_bar' ? (w.controls as GlobalFilterSpec[]) || [] : [])),
    ...(page?.widgets || [])
      .filter((w) => w.type === 'input')
      .map((w) => ({ id: String(w.filter_id || w.id), default: undefined })),
  ];
}
export function defaults(page: PageSpec | null) {
  const filters: Filters = {};
  for (const c of controls(page)) if (c.default != null) filters[c.id] = c.default;
  return resolveFilterDefaults(filters, page?.data_date);
}
// Keep active choices through page reloads, but not removed controls or stale defaults.
function reconcileFilters(previous: CanvasState, page: PageSpec | null) {
  const before = defaults(previous.page),
    next = defaults(page);
  for (const c of controls(page))
    if (c.id in previous.filters && JSON.stringify(previous.filters[c.id]) !== JSON.stringify(before[c.id]))
      next[c.id] = previous.filters[c.id];
  return next;
}
function resultKey(w: WidgetSpec) {
  const sparks = Array.isArray(w.items)
    ? w.items.filter((t) => t?.sparkline_view).map((t) => [t.field, t.sparkline_view, t.sparkline_x, t.sparkline_y])
    : [];
  return JSON.stringify([w.query, w.rows, w.slot, w.markdown, w.source, w.type === 'lineage_graph', sparks]);
}
export async function checkDisk(pid: string) {
  const state = get();
  const token = epoch;
  const data = await request<{ order: string[]; revisions: Record<string, string>; metadata_revision: string }>(
    `${canvasPath(pid)}/changes/check`,
  );
  if (token !== epoch || pid !== get().pid || state.busy || get().busy) return false;
  const widgets = get().page?.widgets || [];
  return (
    data.metadata_revision !== get().metadataRevision ||
    data.order.length !== widgets.length ||
    widgets.some((w, i) => data.order[i] !== w.id || get().revisions[w.id] !== data.revisions[w.id])
  );
}
let epoch = 0;
let changes: Pick<EventSource, 'onmessage' | 'close'> | undefined;
let bulk: AbortController | undefined;
const pending = new Map<string, AbortController>();
function abort(id: string) {
  pending.get(id)?.abort();
  pending.delete(id);
}
export function clearCanvas() {
  epoch++;
  changes?.close();
  bulk?.abort();
  for (const id of pending.keys()) abort(id);
  setCanvas(empty(), true);
}
export function initCanvas(s: CanvasSnapshot, reload: () => void) {
  const previous = get();
  const same = previous.pid === s.project_id && previous.documentId === (s.document_id || '');
  clearCanvas();
  const token = epoch;
  const page = s.page;
  const filters = same ? reconcileFilters(previous, page) : defaults(page);
  const live = (id: string | null) => (id && page?.widgets.some((w) => w.id === id) ? id : null);
  setCanvas({
    pid: s.project_id,
    documentId: s.document_id || '',
    ...indexed(page?.widgets || []),
    metadataRevision: s.metadata_revision,
    page,
    filters,
    revisions: s.revisions || {},
    history: s.history || {},
    cursor: s.change_cursor || 0,
    ...(same
      ? {
          selected: live(previous.selected),
          target: live(previous.target),
          targetSubcard: live(previous.target) ? previous.targetSubcard : null,
          editing: previous.editing,
          results: previous.results,
          focus: previous.focus,
        }
      : {}),
  });
  changes = embedded?.changes(s.change_cursor || 0) ?? new EventSource(
    apiUrl(`${path(s.project_id, s.document_id)}/changes/stream?after=${s.change_cursor || 0}`),
  );
  let chain = Promise.resolve();
  changes.onmessage = (msg) => {
    const batch = JSON.parse(msg.data);
    chain = chain
      .then(async () => {
        if (epoch !== token) return;
        if (batch.reset || batch.events.some((e: Delta) => e.kind === 'page')) {
          reload();
          return;
        }
        for (const ev of batch.events as Delta[]) {
          if (epoch !== token) return;
          if (ev.kind === 'datasets') refreshViews(new Set((ev as Delta & { names: string[] }).names));
          if (
            ev.kind === 'saved' ||
            ev.kind === 'datasets' ||
            ev.kind === 'widget' ||
            ev.kind === 'display' ||
            ev.kind === 'layout'
          )
            window.dispatchEvent(new CustomEvent('bih-board-changed'));
          if (ev.kind === 'display' && ev.metadata_revision) {
            const page = get().page;
            if (page) setCanvas({ page: { ...page, ...ev.fields }, metadataRevision: ev.metadata_revision });
          }
          if (ev.kind === 'widget' && ev.action === 'deleted') removeLocal(ev.widget_id);
          else if (ev.kind === 'widget' && get().revisions[ev.widget_id] !== ev.revision) {
            const item = await request<ResponseWidget>(
              `${path(s.project_id, s.document_id)}/widgets/${encodeURIComponent(ev.widget_id)}`,
            );
            if (epoch !== token) return;
            install(item);
          }
          if (ev.order) sortLocal(ev.order);
        }
        setCanvas({ history: batch.history ?? get().history, cursor: batch.cursor });
      })
      .catch(() => {
        if (epoch === token) reload();
      });
  };
  if (page?.widgets.length) {
    const initial = get().filters;
    bulk = new AbortController();
    for (const w of page.widgets) pending.set(w.id, new AbortController());
    const markers = new Map(pending);
    setCanvas({ loading: new Set(markers.keys()) });
    void request<{ results: Record<string, WidgetQueryResult> }>(
      `${path(s.project_id, s.document_id)}/query_all`,
      'POST',
      { active_global_filters: initial },
      bulk.signal,
    )
      .then(({ results }) => {
        if (epoch !== token) return;
        const next = { ...get().results },
          errors = { ...get().errors };
        for (const [id, marker] of markers) {
          if (marker.signal.aborted || pending.get(id) !== marker) continue;
          pending.delete(id);
          if (results[id]?.error) errors[id] = results[id].error!;
          next[id] = results[id];
        }
        setCanvas({ results: next, loading: new Set(pending.keys()), errors });
      })
      .catch((e) => {
        if (epoch === token) {
          for (const [id, m] of markers) if (pending.get(id) === m) abort(id);
          setCanvas({ notice: e.message, loading: new Set(pending.keys()) });
        }
      });
  }
}
function sortLocal(order: string[]) {
  const { page } = get();
  if (!page) return;
  const rank = new Map(order.map((v, i) => [v, i]));
  const widgets = [...page.widgets].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  setCanvas({ page: { ...page, widgets }, ...indexed(widgets) });
}
function removeLocal(id: string) {
  const prev = get();
  const { page, results, revisions, target, selected, errors } = prev;
  if (!page) return;
  abort(id);
  const r = { ...results },
    v = { ...revisions },
    e = { ...errors };
  delete r[id];
  delete v[id];
  delete e[id];
  setCanvas({
    ...indexed(page.widgets.filter((w) => w.id !== id)),
    page: { ...page, widgets: page.widgets.filter((w) => w.id !== id) },
    target: target === id ? null : target,
    selected: selected === id ? null : selected,
    results: r,
    revisions: v,
    errors: e,
    loading: new Set(pending.keys()),
  });
  if (page.widgets.some((w) => w.id === id && ['control_bar', 'input'].includes(w.type)))
    applyFilters(reconcileFilters(prev, get().page));
}
function install(item: ResponseWidget, submittedFilters?: Filters) {
  const prev = get();
  const { page, revisions } = prev;
  if (!page) return;
  const { widget: w, revision } = item;
  const id = w.id;
  if (revisions[id] === revision) return;
  const widgets = [...page.widgets];
  const i = prev.positions.get(id) ?? widgets.findIndex((o) => o.id === id);
  if (i < 0) widgets.push(w);
  else widgets[i] = w;
  setCanvas({ page: { ...page, widgets }, ...indexed(widgets), revisions: { ...revisions, [id]: revision } });
  const previous = page.widgets[i];
  if (w.type === 'control_bar' || previous?.type === 'control_bar' || w.type === 'input' || previous?.type === 'input')
    applyFilters(reconcileFilters(prev, get().page));
  // GET may return a newer version than the triggering SSE event. Compare the
  // actual specs (including sparkline bindings), not the first event's hint.
  if (previous && resultKey(previous) === resultKey(w)) return;
  if (item.result && submittedFilters === get().filters) {
    abort(id);
    const errors = { ...get().errors };
    delete errors[id];
    setCanvas({ loading: new Set(pending.keys()), errors, results: { ...get().results, [id]: item.result } });
  } else void refreshWidget(id);
}
export async function refreshWidget(id: string) {
  const { pid, filters, page } = get();
  if (!page?.widgets.some((w) => w.id === id)) return;
  abort(id);
  const ctrl = new AbortController();
  pending.set(id, ctrl);
  setCanvas({ loading: new Set(pending.keys()) });
  try {
    const data = await request<WidgetQueryResult>(
      `${canvasPath(pid)}/widgets/${encodeURIComponent(id)}/query`,
      'POST',
      { active_global_filters: filters },
      ctrl.signal,
    );
    if (ctrl.signal.aborted) return;
    const errors = { ...get().errors };
    if (data.error) errors[id] = data.error;
    else delete errors[id];
    setCanvas({ results: { ...get().results, [id]: data }, errors });
  } catch (e) {
    if (!ctrl.signal.aborted)
      setCanvas({
        errors: { ...get().errors, [id]: String(e) },
        results: { ...get().results, [id]: { widget_id: id, error: String(e) } },
      });
  } finally {
    if (pending.get(id) === ctrl) {
      pending.delete(id);
      setCanvas({ loading: new Set(pending.keys()) });
    }
  }
}
export function applyFilters(next: Filters) {
  const { page, filters } = get();
  const keys = diffFilterKeys(filters, next);
  setCanvas({ filters: next });
  for (const w of page?.widgets || []) {
    const deps = getWidgetFilterDependencies(w, [...keys]);
    if ([...keys].some((k) => deps.has(k))) void refreshWidget(w.id);
  }
}
export function refreshViews(names?: Set<string>) {
  if (names?.size === 0) return;
  const changed = names && new Set(Array.from(names, (name) => name.toLowerCase()));
  const { page, results, loading, errors } = get();
  for (const w of page?.widgets || []) {
    if (!w.query) continue;
    // DuckDB resolves even quoted identifiers case-insensitively. Use the
    // server's SQL scope analysis rather than matching aliases or comments.
    const inferred = results[w.id]?.referenced_views;
    // During an edit the displayed rows may still describe the previous SQL.
    // Older servers also omit dependencies. Only custom SQL needs this fallback.
    const unknown = w.query.sql_query && (!inferred || loading.has(w.id) || errors[w.id]);
    const views = [
      w.query.view,
      ...(w.query.extra_views || []),
      ...(inferred || []),
      ...(Array.isArray(w.items) ? w.items : []).map((t) => t?.sparkline_view),
    ];
    if (!changed || unknown || views.some((v) => typeof v === 'string' && changed.has(v.toLowerCase())))
      void refreshWidget(w.id);
  }
}
export async function mutate<T>(route: string, method: string, body?: unknown): Promise<T | undefined> {
  const token = epoch;
  const pid = get().pid;
  setCanvas((s) => ({ busy: s.busy + 1, notice: '' }));
  try {
    const data = await request<T>(canvasPath(pid) + route, method, body);
    if (token === epoch) {
      if (get().documentId) window.dispatchEvent(new CustomEvent('bih-board-changed'));
      return data;
    }
  } catch (e) {
    if (token === epoch) {
      const err = e as Error & { current?: WidgetSpec };
      setCanvas({ notice: err.message, ...(err.current ? { conflict: { current: err.current, draft: body } } : {}) });
    }
  } finally {
    if (token === epoch) setCanvas((s) => ({ busy: Math.max(0, s.busy - 1) }));
  }
}
export async function saveWidget(
  w: WidgetSpec,
  patch: Record<string, unknown>,
  replace = false,
  revision = get().revisions[w.id],
) {
  const filters = get().filters;
  const item = await mutate<ResponseWidget>(`/widgets/${encodeURIComponent(w.id)}`, 'PATCH', {
    revision,
    patch,
    replace,
    active_global_filters: filters,
  });
  if (!item) return false;
  // Do not revert a newer SSE update that landed before the HTTP response.
  if (get().revisions[w.id] === revision) install(item, filters);
  return true;
}
export async function insertWidget(spec: Partial<WidgetSpec>) {
  const filters = get().filters;
  const res = await mutate<ResponseWidget>('/widgets', 'POST', { spec, active_global_filters: filters });
  if (res) {
    if (!get().revisions[res.widget.id]) install(res, filters);
    setCanvas({ selected: res.widget.id, editing: true });
    return res.widget;
  }
}
export async function deleteWidget(id: string, revision = get().revisions[id]) {
  const res = await mutate(`/widgets/${encodeURIComponent(id)}?revision=${revision}`, 'DELETE');
  if (res && get().revisions[id] === revision) removeLocal(id);
}
export async function moveWidget(id: string, target: string, after: boolean) {
  if (id !== target)
    await mutate('/widgets/reorder', 'POST', { widget_id: id, revision: get().revisions[id], target, after });
}
type TreeSnapshot = ResponseWidget & { revisions: Record<string, string>; subtree_revision: string };
export async function editTree(
  w: WidgetSpec,
  action: 'copy' | 'delete' | 'move',
  parent_id?: string | null,
  index?: number,
) {
  const token = epoch;
  const before = get();
  try {
    // Fetch the digest once per gesture, not per render. Compare it against the
    // visible tree as well: a newly added child must not silently be deleted.
    const item = await request<TreeSnapshot>(`${canvasPath(before.pid)}/widgets/${encodeURIComponent(w.id)}`);
    if (token !== epoch) return;
    const ids = new Set(Object.keys(item.revisions));
    if (
      Array.from(ids).some((id) => item.revisions[id] !== before.revisions[id]) ||
      before.page?.widgets.some((c) => c.parent_id && ids.has(c.parent_id) && !ids.has(c.id))
    ) {
      setCanvas({ notice: '卡片内容已变更，请核对后重试。' });
      return;
    }
    if (
      action === 'delete' &&
      !(await confirmAction(`删除「${w.title}」${ids.size > 1 ? `及其 ${ids.size - 1} 个子项` : ''}？`))
    )
      return;
    if (token !== epoch) return;
    const res = await mutate<{ widget_id: string; ids: string[]; order: string[] }>('/widgets/tree', 'POST', {
      action,
      widget_id: w.id,
      parent_id,
      index,
      revision: item.revision,
      subtree_revision: item.subtree_revision,
    });
    if (!res) return;
    if (action === 'delete') {
      for (const id of res.ids) if (get().revisions[id] === item.revisions[id]) removeLocal(id);
    } else setCanvas({ selected: res.widget_id });
  } catch (e) {
    if (token === epoch) setCanvas({ notice: String(e) });
  }
}
export async function restore(redo = false, group?: string) {
  await mutate(`/changes/${redo ? 'redo' : 'undo'}`, 'POST', { group_id: group });
}
