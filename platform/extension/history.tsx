import { useState } from "react";
import { Button, Select } from "@crackrammer/prism-design-react";
import type { Props } from "@prism-rover/extension-api";

type Page = {
  total: number;
  messages: { role: string; text: string; truncated: boolean }[];
};
export function StudioHistory({ api }: Props) {
  const [ids, list] = useState<string[]>(),
    [session, choose] = useState(""),
    [offset, move] = useState(0),
    [page, load] = useState<Page>(),
    [busy, block] = useState(false);
  async function read(id?: string, start = 0) {
    block(true);
    try {
      if (!id) {
        list((await api.call<{ sessions: string[] }>("bi.history")).sessions);
        return;
      }
      const result = await api.call<Page>("bi.history", {
        session: id,
        offset: start,
      });
      choose(id);
      move(start);
      load(result);
    } catch (e) {
      api.notify(String(e), true);
    } finally {
      block(false);
    }
  }
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open && !ids) void read();
      }}
    >
      <summary>Studio 历史会话</summary>
      {ids && !ids.length && <p>当前目录未找到旧会话。</p>}
      {!!ids?.length && (
        <>
          <p>只读浏览。引用会将所选文本加入当前草稿，发送前请检查敏感内容。</p>
          <Select
            aria-label="旧会话"
            disabled={busy}
            value={session}
            onChange={(e) => void read(e.target.value)}
          >
            <option disabled value="">
              选择会话
            </option>
            {ids.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </Select>
          {page?.messages.map((m, i) => (
            <section key={offset + i}>
              <b>{m.role === "assistant" ? "助手" : "用户"}</b>
              <pre>
                {m.text}
                {m.truncated ? "…（已截断）" : ""}
              </pre>
              <Button
                onClick={() => {
                  try {
                    api.compose(
                      "来自 Studio 旧会话的参考资料\n> " +
                        m.text.replaceAll("\n", "\n> ") +
                        "\n",
                    );
                  } catch (e) {
                    api.notify(String(e), true);
                  }
                }}
              >
                引用到草稿
              </Button>
            </section>
          ))}
          {page && (
            <div className="bi-row">
              <Button
                disabled={busy || !offset}
                onClick={() => void read(session, offset - 20)}
              >
                上一页
              </Button>
              <span>
                {offset + page.messages.length} / {page.total}
              </span>
              <Button
                disabled={busy || offset + 20 >= page.total}
                onClick={() => void read(session, offset + 20)}
              >
                下一页
              </Button>
            </div>
          )}
        </>
      )}
    </details>
  );
}
