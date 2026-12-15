/// <reference types="vite/client" />
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WidgetSpec, WidgetQueryResult } from '../types';
import imageLibrary from 'html-to-image/dist/html-to-image.js?raw';
import frameCode from './htmlFrame.js?raw';
import './html-card.css';

export type Params = Record<string, unknown>;
export type BoardRuntime = {
  key: string;
  change: unknown;
  filters: Params;
  raw?: boolean;
  exit?: () => void;
  send: (op: string, args: Params, widgetId: string) => Promise<unknown>;
};
export const HtmlRuntime = createContext<BoardRuntime | null>(null);
type FrameLink = {
  port?: MessagePort;
  ready: Promise<MessagePort | undefined>;
  closed: AbortSignal;
};
const frames = new WeakMap<HTMLIFrameElement, FrameLink>();
const listeners = new EventTarget();
const policy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'";
function cardDocument(html: string) {
  return `<!doctype html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><style>html,body{margin:0;font:14px system-ui;color:#232831}*{box-sizing:border-box}</style><script>${imageLibrary}\n${frameCode}\n</script></head><body>${html}</body></html>`;
}

// frame-src restricts loading and navigating child frames, not the document's own
// navigation. This app-controlled parent supplies the missing policy without
// imposing it on unrelated Studio previews. Neither frame shares an origin.
function isolatedDocument(html: string, generation: string, title: string) {
  const literal = (value: string) => JSON.stringify(value).replaceAll('<', '\\u003c');
  return `<!doctype html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}body{overflow:hidden}</style>
</head><body><script>
const card = document.createElement('iframe');
card.setAttribute('sandbox', 'allow-scripts');
card.referrerPolicy = 'no-referrer';
card.title = ${literal(title)};
function ready(event) {
  if (event.source !== card.contentWindow || event.origin !== 'null' ||
      event.data?.type !== 'bih-card-ready' || event.ports.length !== 1) return;
  removeEventListener('message', ready);
  parent.postMessage({type:'bih-card-ready', generation:${literal(generation)}}, '*', [event.ports[0]]);
}
addEventListener('message', ready);
card.srcdoc = ${literal(cardDocument(html))};
document.body.append(card);
</script></body></html>`;
}

export function captureHtmlFrame(frame: HTMLIFrameElement, pixelRatio = 2): Promise<string> {
  return new Promise((resolve, reject) => {
    const link = frames.get(frame);
    if (!link || link.closed.aborted) return reject(Error('HTML 卡片已切换'));
    const capture = nonce();
    let port: MessagePort | undefined;
    let finished = false;
    const cleanup = () => {
      finished = true;
      clearTimeout(timeout);
      link.closed.removeEventListener('abort', close);
      port?.removeEventListener('message', ready);
    };
    const close = () => {
      cleanup();
      reject(Error('HTML 卡片已切换'));
    };
    const ready = (event: MessageEvent) => {
      if (event.data?.capture !== capture) return;
      cleanup();
      if (typeof event.data.png === 'string' && event.data.png.startsWith('data:image/png;base64,'))
        resolve(event.data.png);
      else reject(Error('无法截取 HTML 卡片'));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(Error('HTML 卡片截图超时'));
    }, 8000);
    link.closed.addEventListener('abort', close, { once: true });
    // Editing mode can remount a card immediately before the user captures it.
    // Wait for the authenticated channel, within the same deadline as the capture.
    void link.ready.then((socket) => {
      if (!socket || finished) return;
      port = socket;
      try {
        socket.addEventListener('message', ready);
        socket.postMessage({ capture, pixelRatio });
      } catch {
        cleanup();
        reject(Error('无法连接 HTML 卡片'));
      }
    });
  });
}

function nonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Keep the frame alive across filter changes. A changed script, node or document must remount it.
function TrustedFrame({
  widget,
  data,
  runtime,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  runtime: BoardRuntime;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const live = useRef({ runtime, data });
  live.current = { runtime, data };
  useLayoutEffect(() => {
    const frame = ref.current!;
    const generation = nonce();
    const lifetime = new AbortController();
    let connected!: (socket: MessagePort | undefined) => void;
    const link: FrameLink = {
      ready: new Promise((resolve) => {
        connected = resolve;
      }),
      closed: lifetime.signal,
    };
    frames.set(frame, link);
    let port: MessagePort | undefined;
    const onReady = (event: MessageEvent) => {
      if (
        port ||
        event.source !== frame.contentWindow ||
        event.origin !== 'null' ||
        event.data?.type !== 'bih-card-ready' ||
        event.data.generation !== generation ||
        event.ports.length !== 1
      )
        return;
      const socket = event.ports[0];
      port = socket;
      link.port = socket;
      connected(socket);
      socket.onmessage = async ({ data: msg }) => {
        if (!msg || typeof msg.op !== 'string') return;
        const env = live.current.runtime;
        if (msg.op === 'exit') {
          env.exit?.();
          return;
        }
        if (!Number.isSafeInteger(msg.seq)) return;
        try {
          const args = JSON.parse(JSON.stringify(msg.args || {})) as Params;
          let value: unknown;
          if (msg.op === 'emit') {
            if (typeof args.event !== 'string' || !args.event || ['change', 'filters', 'data'].includes(args.event))
              throw Error('事件名无效或已保留');
            listeners.dispatchEvent(new CustomEvent(env.key, { detail: args }));
          } else if (msg.op === 'data' && !args.id) value = live.current.data;
          else if (msg.op === 'filters') value = env.filters;
          else value = await env.send(msg.op, args, widget.id);
          if (port === socket) socket.postMessage({ seq: msg.seq, value });
        } catch (e) {
          if (port === socket) socket.postMessage({ seq: msg.seq, error: String(e) });
        }
      };
    };
    const relay = (event: Event) => port?.postMessage((event as CustomEvent).detail);
    listeners.addEventListener(runtime.key, relay);
    window.addEventListener('message', onReady);
    frame.srcdoc = isolatedDocument(String(widget.html || ''), generation, frame.title);
    return () => {
      window.removeEventListener('message', onReady);
      listeners.removeEventListener(runtime.key, relay);
      lifetime.abort();
      connected(undefined);
      frames.delete(frame);
      port?.close();
      port = undefined;
    };
  }, [runtime.key, widget.id, widget.html]);
  useEffect(() => {
    frames.get(ref.current!)?.port?.postMessage({ event: 'filters', detail: runtime.filters });
  }, [runtime.filters]);
  useEffect(() => {
    frames.get(ref.current!)?.port?.postMessage({ event: 'data', detail: data });
  }, [data]);
  useEffect(() => {
    frames.get(ref.current!)?.port?.postMessage({ event: 'change' });
  }, [runtime.change]);
  return (
    <iframe
      ref={ref}
      title={widget.title || 'HTML 卡片'}
      data-bih-html=""
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="bih-html-frame"
      style={{ height: widget.height || 240 }}
    />
  );
}
function TrustPrompt({
  widget,
  data,
  runtime,
}: {
  widget: WidgetSpec;
  data?: WidgetQueryResult;
  runtime: BoardRuntime;
}) {
  const [trusted, set] = useState(false);
  const [digest, hash] = useState('');
  const key = 'bih.html.' + JSON.stringify([runtime.key, widget.id]);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(widget.html || '')));
        const sha = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
        if (!live) return;
        hash(sha);
        set(localStorage.getItem(key) === sha);
      } catch {
        /* Restricted WebViews can grant trust for this mount only. */
      }
    })();
    return () => {
      live = false;
    };
  }, [key, widget.html]);
  if (trusted) return <TrustedFrame widget={widget} data={data} runtime={runtime} />;
  if (runtime.raw) return <div className="bih-html-pending">HTML 卡片尚未获准运行</div>;
  return (
    <div className="bih-html-pending" data-bih-editor="">
      <strong>允许这张卡片运行脚本？</strong>
      <span>脚本可读写本看板的卡片、数据和视图。仅在信任来源时允许。代码变更后会再次询问。</span>
      <details>
        <summary>查看 HTML 和脚本</summary>
        <pre>{String(widget.html || '')}</pre>
      </details>
      <button
        className="bih-btn"
        onClick={(e) => {
          e.stopPropagation();
          if (!e.nativeEvent.isTrusted) return;
          try {
            if (digest) localStorage.setItem(key, digest);
          } catch {
            /* ephemeral */
          }
          set(true);
        }}
      >
        信任并运行
      </button>
    </div>
  );
}
export function HtmlCard({ widget, data }: { widget: WidgetSpec; data?: WidgetQueryResult }) {
  const runtime = useContext(HtmlRuntime);
  return runtime ? (
    <TrustPrompt
      key={JSON.stringify([runtime.key, widget.id, widget.html])}
      widget={widget}
      data={data}
      runtime={runtime}
    />
  ) : (
    <span>HTML 卡片需要看板上下文。</span>
  );
}
