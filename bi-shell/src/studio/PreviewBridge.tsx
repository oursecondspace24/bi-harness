import { useLayoutEffect, useState } from 'react';
import { apiFetch, isTauriRuntime } from '../platform/bridge';
import type { WidgetSpec } from '../types';
import { path, request, setCanvas, useCanvas } from './canvasStore';

export type Attachment = {
  asset_id: string;
  url: string;
  filename: string;
  card?: string;
};
type Scope = { project_id: string; session_id: string; document_id: string };
type Grant = Scope & { job_id: string; instance: string };
type Command = { tool: string; widget_id: string; value?: string; cursor: number; valid_for_ms: number };
type Chat = Scope & { attach: (image: Attachment) => void };
let chat: Chat | undefined;
let view: { pid: string; documentId: string } | undefined;
let grant: Grant | undefined;

function matches(scope: Scope) {
  const canvas = useCanvas.getState();
  return (
    chat &&
    view &&
    scope.project_id === chat.project_id &&
    scope.document_id === chat.document_id &&
    scope.session_id === chat.session_id &&
    scope.document_id === view.documentId &&
    scope.project_id === view.pid &&
    canvas.pid === view.pid &&
    canvas.documentId === view.documentId &&
    !document.hidden
  );
}

function revoke(binding = grant) {
  if (!binding) return;
  if (grant === binding) grant = undefined;
  void apiFetch('/api/preview/revoke', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(binding),
  }).catch(() => {});
}

export function usePreviewChat(pid: string, sid: string, documentId: string, attach: Chat['attach']) {
  useLayoutEffect(() => {
    const current = {
      project_id: pid,
      session_id: sid,
      document_id: documentId,
      attach,
    };
    chat = current;
    return () => {
      if (chat === current) {
        revoke();
        chat = undefined;
      }
    };
  }, [pid, sid, documentId, attach]);
}

// Mounted only while Studio is displaying this dashboard. Each window owns its own in-memory grant.
export function PreviewBridge() {
  const pid = useCanvas((s) => s.pid);
  const documentId = useCanvas((s) => s.documentId);
  const ready = useCanvas((s) => !!s.page);
  useLayoutEffect(() => {
    if (!pid || !ready) return;
    const current = { pid, documentId };
    view = current;
    const hide = () => {
      if (document.hidden) revoke();
    };
    const leave = () => revoke();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
      if (view === current) {
        revoke();
        view = undefined;
      }
    };
  }, [pid, documentId, ready]);
  return null;
}

export function authorizePreview(approvalId: string, scope: Scope & { job_id: string }) {
  if (!matches(scope) || !document.querySelector('.st-dashboard')) throw Error('请先在当前会话打开对应看板的预览。');
  const current: Grant = { ...scope, instance: crypto.randomUUID() };
  grant = current;
  return request('/api/preview/grant/' + encodeURIComponent(approvalId), 'POST', current)
    .then(() => {
      if (grant !== current) revoke(current);
    })
    .catch((error) => {
      if (grant === current) grant = undefined;
      throw error;
    });
}

export function endPreview(job: string) {
  if (grant?.job_id === job) grant = undefined;
}

function card(id: string) {
  const canvas = useCanvas.getState();
  const node = Array.from(document.querySelectorAll<HTMLElement>('.st-dashboard [data-widget-id]')).find(
    (el) => el.dataset.widgetId === id,
  );
  if (
    !node ||
    !Object.hasOwn(canvas.byId, id) ||
    !node.getClientRects().length ||
    node.closest('[hidden], [inert], [data-editor-only]')
  )
    throw Error('卡片未在当前看板中显示：' + id);
  return node;
}

const editorOnly = '[data-editor-only], [data-bih-editor], .frame-tools, .frame-resize, .frame-size';
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Serialize the live subtree first, then replace opaque frames in the detached SVG. Never reload a live iframe. */
export async function cardPng(id: string) {
  const node = card(id);
  const initial = useCanvas.getState();
  const subtree = [
    id,
    ...Array.from(node.querySelectorAll<HTMLElement>('[data-widget-id]'), (n) => n.dataset.widgetId!),
  ];
  const stale = () => {
    const s = useCanvas.getState();
    return (
      !node.isConnected ||
      initial.pid !== s.pid ||
      initial.documentId !== s.documentId ||
      s.filters !== initial.filters ||
      subtree.some(
        (key) =>
          s.loading.has(key) || s.revisions[key] !== initial.revisions[key] || s.results[key] !== initial.results[key],
      )
    );
  };
  if (stale()) throw Error('卡片正在刷新，请稍候再截图。');
  if (node.querySelector('.bih-html-pending')) throw Error('请先确认并运行这张卡片中的 HTML 内容。');
  const { toSvg } = await import('html-to-image');
  await document.fonts?.ready;
  await Promise.all(
    Array.from(node.querySelectorAll('img'))
      .filter((el) => !el.closest(editorOnly))
      .map((el) => el.decode()),
  );
  await frame();
  const width = node.offsetWidth,
    height = node.offsetHeight;
  if (!width || !height || width * height > 8000000 || Math.max(width, height) > 8192)
    throw Error('卡片尺寸超出截图范围，请选择较小的卡片。');
  const frames = Array.from(node.querySelectorAll<HTMLIFrameElement>('iframe[data-bih-html]'));
  const snapshots = frames.length
    ? await Promise.all(
        frames.map(async (iframe) => {
          const { captureHtmlFrame } = await import('../blocks/HtmlCard');
          return captureHtmlFrame(iframe, 2);
        }),
      )
    : [];
  const svg = await toSvg(node, {
    width,
    height,
    skipFonts: true,
    style: { margin: '0', transform: 'none' },
    filter: (el) => !(el instanceof Element && el.matches(editorOnly)),
  });
  const xml = new DOMParser().parseFromString(decodeURIComponent(svg.slice(svg.indexOf(',') + 1)), 'image/svg+xml');
  if (xml.querySelector('parsererror')) throw Error('无法读取卡片图像。');
  for (const el of xml.querySelectorAll<HTMLElement>('.studio-frame')) el.style.outline = 'none';
  const placeholders = xml.querySelectorAll('iframe[data-bih-html]');
  if (placeholders.length !== snapshots.length) throw Error('HTML 卡片已变化，请重新截图。');
  placeholders.forEach((placeholder, i) => {
    if (!snapshots[i].startsWith('data:image/png;base64,')) throw Error('HTML 截图格式无效。');
    const image = xml.createElementNS('http://www.w3.org/1999/xhtml', 'img');
    image.setAttribute('style', placeholder.getAttribute('style') || '');
    image.setAttribute('src', snapshots[i]);
    placeholder.replaceWith(image);
  });
  for (const el of xml.querySelectorAll('script,iframe')) el.remove();
  const picture = new Image();
  picture.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(xml));
  await picture.decode();
  const raster = document.createElement('canvas');
  raster.width = width * 2;
  raster.height = height * 2;
  const ctx = raster.getContext('2d');
  if (!ctx) throw Error('无法创建截图画布。');
  ctx.drawImage(picture, 0, 0, raster.width, raster.height);
  if (stale()) throw Error('卡片数据已变化，请重新截图。');
  const result = raster.toDataURL('image/png');
  if (!result.startsWith('data:image/png;base64,')) throw Error('截图失败，请选择较小的卡片。');
  return result;
}

function control(node: HTMLElement, action: 'fill' | 'click') {
  return Array.from(node.querySelectorAll<HTMLElement>(`[data-preview-action="${action}"]`)).find(
    (el) =>
      el.closest('[data-widget-id]') === node &&
      !el.closest(`${editorOnly},a,form,[inert],[hidden],[disabled]`) &&
      el.getClientRects().length,
  );
}

async function perform(cmd: Command) {
  const node = card(cmd.widget_id);
  switch (cmd.tool) {
    case 'preview_inspect': {
      const reader = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const text: string[] = [];
      let size = 0;
      while (size < 2048 && reader.nextNode()) {
        const item = reader.currentNode,
          el = item.parentElement,
          content = item.textContent?.trim();
        if (
          !content ||
          !el ||
          el.closest(`${editorOnly},script,style,iframe,[hidden]`) ||
          !el.getClientRects().length ||
          getComputedStyle(el).visibility !== 'visible'
        )
          continue;
        text.push(content);
        size += content.length;
      }
      return {
        details: {
          text: text.join(' ').slice(0, 2048),
          children: Array.from(node.querySelectorAll<HTMLElement>('[data-widget-id]'))
            .filter((el) => el.getClientRects().length && el.parentElement?.closest('[data-widget-id]') === node)
            .slice(0, 60)
            .map((el) => el.dataset.widgetId),
          fill: !!control(node, 'fill'),
          click: !!control(node, 'click'),
        },
      };
    }
    case 'preview_locate':
      node.scrollIntoView({ block: 'center', inline: 'nearest' });
      break;
    case 'preview_click': {
      const el = control(node, 'click');
      if (!(el instanceof HTMLButtonElement) && !(el instanceof HTMLInputElement && el.type === 'checkbox'))
        throw Error('该卡片没有可操作的本地按钮或开关。');
      el.click();
      break;
    }
    case 'preview_fill': {
      const el = control(node, 'fill');
      if (
        !(el instanceof HTMLInputElement) ||
        !['text', 'search', 'number', 'date'].includes(el.type) ||
        el.readOnly ||
        typeof cmd.value !== 'string'
      )
        throw Error('该卡片没有可填写的输入框。');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, cmd.value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      break;
    }
    case 'preview_screenshot':
      const png = (await cardPng(cmd.widget_id)).split(',')[1];
      if (png.length > 16 * 1024 * 1024) throw Error('截图超过 12 MB，请选择较小的卡片。');
      return { png };
    default:
      throw Error('不支持的预览操作。');
  }
  await frame();
  return { details: { done: true } };
}

export async function runPreview(ev: Record<string, unknown>) {
  const current = grant;
  if (
    !current ||
    !matches(current) ||
    current.job_id !== ev.job_id ||
    current.project_id !== ev.project_id ||
    current.session_id !== ev.session_id ||
    current.document_id !== ev.document_id
  )
    return;
  const id = encodeURIComponent(String(ev.request_id));
  try {
    const started = performance.now();
    const cmd = await request<Command>('/api/preview/claim/' + id, 'POST', current);
    const expires = started + cmd.valid_for_ms;
    if (grant !== current || !matches(current)) return;
    let reply;
    try {
      // Canvas changes use a separate SSE stream. A fast model can ask for an image
      // before React has received or rendered the immediately preceding patch.
      const deadline = Math.min(performance.now() + 8000, expires);
      while (useCanvas.getState().cursor < cmd.cursor || useCanvas.getState().loading.size > 0) {
        if (grant !== current || !matches(current)) return;
        if (performance.now() > deadline) throw Error('看板尚未同步，请稍后再试。');
        await frame();
      }
      await frame();
      if (grant !== current || !matches(current) || performance.now() >= expires) return;
      reply = await perform(cmd);
    } catch (e) {
      reply = { error: String(e).slice(0, 240) };
    }
    if (grant !== current || !matches(current)) return;
    await request('/api/preview/complete/' + id, 'POST', {
      ...current,
      ...reply,
    });
  } catch {
    /* Expired or replayed requests must never execute again. */
  }
}

export function CardCaptureActions({ widget }: { widget: WidgetSpec }) {
  const [working, setWorking] = useState(false);
  async function capture(attach: boolean) {
    if (working) return;
    const current = chat,
      currentView = view;
    setWorking(true);
    try {
      const url = await cardPng(widget.id);
      if (current !== chat || currentView !== view) return;
      const filename = `${widget.id.replace(/[^A-Za-z0-9_.\-\u4e00-\u9fff]/g, '_').slice(0, 96)}.png`;
      const bytes = Uint8Array.from(atob(url.split(',')[1]), (char) => char.charCodeAt(0));
      if (!attach && isTauriRuntime()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('save_card_png', bytes, { headers: { 'x-card-name': filename.replace(/[^a-z0-9_.-]/gi, '_') } });
        return;
      }
      if (!attach) {
        const a = document.createElement('a');
        a.download = filename;
        a.href = url;
        a.click();
        return;
      }
      if (!current || !matches(current)) throw Error('请先打开当前看板的对话。');
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'image/png' }), filename);
      form.append('tag', 'patch_ref');
      form.append('caption', '卡片 ' + widget.id);
      const response = await apiFetch(path(current.project_id) + '/assets/upload', { method: 'POST', body: form });
      if (!response.ok) throw Error('截图上传失败。');
      const { asset } = await response.json();
      if (chat === current && view === currentView && matches(current)) current.attach({ ...asset, card: widget.id });
    } catch (error) {
      if (currentView === view) setCanvas({ notice: '截图失败：' + String(error) });
    } finally {
      setWorking(false);
    }
  }
  return (
    <>
      <button type="button" disabled={working} onClick={() => void capture(false)}>
        导出 PNG
      </button>
      <button type="button" disabled={working} onClick={() => void capture(true)}>
        附到对话
      </button>
    </>
  );
}
