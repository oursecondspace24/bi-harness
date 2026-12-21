import type { ReactNode } from 'react';
import { HtmlRuntime, type BoardRuntime } from '../blocks/HtmlCard';
import { focusMarkdownComposer } from './MarkdownComposer';
import { uploadAndAttachCardPng } from './PreviewBridge';
import { applyFilters, path, request, setCanvas, useCanvas } from './canvasStore';

export function StudioHtml({
  children,
  visible,
  readOnly = false,
}: {
  children: ReactNode;
  visible: boolean;
  readOnly?: boolean;
}) {
  const page = useCanvas((s) => s.page),
    pid = useCanvas((s) => s.pid),
    doc = useCanvas((s) => s.documentId);
  const filters = useCanvas((s) => s.filters),
    raw = useCanvas((s) => s.focus);
  if (!doc || !visible || !page?.widgets.some((w) => w.type === 'html')) return <>{children}</>;
  const runtime: BoardRuntime = {
    key: JSON.stringify([pid, doc]),
    change: page,
    filters,
    raw: readOnly || raw,
    canReference: !readOnly,
    exit: readOnly ? undefined : () => setCanvas({ focus: false }),
    reference: readOnly
      ? undefined
      : (widgetId, payload) => {
          const state = useCanvas.getState();
          if (pid !== state.pid || doc !== state.documentId || !Object.hasOwn(state.byId, widgetId)) return;
          setCanvas({
            target: widgetId,
            targetSubcard: payload.subcard ?? null,
            selected: widgetId,
            focus: false,
          });
          window.dispatchEvent(new Event('bih-html-reference'));
          if (payload.withScreenshot) {
            if (payload.png) {
              void uploadAndAttachCardPng({
                png: payload.png,
                widgetId,
                subcardTitle: payload.subcard?.title,
                cropped: payload.cropped,
              }).catch((err) => setCanvas({ notice: '截图失败：' + String(err) }));
            } else if (payload.captureError) {
              setCanvas({ notice: '截图失败：' + payload.captureError });
            }
          }
          focusMarkdownComposer();
        },
    async send(op, args, id) {
      const state = useCanvas.getState();
      if (pid !== state.pid || doc !== state.documentId || state.byId[id]?.type !== 'html')
        throw Error('当前文档已变化');
      if (op === 'setFilters') {
        if (!args.filters || typeof args.filters !== 'object' || Array.isArray(args.filters)) throw Error('无效筛选值');
        applyFilters({ ...state.filters, ...args.filters });
        return useCanvas.getState().filters;
      }
      if (op === 'data') {
        if (typeof args.id !== 'string' || !Object.hasOwn(state.byId, args.id)) throw Error('卡片不存在');
        return state.results[args.id];
      }
      if (!['board', 'node', 'model', 'query', 'dataset', 'view', 'update', 'create', 'tree'].includes(op))
        throw Error('不支持此操作');
      const write = ['dataset', 'view', 'update', 'create', 'tree'].includes(op);
      if (write && readOnly) throw Error('请在主窗口编辑看板。');
      if (write) setCanvas((s) => ({ busy: s.busy + 1 }));
      try {
        const { value } = await request<{ value: unknown }>(path(pid, doc) + '/html', 'POST', {
          op,
          args,
          card_id: id,
          card_revision: state.revisions[id],
          filters: state.filters,
        });
        if (write) window.dispatchEvent(new CustomEvent('bih-board-changed'));
        return value;
      } catch (e) {
        const message = String(e);
        throw Error(
          message.includes('变更') || message.includes('更新')
            ? '版本已变更，请重新读取'
            : '操作失败，请检查当前看板、数据、版本和参数',
        );
      } finally {
        if (write && useCanvas.getState().documentId === doc) setCanvas((s) => ({ busy: Math.max(0, s.busy - 1) }));
      }
    },
  };
  return <HtmlRuntime.Provider value={runtime}>{children}</HtmlRuntime.Provider>;
}
