import { useState } from "react";
import { Button, Select } from "@crackrammer/prism-design-react";
import type { Props } from "@prism-rover/extension-api";

type Page = {
  total: number;
  revision: string;
  completed: boolean;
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
  // Keep the imported transcript local until a new message is sent.
  async function continueSession() {
    if (!page || !api.importConversation) return;
    block(true);
    try {
      if (page.total > 256)
        throw Error("超过 256 条消息，请改为引用需要的片段。");
      const items: Page["messages"] = [];
      while (items.length < page.total) {
        const batch = await api.call<Page>("bi.history", {
          session,
          offset: items.length,
        });
        if (
          !batch.completed ||
          batch.revision !== page.revision ||
          batch.total !== page.total ||
          !batch.messages.length
        )
          throw Error("旧会话已变化，请重新打开核对。");
        items.push(...batch.messages);
      }
      if (items.some((m) => m.truncated))
        throw Error("有消息过长，请改用选段引用。");
      const messages: { role: "user" | "assistant"; text: string }[] = [];
      for (const m of items) {
        if (m.role !== "user" && m.role !== "assistant")
          throw Error("不支持的会话记录。");
        if (m.text.trim()) messages.push({ role: m.role, text: m.text });
      }
      if (messages[0]?.role !== "user" || messages.at(-1)?.role !== "assistant")
        throw Error("请等待原会话完成，或选取片段引用。");
      if (
        new TextEncoder().encode(messages.map((m) => m.text).join("")).length >
        512 * 1024
      )
        throw Error("会话超过 512 KiB，请改为引用需要的片段。");
      await api.importConversation("Studio · " + session, messages);
      api.notify("已创建会话，发送下一条消息时将使用近期对话作为上下文。");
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
          {page && api.importConversation && (
            <details>
              <summary>导入并继续对话</summary>
              <p>
                复制全部 {page.total}{" "}
                条对话到新会话，保留原记录。发送后近期内容会提供给模型。不会沿用旧授权、执行命令或接管旧任务。
              </p>
              {!page.completed && (
                <p>会话尚未正常结束，请等待任务完成，或选取片段引用。</p>
              )}
              <Button
                disabled={
                  busy || !api.threadId || !page.total || !page.completed
                }
                onClick={() => void continueSession()}
              >
                创建独立会话
              </Button>
              {!api.threadId && <p>请先选择接收对话的 BI 助手会话。</p>}
            </details>
          )}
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
