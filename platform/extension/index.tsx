import { StudioHistory } from "./history";
import { Professional } from "./professional";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Button,
  Input,
  Select,
  Textarea,
} from "@crackrammer/prism-design-react";
import {
  ChartNoAxesCombined,
  Database,
  FolderInput,
  Play,
  RefreshCw,
  Save,
  Table2,
} from "lucide-react";
import type {
  Extension,
  Props,
  Frame,
  State,
} from "@prism-rover/extension-api";
import "./studio.css";
type Table = {
  table_name: string;
  sheet_name?: string;
  source_table?: string;
  source_schema?: string;
};
type Rows = { columns: string[]; rows: State[] };
type Board = {
  documentId: string;
  path: string;
  title: string;
  professional?: boolean;
  revision: string;
  dirty: boolean;
  filters: State[];
  widgets: {
    id: string;
    title: string;
    type: string;
    label: string;
    value: string;
    data: Rows;
  }[];
};
const active = new Map<string, State>();
const listeners = new Set<() => void>();
const key = (api: Frame) =>
  JSON.stringify([api.workspace?.hostId, api.workspace?.id, api.path]);
function update(api: Frame, value?: State) {
  if (value) active.set(key(api), value);
  else active.delete(key(api));
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const refresh = new EventTarget();
const project = (f: Frame) =>
  !!f.workspace && !f.workspace.remote && !f.readOnly;
function Sidebar({ api }: Props) {
  return (
    <div className="bi bi-link">
      <Button onClick={() => api.open("数据分析.bisql")}>
        <Database size={16} />
        数据与查询
      </Button>
    </div>
  );
}
function Home({ api }: Props) {
  return (
    <div className="bi bi-home">
      <Button onClick={() => api.open("数据分析.bisql")}>
        <Table2 size={17} /> 导入数据或打开看板
      </Button>
    </div>
  );
}
function Results({ data }: { data: Rows }) {
  if (!data?.columns) return null;
  return (
    <div className="bi-table">
      <table>
        <thead>
          <tr>
            {data.columns.map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row, i) => (
            <tr key={i}>
              {data.columns.map((k) => (
                <td key={k}>{String(row[k] ?? "—")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function Data({ api }: Props) {
  const [legacy, includeLegacy] = useState(false);
  const [template, pickTemplate] = useState("");
  const [recover, renameDraft] = useState<Record<string, string>>({});
  const [boards, setBoards] = useState<{
    templates: { id: string; name?: string }[];
    drafts: {
      path: string;
      documentId: string;
      revision: string;
      missing: boolean;
    }[];
  }>({ templates: [], drafts: [] });
  const [name, setName] = useState(""),
    [datasets, embed] = useState<string[]>([]);
  const [files, setFiles] = useState<string[]>([]),
    [schema, setSchema] = useState<State[]>([]);
  const [file, choose] = useState(""),
    [tables, setTables] = useState<Table[]>([]),
    [index, pick] = useState(0),
    [table, rename] = useState("");
  const [error, fail] = useState(""),
    [busy, work] = useState(false);
  const [sql, edit] = useState(String(api.state.get("sql")?.text ?? "")),
    [data, show] = useState<Rows>();
  const [offset, page] = useState(0);
  const task = async (fn: () => Promise<void>) => {
    work(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail(String(e));
    } finally {
      work(false);
    }
  };
  async function list() {
    const [names, fields, library] = await Promise.all([
      api.call<string[]>("bi.sources"),
      api.call<State[]>("bi.schema"),
      api.call<typeof boards>("bi.boards"),
    ]);
    setBoards(library);
    setFiles(names);
    setSchema(fields);
  }
  useEffect(() => {
    void task(list);
  }, []);
  function select(name: string) {
    choose(name);
    setTables([]);
    pick(0);
    if (!name) return;
    if (name.toLowerCase().endsWith(".bihx")) {
      api.open(name);
      return;
    }
    void task(async () => {
      const r = await api.call<{ tables: Table[] }>("bi.inspect", {
        path: name,
      });
      if (!r.tables?.length) throw Error("文件中没有可导入的数据表");
      setTables(r.tables);
      rename(r.tables[0].table_name);
    });
  }
  function query(start: number) {
    void task(async () => {
      show(await api.call<Rows>("bi.query", { sql, offset: start, limit: 40 }));
      page(start);
    });
  }
  return (
    <div className="bi bi-page">
      <div className="bi-row">
        <h2>数据与查询</h2>
        <Button
          aria-label="刷新数据"
          disabled={busy}
          onClick={() => task(list)}
        >
          <RefreshCw size={15} />
        </Button>
      </div>
      <details>
        <summary>新建看板</summary>
        {!legacy && (
          <Select
            aria-label="看板模板"
            value={template}
            onChange={(e) => pickTemplate(e.target.value)}
          >
            <option value="">空白看板</option>
            {boards.templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name || t.id}
              </option>
            ))}
          </Select>
        )}
        <Input
          aria-label="看板名称"
          placeholder="名称（自动添加 .bihx）"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <label>
          <input
            type="checkbox"
            checked={legacy}
            onChange={(e) => includeLegacy(e.target.checked)}
          />
          复制当前项目旧版 page.json 的布局与组件
        </label>
        <p>选择要嵌入的数据副本，留空可创建空白看板。</p>
        {schema.map((row) => {
          const t = String(row.name ?? row.table_name ?? row.view);
          return (
            <label key={t}>
              <input
                type="checkbox"
                checked={datasets.includes(t)}
                onChange={(e) =>
                  embed(
                    e.target.checked
                      ? [...datasets, t]
                      : datasets.filter((v) => v !== t),
                  )
                }
              />
              {t}
            </label>
          );
        })}
        <Button
          disabled={busy || !name.trim()}
          onClick={() =>
            task(async () => {
              const title = name.trim().replace(/\.bihx$/i, ""),
                path = title + ".bihx";
              await api.call("bi.new", {
                path,
                title,
                datasets,
                legacy,
                ...(!legacy && template ? { template } : {}),
              });
              api.state.set("view:" + path, { mode: "studio" });
              api.open(path);
            })
          }
        >
          创建看板
        </Button>
      </details>
      <section>
        {boards.drafts.length > 0 && (
          <details open>
            <summary>本地草稿 · {boards.drafts.length}</summary>
            {boards.drafts.map((d) => (
              <div key={d.documentId}>
                <p>
                  {d.path} · {d.missing ? "原件失联" : "有未保存修改"}
                </p>
                {!d.missing && (
                  <Button onClick={() => api.open(d.path)}>继续编辑</Button>
                )}
                <Input
                  aria-label={"恢复文件名 " + d.path}
                  placeholder="填写新的 .bihx 文件名"
                  value={recover[d.documentId] || ""}
                  onChange={(e) =>
                    renameDraft({ ...recover, [d.documentId]: e.target.value })
                  }
                />
                <Button
                  disabled={busy || !recover[d.documentId]?.endsWith(".bihx")}
                  onClick={() =>
                    task(async () => {
                      const { path, documentId, revision } = d,
                        saveAs = recover[documentId];
                      await api.call("bi.save", {
                        path,
                        documentId,
                        revision,
                        saveAs,
                      });
                      api.open(saveAs);
                    })
                  }
                >
                  另存草稿
                </Button>
              </div>
            ))}
          </details>
        )}
        <StudioHistory api={api} />
        <h3>工作区文件</h3>
        <Select
          disabled={busy}
          value={file}
          aria-label="选择数据文件"
          onChange={(e) => select(e.target.value)}
        >
          <option value="">选择数据文件或 BIHX 看板</option>
          {files.map((f) => (
            <option key={f}>{f}</option>
          ))}
        </Select>
        {!files.length && !busy && (
          <p>将 CSV、Excel、DuckDB 或 Parquet 放入当前文件夹后刷新。</p>
        )}
        {tables.length > 0 && (
          <>
            <div className="bi-row">
              <Select
                aria-label="工作表"
                value={index}
                onChange={(e) => {
                  const i = Number(e.target.value);
                  pick(i);
                  rename(tables[i].table_name);
                }}
              >
                {tables.map((t, i) => (
                  <option key={i} value={i}>
                    {t.sheet_name ?? t.source_table ?? t.table_name}
                  </option>
                ))}
              </Select>
              <Input
                aria-label="目标表名"
                value={table}
                onChange={(e) => rename(e.target.value)}
              />
            </div>
            <Button
              disabled={busy || !table}
              onClick={() =>
                task(async () => {
                  const { sheet_name, source_table, source_schema } =
                    tables[index];
                  await api.call("bi.import", {
                    path: file,
                    table,
                    sheet_name,
                    source_table,
                    source_schema,
                  });
                  await list();
                  select("");
                  edit('SELECT * FROM "' + table + '" LIMIT 40');
                  api.notify("导入成功");
                })
              }
            >
              <FolderInput size={15} />
              导入本地快照
            </Button>
          </>
        )}
      </section>
      {error && <p role="alert">{error}</p>}
      {schema.length > 0 && (
        <section>
          <h3>已导入的表</h3>
          {schema.map((s, i) => (
            <details key={i}>
              <summary>
                {String(s.name ?? s.table_name ?? s.view ?? "数据表")}
              </summary>
              <pre>{JSON.stringify(s.columns ?? s, null, 2)}</pre>
            </details>
          ))}
        </section>
      )}
      <section>
        <h3>只读 SQL</h3>
        <Textarea
          disabled={busy}
          aria-label="SQL"
          value={sql}
          placeholder="SELECT …"
          onChange={(e) => {
            edit(e.target.value);
            api.state.set("sql", { text: e.target.value });
            show(undefined);
          }}
        />
        <div className="bi-row">
          <Button disabled={busy || !sql} onClick={() => query(0)}>
            <Play size={14} />
            运行查询
          </Button>
          {data && (
            <>
              <Button
                disabled={busy || offset === 0}
                onClick={() => query(offset - 40)}
              >
                上一页
              </Button>
              <Button
                disabled={busy || data.rows.length < 40}
                onClick={() => query(offset + 40)}
              >
                下一页
              </Button>
            </>
          )}
        </div>
        {data && <Results data={data} />}
      </section>
    </div>
  );
}
function Dashboard(props: Props) {
  const [pending, mark] = useState(false);
  const [pro, show] = useState(
    props.api.state.get("view:" + props.editor!.path)?.mode === "studio",
  );
  if (pro)
    return (
      <div
        className="bi"
        style={{
          display: "flex",
          flexDirection: "column",
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        <Professional
          {...props}
          pending={mark}
          update={update}
          topic={key(props.api)}
          refresh={refresh}
        />
        <button
          disabled={pending}
          title={pending ? "请先应用或取消编辑" : undefined}
          style={{ alignSelf: "flex-start", margin: 4 }}
          onClick={() => {
            props.api.state.set("view:" + props.editor!.path, {
              mode: "quick",
            });
            show(false);
          }}
        >
          快速查看
        </button>
      </div>
    );
  return (
    <Quick
      {...props}
      advanced={() => {
        props.api.state.set("view:" + props.editor!.path, { mode: "studio" });
        show(true);
      }}
    />
  );
}
function Quick({ api, editor, advanced }: Props & { advanced: () => void }) {
  const doc = editor!;
  const [board, set] = useState<Board>(),
    [error, fail] = useState(""),
    [selected, select] = useState(""),
    [filters, filter] = useState<State>({}),
    [as, saveAs] = useState("");
  const generation = useRef(0);
  const load = useCallback(async () => {
    const n = ++generation.current;
    try {
      const b = await api.call<Board>("bi.open", { path: doc.path, filters });
      if (n !== generation.current) return;
      if (
        api.state.get("view:" + doc.path)?.mode !== "quick" &&
        (b.professional ||
          !b.widgets.length ||
          b.widgets.some(
            (w) => !["horizontal_bar", "data_table"].includes(w.type),
          ))
      ) {
        advanced();
        return;
      }
      set(b);
      fail("");
      if (b.dirty)
        doc.change({ documentId: b.documentId, revision: b.revision });
      else doc.change();
    } catch (e) {
      if (n === generation.current) {
        set(undefined);
        fail(String(e));
      }
    }
  }, [doc.path, filters, api.threadId]);
  useEffect(() => {
    void load();
    const listener = () => void load();
    refresh.addEventListener(key(api), listener);
    const off = doc.onChange(listener);
    return () => {
      generation.current++;
      off();
      refresh.removeEventListener(key(api), listener);
    };
  }, [load]);
  useEffect(
    () =>
      doc.onSave(async (saveAs) => {
        const target = board ?? (saveAs && doc.draft ? doc.draft : undefined);
        if (!target) throw Error("请先打开看板");
        const { documentId, revision } = target;
        const path = doc.path;
        await api.call("bi.save", { path, revision, documentId, saveAs });
        api.notify("已保存 BIHX");
        if (saveAs) api.open(saveAs);
        else await load();
      }),
    [board, load, doc.draft],
  );
  useEffect(() => {
    if (board && selected && board.widgets.some((w) => w.id === selected)) {
      const { documentId, revision, path } = board;
      update(api, { documentId, revision, path, widgetId: selected, filters });
    }
    return () => update(api);
  }, [selected, board, filters]);
  return (
    <div className="bi bi-page">
      <div className="bi-row">
        <ChartNoAxesCombined size={19} />
        <h2>{board?.title ?? doc.path}</h2>
        <Button onClick={advanced}>专业编辑</Button>
        <Button title="刷新看板" onClick={load}>
          <RefreshCw size={14} />
        </Button>
        <Button disabled={!board || doc.saving} onClick={() => doc.save()}>
          <Save size={15} />
          {doc.saving ? "保存中" : "保存"}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {board && (
        <>
          <p>
            {board.dirty ? "草稿尚未保存 · " : ""}
            点选图表，将当前版本与筛选条件带入对话。
          </p>
          {board.filters.map((f, i) => {
            const id = String(f.id ?? f.key ?? i);
            return (
              <Input
                key={id}
                placeholder={String(f.label ?? id)}
                value={String(filters[id] ?? "")}
                onChange={(e) => {
                  select("");
                  filter({ ...filters, [id]: e.target.value });
                }}
              />
            );
          })}
          {board.widgets.map((w) => {
            const rows = w.data.rows ?? [],
              max = Math.max(
                1,
                ...rows.map((r) => Math.abs(Number(r[w.value]) || 0)),
              );
            return (
              <section key={w.id} className={selected === w.id ? "picked" : ""}>
                <Button
                  aria-pressed={selected === w.id}
                  onClick={() => select(selected === w.id ? "" : w.id)}
                >
                  {w.title || w.id}
                </Button>
                {w.type === "horizontal_bar" ? (
                  rows.map((r, i) => (
                    <div key={i} className="bi-bar">
                      <span>{String(r[w.label])}</span>
                      <i
                        style={{
                          width:
                            (Math.abs(Number(r[w.value])) / max) * 100 + "%",
                        }}
                      />
                      <b>{String(r[w.value])}</b>
                    </div>
                  ))
                ) : (
                  <Results data={w.data} />
                )}
              </section>
            );
          })}
        </>
      )}
      {(board || doc.draft) && (
        <details open={!board || undefined}>
          <summary>另存为</summary>
          <div className="bi-row">
            <Input
              value={as}
              placeholder="副本.bihx"
              onChange={(e) => saveAs(e.target.value)}
            />
            <Button
              disabled={!as.endsWith(".bihx") || doc.saving}
              onClick={() => doc.save(as)}
            >
              另存为
            </Button>
          </div>
        </details>
      )}
    </div>
  );
}
function Reference({ api }: Props) {
  const item = useSyncExternalStore(subscribe, () => active.get(key(api)));
  return item ? (
    <small className="bi bi-ref">
      <ChartNoAxesCombined size={14} />
      {api.path} · {String(item.subcardId || item.widgetId || "看板")}
    </small>
  ) : null;
}
function Resource({ api, event }: Props) {
  const p = (
    event as { payload: { toolName: string; ok: boolean; filePath?: string } }
  ).payload;
  const path = p.filePath;
  useEffect(() => {
    if (path) refresh.dispatchEvent(new Event(key({ ...api, path })));
  }, [event, path]);
  if (!p.ok || !p.toolName.startsWith("bi__") || !path) return null;
  return (
    <div className="bi">
      <Button onClick={() => api.open(path)}>
        <ChartNoAxesCombined size={16} />
        {p.toolName === "bi__patch" ? "查看草稿" : "打开看板"} · {path}
      </Button>
    </div>
  );
}
export default {
  manifest: {
    id: "bi",
    name: "BI Harness",
    version: "1.2.0",
    engines: { rover: "^1.2.0" },
    prompts: Object.entries({
      breakdown: "维度拆解",
      dashboard: "设计看板",
      funnel: "漏斗分析",
      gap: "差距分析",
      "html-to-bihx": "HTML 转看板",
      profile: "数据画像",
      reconcile: "数据核对",
      retention: "留存分析",
      trend: "趋势分析",
      "saas-revenue-audit": "SaaS 收入审计",
    }).map(([name, description]) => ({
      name,
      description,
      text:
        "请调用 bi__skill 加载 " +
        name +
        " 技能，按其流程进行" +
        description +
        "。",
      providers: ["bi.analyst", "bi.audit"],
    })),
    activationEvents: ["onStartup"],
    surfaces: ["desktop"],
    commands: [{ id: "bi.data", title: "数据与查询", shortcut: "Mod+Shift+D" }],
  },
  activate(ctx) {
    ctx.commands.register("bi.data", (api) => {
      if (project(api)) api.open("数据分析.bisql");
    });
    ctx.views.register({
      id: "bi.sidebar",
      location: "sidebar",
      component: Sidebar,
      when: project,
    });
    ctx.views.register({
      id: "bi.home",
      location: "home",
      component: Home,
      when: project,
    });
    ctx.views.register({
      id: "bi.result",
      location: "chat",
      component: Resource,
      when: project,
    });
    ctx.views.register({
      id: "bi.reference",
      location: "composer",
      component: Reference,
      when: project,
    });
    ctx.documents.registerEditor({
      id: "bi.dashboard",
      extensions: [".bihx"],
      component: Dashboard,
      when: project,
      discard: async (api, path, draft) => {
        await api.call("bi.discard", { path, ...draft });
      },
    });
    ctx.documents.registerEditor({
      id: "bi.sql",
      extensions: [".bisql"],
      component: Data,
      when: project,
    });
    ctx.context.register("bi.selection", (f) => active.get(key(f)));
    ctx.cleanup(() => active.clear());
  },
} satisfies Extension;
