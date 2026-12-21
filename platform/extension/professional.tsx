import { useEffect, useRef, useState } from "react";
import type { Props, State, Frame } from "@prism-rover/extension-api";
type Revision = { documentId: string; revision: string };
type Reply = Revision & { data: unknown; dirty: boolean };
export function displayRequest(r: State) {
  if (
    r.method === "GET" &&
    (r.route === "snapshot" ||
      r.route === "feed" ||
      /^widgets\/[\w-]+$/.test(String(r.route)))
  )
    return true;
  return (
    r.method === "POST" &&
    (r.route === "query_all" ||
      /^widgets\/[\w-]+\/query$/.test(String(r.route)) ||
      (r.route === "html" &&
        ["board", "node", "model", "query"].includes(
          String((r.body as State)?.op),
        )))
  );
}
export function Professional(
  props: Props & {
    update: (frame: Frame, s?: State) => void;
    refresh: EventTarget;
    topic: string;
    pending: (value: boolean) => void;
  },
) {
  const frame = useRef<HTMLIFrameElement>(null),
    latest = useRef(props);
  latest.current = props;
  const [error, fail] = useState("");
  const doc = props.editor!;
  useEffect(() => {
    const iframe = frame.current!;
    let alive = true,
      version: Revision | undefined,
      selection: State = {},
      editing = false,
      documentDirty = false,
      saving = 0,
      chain = Promise.resolve();
    const { port1: port, port2 } = new MessageChannel();
    const { topic, update, refresh } = props;
    const publish = () => {
      if (alive && version)
        update(props.api, { ...version, path: doc.path, ...selection });
    };
    const reload = () => port.postMessage({ reload: true });
    const displays = new Set<() => void>();
    const off = doc.onChange(reload);
    refresh.addEventListener(topic, reload);
    const flushes = new Map<number, (error?: string) => void>();
    const stop = doc.onSave(async (other) => {
      const flush = ++saving;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          flushes.delete(flush);
          reject(Error("等待看板提交超时"));
        }, 12000);
        flushes.set(flush, (error) => {
          clearTimeout(timer);
          error ? reject(Error(error)) : resolve();
        });
        port.postMessage({ flush });
      });
      if (!version || !alive) throw Error("看板尚未就绪");
      const { api } = latest.current;
      await api.call("bi.save", { path: doc.path, ...version, saveAs: other });
      api.notify("已保存 BIHX");
      if (other) api.open(other);
      else {
        documentDirty = false;
        doc.change();
        reload();
      }
    });
    function request(query: State) {
      return latest.current.api.call<Reply>("bi.studio", {
        request: { ...query, path: doc.path, ...version },
      });
    }
    async function start() {
      const { default: html } = await import("./professional.html?raw");
      if (!alive) return;
      iframe.onload = () =>
        iframe.contentWindow?.postMessage({ display: false }, "*", [port2]);
      iframe.srcdoc = html;
      port.onmessage = ({ data }) => {
        if (!alive) return;
        if (data.flushed) {
          flushes.get(data.flushed)?.(data.error);
          flushes.delete(data.flushed);
          return;
        }
        const { action, value, id, request: query } = data;
        const { api, editor } = latest.current;
        if (action) {
          try {
            if (action === "editing") {
              editing = !!value;
              latest.current.pending(editing);
              editor!.change(documentDirty || editing ? version : undefined);
            }
            if (action === "selection") {
              selection = value;
              publish();
            }
            if (action === "save")
              void editor!.save(value).catch((e) => fail(String(e)));
            if (action === "browse") {
              const url = new URL(String(value));
              if (
                ["http:", "https:"].includes(url.protocol) &&
                !url.username &&
                !url.password
              )
                api.browser(url.href);
            }
            if (action === "compose") api.compose(value);
            if (action === "attach") {
              const raw = String(value.png).split(",").pop()!;
              const image = new File(
                [Uint8Array.from(atob(raw), (v) => v.charCodeAt(0))],
                "chart.png",
                { type: "image/png" },
              );
              api.compose("图表 " + value.widgetId + " ", image);
            }
            if (action === "display")
              void api
                .present(doc.path, html, (r) => {
                  if (!displayRequest(r)) throw Error("展示窗口仅供查看");
                  return request(r);
                })
                .then((close) => {
                  if (alive) displays.add(close);
                  else close();
                })
                .catch((e) => fail(String(e)));
          } catch (e) {
            fail(String(e));
          }
          return;
        }
        chain = chain.then(async () => {
          if (!alive) return;
          try {
            const result = await request(query);
            if (!alive) return;
            if (
              query.route === "snapshot" ||
              (query.method !== "GET" &&
                query.route !== "query_all" &&
                !query.route.endsWith("/query") &&
                query.route !== "sql")
            ) {
              version = {
                documentId: result.documentId,
                revision: result.revision,
              };
              documentDirty = result.dirty;
              editor!.change(documentDirty || editing ? version : undefined);
              publish();
              fail("");
            }
            port.postMessage({ id, result });
          } catch (e) {
            if (alive) port.postMessage({ id, error: String(e) });
          }
        });
      };
    }
    void start().catch((e) => fail(String(e)));
    return () => {
      alive = false;
      off();
      stop();
      refresh.removeEventListener(topic, reload);
      port.close();
      iframe.onload = null;
      update(props.api);
      for (const f of flushes.values()) f("看板已关闭");
      for (const close of displays) close();
    };
  }, [props.topic]);
  return (
    <>
      {error && (
        <div className="bi" role="alert">
          {error}
        </div>
      )}
      <iframe
        title="专业看板"
        ref={frame}
        sandbox="allow-scripts allow-downloads allow-modals"
        style={{
          width: "100%",
          height: "100%",
          flex: 1,
          minHeight: 0,
          border: 0,
        }}
      />
    </>
  );
}
