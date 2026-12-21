import { installStudio } from "./bridge";
import { setCanvas, settleCanvas } from "../studio/canvasStore";

type Reply = {
  data: any;
  revision: string;
  documentId: string;
  dirty: boolean;
};
let formDirty = false;
export function setFormDirty(dirty: boolean) {
  formDirty = dirty;
  send("editing", dirty || !!document.querySelector("[data-vf-pending=true]"));
}
let port: MessagePort,
  seq = 0;
const pending = new Map<
  number,
  { resolve: (v: Reply) => void; reject: (e: Error) => void }
>();
export function send(action: string, value?: unknown) {
  port.postMessage({ action, value });
}
export function call(route: string, method = "GET", body?: unknown) {
  return new Promise<Reply>((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, request: { route, method, body } });
  });
}
function notice(e: unknown) {
  setCanvas({ notice: String(e) });
}
async function payload(v: RequestInit["body"]) {
  if (typeof v === "string") return JSON.parse(v);
  if (v instanceof FormData) {
    const response = new Response(v),
      boundary = response.headers.get("content-type")?.split("boundary=")[1];
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length > 2200000) throw Error("附件太大，请通过工作区导入");
    let bytes = "";
    for (let i = 0; i < data.length; i += 8192)
      bytes += String.fromCharCode(...data.subarray(i, i + 8192));
    return { multipart: btoa(bytes), boundary };
  }
}
export function connect(channel: MessagePort, reload: () => void) {
  port = channel;
  let buffered = false;
  const pendingForms = new MutationObserver(() => {
    const changed = !!document.querySelector("[data-vf-pending=true]");
    if (changed !== buffered) {
      buffered = changed;
      setFormDirty(formDirty);
    }
  });
  pendingForms.observe(document.body, {
    childList: true,
    attributes: true,
    subtree: true,
    attributeFilter: ["data-vf-pending"],
  });
  port.onmessage = async ({ data }) => {
    if (data.reload) {
      reload();
      return;
    }
    if (data.flush) {
      try {
        if (formDirty || document.querySelector("[data-vf-pending=true]"))
          throw Error("请先应用或取消表单中的修改");
        if (!(await settleCanvas())) throw Error("请先处理看板冲突");
        port.postMessage({ flushed: data.flush });
      } catch (e) {
        port.postMessage({ flushed: data.flush, error: String(e) });
      }
      return;
    }
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.error) entry.reject(new Error(data.error));
    else entry.resolve(data.result);
  };
  installStudio({
    send,
    async fetch(url, init = {}) {
      const route = url.replace(
        /^\/api\/(?:projects\/[^/]+\/(?:documents\/[a-f0-9]{32}\/)?)?/,
        "",
      );
      init.signal?.throwIfAborted();
      try {
        const reply = await call(
          route === "canvas/display" ? "snapshot" : route,
          init.method,
          await payload(init.body),
        );
        init.signal?.throwIfAborted();
        return Response.json(reply.data);
      } catch (e) {
        init.signal?.throwIfAborted();
        return Response.json({ error: String(e) }, { status: 409 });
      }
    },
    changes(after) {
      let stopped = false,
        timer: number;
      const stream: Pick<EventSource, "close" | "onmessage"> = {
        onmessage: null,
        close() {
          stopped = true;
          clearTimeout(timer);
        },
      };
      const poll = async () => {
        try {
          const { data } = await call("feed", "GET", { after });
          if (stopped) return;
          if (data.reset || data.cursor !== after) {
            after = data.cursor;
            stream.onmessage?.call(
              stream as EventSource,
              new MessageEvent("message", { data: JSON.stringify(data) }),
            );
          }
        } catch (e) {
          if (!stopped) notice(e);
        }
        if (!stopped)
          timer = window.setTimeout(poll, document.hidden ? 5000 : 1200);
      };
      timer = window.setTimeout(poll, 1100);
      return stream;
    },
  });
}
