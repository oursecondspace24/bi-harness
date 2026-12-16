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
const MAX_CAPTURE_HEIGHT = 4800;
const MAX_RASTER_AREA = 12_000_000;
const MAX_RASTER_DIM = 8192;
const MAX_PNG_B64 = 14 * 1024 * 1024;

export type CardCaptureResult = {
  png: string;
  cropped: boolean;
  fullHeight: number;
};

export function computeSafePixelRatio(width: number, height: number, requested = 2): number {
  const base = Math.max(0.5, Math.min(2, requested));
  if (!width || !height) return 1;
  const dimCap = MAX_RASTER_DIM / Math.max(width, height);
  const areaCap = Math.sqrt(MAX_RASTER_AREA / (width * height));
  const cap = Math.min(base, dimCap, areaCap);
  for (const step of [2, 1.5, 1]) {
    if (step <= cap + 1e-6) return step;
  }
  return Math.max(0.45, Math.floor(cap * 100) / 100);
}

function resolveCropWindow(node: HTMLElement, fullHeight: number): { cropTop: number; captureHeight: number; cropped: boolean } {
  if (fullHeight <= MAX_CAPTURE_HEIGHT) {
    return { cropTop: 0, captureHeight: fullHeight, cropped: false };
  }
  const scroller = node.closest<HTMLElement>('.cdx-center-scroll');
  let cropTop = 0;
  let captureHeight = MAX_CAPTURE_HEIGHT;
  if (scroller) {
    const sRect = scroller.getBoundingClientRect();
    const nRect = node.getBoundingClientRect();
    const visibleH = Math.max(800, Math.min(MAX_CAPTURE_HEIGHT, Math.round(sRect.height * 2.2)));
    captureHeight = Math.min(fullHeight, visibleH);
    const offset = Math.round(sRect.top - nRect.top);
    cropTop = Math.max(0, Math.min(offset, Math.max(0, fullHeight - captureHeight)));
  }
  return { cropTop, captureHeight, cropped: true };
}

function decodeSvgMarkup(svgMarkup: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const picture = new Image();
    let blobUrl = '';
    const cleanup = () => {
      if (blobUrl) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          /* ignore */
        }
        blobUrl = '';
      }
    };
    picture.onload = () => {
      cleanup();
      resolve(picture);
    };
    picture.onerror = (err) => {
      cleanup();
      reject(err instanceof Error ? err : new Error('无法解码卡片图像。'));
    };
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        blobUrl = URL.createObjectURL(new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' }));
        picture.src = blobUrl;
        return;
      }
    } catch {
      /* fall back to data URI */
    }
    picture.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgMarkup);
  });
}

function drawCropNotice(ctx: CanvasRenderingContext2D, width: number, height: number, fullHeight: number, ratio: number) {
  const barH = Math.max(24, Math.round(28 * ratio));
  const bandH = Math.round(barH * 2.2);
  const y0 = Math.max(0, height - bandH);
  const grad = ctx.createLinearGradient(0, y0, 0, height);
  grad.addColorStop(0, 'rgba(255,255,255,0)');
  grad.addColorStop(0.55, 'rgba(248,250,252,0.9)');
  grad.addColorStop(1, 'rgba(241,245,249,0.98)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, y0, width, bandH);
  ctx.fillStyle = '#475569';
  ctx.font = `600 ${Math.max(11, Math.round(12 * ratio))}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`已截取可见区域（完整高度 ${Math.round(fullHeight)}px）`, width / 2, height - barH / 2);
}

/** Serialize the live subtree first, then replace opaque frames in the detached SVG. Never reload a live iframe. */
export async function captureCardResult(id: string, opts?: { subcardId?: string }): Promise<CardCaptureResult> {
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

  const frames = Array.from(node.querySelectorAll<HTMLIFrameElement>('iframe[data-bih-html]'));
  if (opts?.subcardId && frames.length === 1) {
    const { captureHtmlFrameResult } = await import('../blocks/HtmlCard');
    const subCap = await captureHtmlFrameResult(frames[0], { pixelRatio: 2, subcardId: opts.subcardId });
    if (stale()) throw Error('卡片数据已变化，请重新截图。');
    return {
      png: subCap.png,
      cropped: Boolean(subCap.cropped),
      fullHeight: subCap.fullHeight ?? 0,
    };
  }

  const { toSvg } = await import('html-to-image');
  await document.fonts?.ready;
  await Promise.all(
    Array.from(node.querySelectorAll('img'))
      .filter((el) => !el.closest(editorOnly))
      .map((el) => el.decode().catch(() => {})),
  );
  await frame();
  const width = Math.max(1, node.offsetWidth);
  const height = Math.max(1, node.offsetHeight);
  const { cropTop, captureHeight, cropped } = resolveCropWindow(node, height);
  let ratio = computeSafePixelRatio(width, captureHeight, 2);

  // Fast path: when capturing a single HtmlCard widget directly, capture the iframe directly
  // at its exact visible slice without double-encoding a giant SVG wrapper.
  if (frames.length === 1 && initial.byId[id]?.type === 'html') {
    const { captureHtmlFrameResult } = await import('../blocks/HtmlCard');
    const cap = await captureHtmlFrameResult(frames[0], {
      pixelRatio: ratio,
      cropTop: cropped ? cropTop : 0,
      cropHeight: cropped ? captureHeight : undefined,
    });
    if (stale()) throw Error('卡片数据已变化，请重新截图。');
    return {
      png: cap.png,
      cropped: Boolean(cropped || cap.cropped),
      fullHeight: cap.fullHeight ?? height,
    };
  }

  const snapshots = frames.length
    ? await Promise.all(
        frames.map(async (iframe) => {
          const { captureHtmlFrameResult } = await import('../blocks/HtmlCard');
          const res = await captureHtmlFrameResult(iframe, {
            pixelRatio: ratio,
            cropTop: cropped ? Math.max(0, cropTop - iframe.offsetTop) : 0,
            cropHeight: cropped ? captureHeight : undefined,
          });
          return res.png;
        }),
      )
    : [];
  const svg = await toSvg(node, {
    width,
    height: captureHeight,
    skipFonts: true,
    backgroundColor: '#ffffff',
    style: {
      margin: '0',
      transform: cropped && cropTop > 0 ? `translateY(-${cropTop}px)` : 'none',
      transformOrigin: 'top left',
    },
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
  const picture = await decodeSvgMarkup(new XMLSerializer().serializeToString(xml));
  for (let attempt = 0; attempt < 3; attempt++) {
    const raster = document.createElement('canvas');
    raster.width = Math.max(1, Math.round(width * ratio));
    raster.height = Math.max(1, Math.round(captureHeight * ratio));
    const ctx = raster.getContext('2d');
    if (!ctx) throw Error('无法创建截图画布。');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, raster.width, raster.height);
    ctx.drawImage(picture, 0, 0, raster.width, raster.height);
    if (cropped) drawCropNotice(ctx, raster.width, raster.height, height, ratio);
    if (stale()) throw Error('卡片数据已变化，请重新截图。');
    const result = raster.toDataURL('image/png');
    if (result.startsWith('data:image/png;base64,')) {
      if (result.length <= MAX_PNG_B64 || attempt === 2) {
        return { png: result, cropped, fullHeight: height };
      }
    }
    ratio = Math.max(0.45, Math.round(ratio * 0.7 * 100) / 100);
  }
  throw Error('截图失败，请稍后重试。');
}

export async function cardPng(id: string, opts?: { subcardId?: string }) {
  const { png } = await captureCardResult(id, opts);
  return png;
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

export async function uploadAndAttachCardPng({
  png,
  widgetId,
  subcardTitle,
  cropped,
}: {
  png: string;
  widgetId: string;
  subcardTitle?: string;
  cropped?: boolean;
}) {
  const current = chat,
    currentView = view;
  if (!current || !matches(current)) throw Error('请先打开当前看板的对话。');
  const slug = (subcardTitle ? `${widgetId}_${subcardTitle}` : widgetId)
    .replace(/[^A-Za-z0-9_.\-\u4e00-\u9fff]/g, '_')
    .slice(0, 96);
  const filename = `${slug || 'card'}.png`;
  const bytes = Uint8Array.from(atob(png.split(',')[1]), (char) => char.charCodeAt(0));
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'image/png' }), filename);
  form.append('tag', 'patch_ref');
  form.append('caption', subcardTitle ? `卡片 ${widgetId} › ${subcardTitle}` : '卡片 ' + widgetId);
  const response = await apiFetch(path(current.project_id) + '/assets/upload', { method: 'POST', body: form });
  if (!response.ok) throw Error('截图上传失败。');
  const { asset } = await response.json();
  if (chat === current && view === currentView && matches(current)) {
    current.attach({ ...asset, card: widgetId });
    if (cropped) setCanvas({ notice: '卡片较长，已自动截取当前可见区域' });
  }
}

export async function attachCardScreenshot(
  widget: Pick<WidgetSpec, 'id' | 'title'>,
  subcard?: { id: string; title: string } | null,
) {
  const currentView = view;
  try {
    const cap = await captureCardResult(widget.id, subcard ? { subcardId: subcard.id } : undefined);
    if (currentView !== view) return;
    await uploadAndAttachCardPng({
      png: cap.png,
      widgetId: widget.id,
      subcardTitle: subcard?.title,
      cropped: cap.cropped,
    });
  } catch (error) {
    if (currentView === view) setCanvas({ notice: '截图失败：' + String(error) });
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
      const cap = await captureCardResult(widget.id);
      const url = cap.png;
      if (current !== chat || currentView !== view) return;
      const filename = `${widget.id.replace(/[^A-Za-z0-9_.\-\u4e00-\u9fff]/g, '_').slice(0, 96)}.png`;
      const bytes = Uint8Array.from(atob(url.split(',')[1]), (char) => char.charCodeAt(0));
      if (!attach && isTauriRuntime()) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('save_card_png', bytes, { headers: { 'x-card-name': filename.replace(/[^a-z0-9_.-]/gi, '_') } });
        if (cap.cropped) setCanvas({ notice: '卡片较长，已导出当前可见区域截图' });
        return;
      }
      if (!attach) {
        const a = document.createElement('a');
        a.download = filename;
        a.href = url;
        a.click();
        if (cap.cropped) setCanvas({ notice: '卡片较长，已导出当前可见区域截图' });
        return;
      }
      await uploadAndAttachCardPng({ png: url, widgetId: widget.id, cropped: cap.cropped });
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
