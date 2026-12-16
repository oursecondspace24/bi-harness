import type { BoardRuntime, Params } from '../blocks/HtmlCard';
import type { PageSpec, WidgetSpec, WidgetQueryResult } from '../types';
import type { OfflineWasmEngine } from './wasmEngine';

function validate(widgets: WidgetSpec[]) {
  const byId = new Map(widgets.map((w) => [w.id, w]));
  if (byId.size !== widgets.length) throw Error('重复的卡片 ID');
  for (const node of widgets) {
    if (!node.id || typeof node.id !== 'string' || !node.type || typeof node.title !== 'string')
      throw Error('无效卡片');
    if (
      node.type === 'image' &&
      node.src &&
      !/^(data:image\/(png|webp|jpeg|gif);base64,|assets\/[a-f0-9]{64}\.)/.test(String(node.src))
    )
      throw Error('无效图片');
    let current = node,
      depth = 1;
    while (current.parent_id != null) {
      const parent = byId.get(current.parent_id);
      if (!parent || parent.hero_card || !['card', 'layout'].includes(parent.type) || ++depth > 32)
        throw Error('无效的父卡片或循环嵌套');
      current = parent;
    }
  }
}
function descendants(nodes: WidgetSpec[], id: string) {
  const ids = new Set([id]);
  const pending = [id];
  while (pending.length) {
    const parent = pending.pop();
    for (const item of nodes)
      if (item.parent_id === parent && !ids.has(item.id)) {
        ids.add(item.id);
        pending.push(item.id);
      }
  }
  return ids;
}
function remap(value: unknown, mapping: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((child) => remap(child, mapping));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      typeof v === 'string' && (['parent_id', 'widget_id'].includes(k) || k.endsWith('_widget_id'))
        ? (mapping.get(v) ?? v)
        : remap(v, mapping),
    ]),
  );
}
export function editOffline(page: PageSpec, op: string, args: Params) {
  let widgets = [...page.widgets];
  let id = String(args.id || '');
  const node = widgets.find((w) => w.id === id);
  if (op === 'create') {
    const spec = args.spec as WidgetSpec;
    if (spec.hero_card) throw Error('不能新增页首卡片');
    id = spec.id || 'w_' + crypto.randomUUID();
    widgets.push({ ...spec, id });
  } else if (!node) throw Error('未找到卡片');
  else if (op === 'update') {
    const patch = args.patch as Partial<WidgetSpec>;
    if (patch.hero_card !== undefined && patch.hero_card !== node.hero_card) throw Error('不能修改页首卡片标记');
    if (node.hero_card) {
      const fields = ['title', 'subtitle', 'org_badge', 'caliber_note', 'data_range'];
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'style' || value === node[key]) continue;
        if (!fields.includes(key) || (value != null && typeof value !== 'string'))
          throw Error('页首卡片仅支持修改文字和样式');
        if (key === 'title' && !String(value || '').trim()) throw Error('看板标题不能为空');
      }
    }
    widgets[widgets.indexOf(node)] = {
      ...node,
      ...patch,
      id,
      ...(patch.style ? { style: { ...node.style, ...patch.style } } : {}),
    };
  } else if (op === 'tree') {
    if (node.hero_card) throw Error('页首卡片固定在看板顶部');
    const ids = descendants(widgets, id);
    const copy = args.action === 'copy';
    const branch = widgets.filter((w) => ids.has(w.id));
    if (!copy) widgets = widgets.filter((w) => !ids.has(w.id));
    if (args.action === 'move' || copy) {
      const mapping = new Map(branch.map((w) => [w.id, copy ? 'w_' + crypto.randomUUID() : w.id]));
      const parent = typeof args.parent_id === 'string' ? args.parent_id : copy ? node.parent_id : null;
      const siblings = widgets.filter((w) => (w.parent_id ?? null) === (parent ?? null));
      const index = Number(args.index ?? siblings.length);
      if (!Number.isInteger(index) || index < 0 || index > siblings.length) throw Error('无效位置');
      const reordered = branch.map((w) => ({
        ...(remap(w, mapping) as WidgetSpec),
        id: mapping.get(w.id)!,
        ...(w === node ? { parent_id: parent } : {}),
      }));
      widgets.splice(siblings[index] ? widgets.indexOf(siblings[index]) : widgets.length, 0, ...reordered);
      id = mapping.get(id)!;
    } else if (args.action !== 'delete') throw Error('无效操作');
  } else throw Error('不支持该操作');
  validate(widgets);
  if (op === 'update' && node?.hero_card) {
    const { title, subtitle, org_badge, data_range, caliber_note } = widgets.find((w) => w.id === id)!;
    return {
      page: { ...page, widgets, title, subtitle: subtitle ?? '', org_badge: org_badge ?? '', data_range, caliber_note },
      id,
    };
  }
  return { page: { ...page, widgets }, id };
}

// Each report owns one ephemeral board. Nothing here can reach a Studio endpoint.
export class OfflineCards {
  private version = 0;
  private writing = false;
  private readonly trustKey: string;
  constructor(public page: PageSpec) {
    this.trustKey = JSON.stringify(['export', location.pathname, page.project_id || '', page.title || '']);
  }
  runtime(
    engine: OfflineWasmEngine | null,
    data: Record<string, WidgetQueryResult>,
    filters: Params,
    setFilters: (next: Params) => Promise<void>,
    publish: (page: PageSpec, updates: Record<string, WidgetQueryResult>) => void,
  ): BoardRuntime {
    return {
      key: this.trustKey,
      change: this.page,
      filters,
      send: async (op, args, cardId) => {
        const revision = String(this.version);
        const id = String(args.id || cardId);
        const widget = this.page.widgets.find((w) => w.id === id);
        if (op === 'board') return { widgets: this.page.widgets, title: this.page.title, revision, filters };
        if (op === 'node') return { widget, revision, subtree_revision: revision };
        if (op === 'data') return Object.hasOwn(data, id) ? data[id] : undefined;
        if (op === 'model') {
          const schemas = engine?.getTableSchemas() || {};
          return {
            datasets: Object.keys(schemas),
            relations: Object.entries(schemas).map(([name, fields]) => ({
              name,
              columns: fields.map((name) => ({ name })),
            })),
            views: engine?.getViews() || [],
            revision,
          };
        }
        if (op === 'setFilters') {
          const patch = args.filters;
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw Error('筛选参数必须是对象');
          }
          const next: Params = { ...filters };
          for (const [k, v] of Object.entries(patch as Params)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            next[k] = v;
          }
          await setFilters(next);
          return next;
        }
        if (op === 'query') {
          if (!engine?.isReady()) throw Error('需要可交互的离线数据');
          return engine.queryWidget(
            { id, type: 'html', title: '', query: args.query as WidgetSpec['query'] },
            (args.filters as Params) || filters,
          );
        }
        if (this.writing || revision !== args.revision) throw Error('离线看板已变更，请重新读取');
        this.writing = true;
        try {
          const updates: Record<string, WidgetQueryResult> = {};
          const model = op === 'dataset' || op === 'view';
          const next = model ? { page: { ...this.page }, id } : editOffline(this.page, op, args);
          if (model) {
            if (!engine?.isReady()) throw Error('需要可交互的离线数据');
            await engine.writeLocal(op, String(args.name), args);
          }
          for (const w of next.page.widgets) {
            if (!model && w === this.page.widgets.find((item) => item.id === w.id)) continue;
            if (w.query && engine?.isReady()) updates[w.id] = await engine.queryWidget(w, filters);
            else if (!w.query) updates[w.id] = { widget_id: w.id, kind: 'static', rows: [] };
          }
          this.page = next.page;
          this.version++;
          publish(this.page, updates);
          return {
            widget: this.page.widgets.find((w) => w.id === next.id),
            revision: String(this.version),
            widget_id: next.id,
          };
        } finally {
          this.writing = false;
        }
      },
    };
  }
}
