import { useState, useEffect, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { initializeAppearance } from "./components/appearance";
import { StudioDesign } from "./studio/StudioDesign";
import { BoardDisplay } from "./studio/BoardDisplay";
import BoardPreview from "./studio/BoardPreview";
import { WidgetInspector } from "./studio/WidgetInspector";
import { PreviewBridge } from "./studio/PreviewBridge";
import { MemoryWorkspace } from "./studio/MemoryWorkspace";
import { CatalogSidePanel } from "./studio/CatalogSidePanel";
import { ExploreWorkbench } from "./studio/ExploreWorkbench";
import { DataPanel } from "./studio/BoardPanel";
import { registerCustomThemes } from "./themes/tokens";
import {
  initCanvas,
  useCanvas,
  setCanvas,
  restore,
} from "./studio/canvasStore";
import { call, send, connect } from "./platform/port";
import type {
  WidgetSpec,
  ThemeId,
  CatalogData,
  MetricTreeData,
  SourceEntry,
  ImageAsset,
  ExploreCard,
  ProjectMemoryData,
} from "./types";
import type { CanvasSnapshot } from "./studio/canvasStore";
import type { Board } from "./studio/Harness";
import "./themes/styles.css";
import "./studio/workbench.css";
import "./studio/studio.css";
import "./studio/shell.css";
import "./professional.css";

type Snapshot = CanvasSnapshot & {
  model: Board & {
    relations: { name: string }[];
    views: { view: string; dependencies: string[] }[];
    lineage: unknown;
  };
  catalog: CatalogData;
  metric_tree: MetricTreeData;
};
type Project = {
  phase: string;
  sources: SourceEntry[];
  assets: ImageAsset[];
  tags: Record<string, string>;
  cards: ExploreCard[];
  memory: ProjectMemoryData;
};
type Results = { columns: string[]; rows: Record<string, unknown>[] };
const sections = [
  "看板",
  "数据建模",
  "SQL",
  "探查",
  "记忆",
  "组件库",
  "设置",
  "导出",
  "技能",
] as const;
type Section = (typeof sections)[number] | "属性" | "导入";
const skills = {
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
};
function Editor() {
  const [snap, set] = useState<Snapshot>(),
    [project, show] = useState<Project>(),
    [panel, choose] = useState<Section>("看板");
  const [status, say] = useState(""),
    [busy, block] = useState(false),
    [dirty, mark] = useState(false);
  const [sql, edit] = useState("SELECT 1 AS value"),
    [result, showResult] = useState<Results>();
  const [filename, name] = useState("report.html"),
    [mode, select] = useState("snapshot"),
    [lineage, include] = useState(false);
  const [field, selectField] = useState("global_filters"),
    [draft, type] = useState(""),
    [copy, saveAs] = useState("");
  const [kind, library] = useState("theme"),
    [catalogSpec, specify] = useState("");
  const [file, pick] = useState(""),
    [decisions, decide] = useState("{}"),
    [unlock, gate] = useState(false);
  const [tables, change] = useState<
    {
      source_id: string;
      sheet: string | null;
      table_name: string;
      mode: string;
      enabled: boolean;
      filename: string;
    }[]
  >([]);
  const [proposals, list] = useState<
    { proposal_id: string; status: string; title: string; content?: string }[]
  >([]);
  const {
    page,
    filters,
    target,
    targetSubcard,
    selected,
    history,
    focus,
    documentId,
    pid,
  } = useCanvas();
  const open = async () => {
    const { data: s } = await call("snapshot");
    registerCustomThemes(s.catalog.custom_themes || []);
    set(s);
    initCanvas(s, refresh);
  };
  const refresh = () => {
    void open().catch((e) => say(String(e)));
  };
  const loadProject = async () => {
    const { data: p } = await call("project");
    for (const asset of p.assets || [])
      asset.url = (await call("assets/" + asset.asset_id + "/file")).data.url;
    show(p);
  };
  const run = async (task: () => Promise<unknown>) => {
    say("");
    block(true);
    try {
      await task();
    } catch (e) {
      say(String(e));
    } finally {
      block(false);
    }
  };
  const act = async (route: string, body: unknown) => {
    await call(route, "POST", body);
    await open();
  };
  const reference = (w: WidgetSpec) => {
    setCanvas({
      target: w.id,
      selected: w.id,
      focus: false,
      targetSubcard: null,
    });
    send("compose", "");
  };
  function configure(key: string) {
    selectField(key);
    const value =
      key === "metric_tree"
        ? snap?.metric_tree
        : key === "meta"
          ? Object.fromEntries(
              [
                "title",
                "subtitle",
                "data_range",
                "org_badge",
                "caliber_note",
                "section_meta",
                "nav_groups",
              ].map((k) => [k, (page as any)?.[k]]),
            )
          : (page as any)?.[key];
    type(
      JSON.stringify(value ?? (key === "global_filters" ? [] : {}), null, 2),
    );
  }
  const visit = (next: Section) => {
    if (
      panel === "记忆" &&
      dirty &&
      next !== panel &&
      !confirm("放弃尚未保存的记忆草稿？")
    )
      return;
    mark(false);
    choose(next);
    say("");
    if (next === "设置") configure(field);
    if (next === "记忆" || next === "探查" || next === "导入")
      void run(async () => {
        await loadProject();
        if (next === "记忆") await review();
      });
  };
  async function review() {
    const { data } = await call("context/proposals");
    list(data.proposals || data.items || []);
  }
  useEffect(() => {
    if (!project) return;
    change(
      project.sources.flatMap((s) =>
        (s.kind === "excel" && s.sheets?.length ? s.sheets : [null]).map(
          (sheet) => ({
            source_id: s.source_id,
            filename: s.filename,
            sheet,
            table_name:
              s.materialized_tables?.[sheet || "__default__"] ||
              s.sheet_summaries?.[sheet || ""]?.suggested_table ||
              s.suggested_table,
            enabled: true,
            mode: "replace",
          }),
        ),
      ),
    );
  }, [project]);
  useEffect(() => {
    refresh();
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCanvas({ focus: false });
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        send("save");
      }
    };
    window.addEventListener("keydown", keys);
    window.addEventListener("bih-board-changed", refresh);
    return () => {
      window.removeEventListener("keydown", keys);
      window.removeEventListener("bih-board-changed", refresh);
    };
  }, []);
  useEffect(() => {
    if (documentId)
      send("selection", {
        widgetId: target || selected,
        subcardId: targetSubcard?.id,
        filters,
      });
  }, [documentId, filters, target, targetSubcard, selected]);
  const onDirty = useCallback((_: string, value: boolean) => mark(value), []);
  const custom = Object.fromEntries(
    (snap?.catalog.components || []).map((c) => [c.id, c]),
  );
  const full =
    panel === "记忆" || panel === "探查" || panel === "SQL" || panel === "导入";
  return (
    <div className="cdx-app-root hs-shell pro">
      {!focus && (
        <header>
          {sections.map((label) => (
            <button
              key={label}
              aria-pressed={label === panel}
              onClick={() => visit(label)}
            >
              {label}
            </button>
          ))}
          <span className="spacer" />
          {history.undo && <button onClick={() => void restore()}>撤销</button>}
          {history.redo && (
            <button onClick={() => void restore(true)}>重做</button>
          )}
          <button onClick={refresh}>刷新</button>
          <button onClick={() => send("display")}>独立展示</button>
          <button
            className="primary"
            disabled={busy || !page}
            onClick={() => send("save")}
          >
            保存
          </button>
        </header>
      )}
      {status && (
        <div role="status">
          {status}
          <button onClick={() => say("")}>关闭</button>
        </div>
      )}
      {snap && page ? (
        <div className="space">
          {!full && (
            <main className="cdx-center-scroll">
              <PreviewBridge />
              <BoardPreview
                visible
                inspect={(w) => {
                  setCanvas({ selected: w.id });
                  visit("属性");
                }}
                reference={reference}
                catalog={() => visit("组件库")}
                tree={snap.metric_tree}
                custom={custom}
              />
            </main>
          )}
          {panel !== "看板" && !focus && (
            <aside className={full ? "wide" : "side"}>
              <div className="section">
                <b>{panel}</b>
                <span className="spacer" />
                <button onClick={() => visit("看板")}>返回看板</button>
              </div>
              {panel === "属性" && (
                <WidgetInspector
                  componentIds={Object.keys(custom)}
                  reference={reference}
                  relations={snap.model.relations.map((r) => r.name)}
                />
              )}
              {panel === "数据建模" && (
                <>
                  <DataPanel
                    pid={pid}
                    board={snap.model}
                    openBoards={() => visit("看板")}
                    files={() => visit("导入")}
                    explore={() => visit("探查")}
                    onQuery={(s) => {
                      edit(s);
                      visit("SQL");
                    }}
                    onUpdated={refresh}
                  />
                  <div className="form">
                    <b>视图依赖</b>
                    {snap.model.views.map((v) => (
                      <div key={v.view}>
                        {v.dependencies.join(" + ")} → <strong>{v.view}</strong>
                      </div>
                    ))}
                    <details>
                      <summary>完整血缘</summary>
                      <pre>{JSON.stringify(snap.model.lineage, null, 2)}</pre>
                    </details>
                    {snap.model.can_refresh && (
                      <button
                        onClick={() =>
                          void run(() =>
                            act("refresh", { revision: snap.model.revision }),
                          )
                        }
                      >
                        刷新数据集
                      </button>
                    )}
                  </div>
                </>
              )}
              {panel === "SQL" && (
                <div className="form">
                  <div>
                    {snap.model.relations.map((r) => (
                      <button
                        key={r.name}
                        onClick={() =>
                          edit(
                            'SELECT * FROM "' +
                              r.name.replaceAll('"', '""') +
                              '" LIMIT 100',
                          )
                        }
                      >
                        {r.name}
                      </button>
                    ))}
                  </div>
                  <textarea
                    aria-label="看板 SQL"
                    rows={6}
                    value={sql}
                    onChange={(e) => edit(e.target.value)}
                  />
                  <div>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          showResult(undefined);
                          showResult(
                            (await call("sql", "POST", { sql, limit: 500 }))
                              .data,
                          );
                        })
                      }
                    >
                      运行查询
                    </button>{" "}
                    <button
                      onClick={() =>
                        send("compose", "请分析当前看板查询\n" + sql)
                      }
                    >
                      交给分析师
                    </button>
                  </div>
                  {result && (
                    <div className="results">
                      <table>
                        <thead>
                          <tr>
                            {result.columns.map((c) => (
                              <th key={c}>{c}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {result.rows.map((r, i) => (
                            <tr key={i}>
                              {result.columns.map((c) => (
                                <td key={c}>{String(r[c] ?? "—")}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
              {panel === "技能" && (
                <div className="form">
                  {Object.entries(skills).map(([id, label]) => (
                    <button
                      key={id}
                      onClick={() =>
                        send(
                          "compose",
                          "请调用 bi__skill 加载 " +
                            id +
                            " 技能，按其流程进行" +
                            label +
                            "。",
                        )
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {panel === "组件库" && (
                <>
                  <details className="form">
                    <summary>添加或更新项目资源</summary>
                    <select
                      aria-label="资源类型"
                      value={kind}
                      onChange={(e) => library(e.target.value)}
                    >
                      <option value="theme">主题</option>
                      <option value="template">模板</option>
                      <option value="module">模块</option>
                      <option value="component">组件</option>
                    </select>
                    <textarea
                      aria-label="资源定义"
                      rows={7}
                      value={catalogSpec}
                      onChange={(e) => specify(e.target.value)}
                      placeholder="输入包含 id 的 JSON，已有同名资源会更新"
                    />
                    <button
                      disabled={busy || !catalogSpec}
                      onClick={() =>
                        void run(async () => {
                          await act("library", {
                            name: kind,
                            spec: JSON.parse(catalogSpec),
                          });
                          say("已保存到项目库");
                        })
                      }
                    >
                      保存到项目库
                    </button>
                  </details>
                  <CatalogSidePanel
                    projectId={pid}
                    documentId={documentId}
                    catalog={snap.catalog}
                    activeThemeId={page.theme}
                    hasPage
                    onApplyTheme={(theme) =>
                      run(() => act("configure", { theme }))
                    }
                    onCatalogMutated={open}
                    onAskAgentPrompt={(p) => send("compose", p)}
                  />
                </>
              )}
              {panel === "设置" && (
                <div className="form">
                  <select
                    aria-label="看板设置"
                    value={field}
                    onChange={(e) => configure(e.target.value)}
                  >
                    <option value="global_filters">全局筛选</option>
                    <option value="section_controls">分区控件</option>
                    <option value="metric_tree">指标树</option>
                    <option value="meta">页面与导航</option>
                  </select>
                  <textarea
                    aria-label="设置定义"
                    rows={14}
                    value={draft}
                    onChange={(e) => type(e.target.value)}
                  />
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await act("configure", { [field]: JSON.parse(draft) });
                        say("已更新草稿");
                      })
                    }
                  >
                    应用设置
                  </button>
                  <input
                    placeholder="副本.bihx"
                    value={copy}
                    onChange={(e) => saveAs(e.target.value)}
                  />
                  <button
                    disabled={!copy.endsWith(".bihx")}
                    onClick={() => send("save", copy)}
                  >
                    另存为
                  </button>
                </div>
              )}
              {panel === "导出" && (
                <div className="form">
                  <input
                    aria-label="导出文件名"
                    value={filename}
                    onChange={(e) => name(e.target.value)}
                  />
                  <select
                    aria-label="导出方式"
                    value={mode}
                    onChange={(e) => select(e.target.value)}
                  >
                    <option value="snapshot">静态快照</option>
                    <option value="inline">离线交互 · 内置 WASM</option>
                    <option value="cdn">交互 · CDN</option>
                  </select>
                  <label>
                    <input
                      type="checkbox"
                      checked={lineage}
                      onChange={(e) => include(e.target.checked)}
                    />{" "}
                    附带血缘信息
                  </label>
                  <p>
                    导出到项目目录。交互模式会嵌入数据副本，分享前请检查敏感信息。
                  </p>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await call("export", "POST", {
                          filename,
                          mode: mode === "snapshot" ? mode : "wasm",
                          wasm_runtime: mode === "cdn" ? "cdn" : "inline",
                          with_lineage: lineage,
                          active_global_filters: filters,
                          allow_pii: false,
                        });
                        say("已导出 " + filename);
                      })
                    }
                  >
                    导出 HTML
                  </button>
                </div>
              )}
              {panel === "导入" && (
                <div className="form">
                  <div>
                    <input
                      aria-label="项目数据路径"
                      placeholder="项目内文件，如 sales.csv"
                      value={file}
                      onChange={(e) => pick(e.target.value)}
                    />{" "}
                    <button
                      disabled={!file || busy}
                      onClick={() =>
                        void run(async () => {
                          await call("source", "POST", { path: file });
                          await loadProject();
                        })
                      }
                    >
                      添加数据源
                    </button>{" "}
                    <button onClick={() => visit("探查")}>上传与预览</button>
                  </div>
                  {tables.map((row, i) => (
                    <div className="section" key={i}>
                      <label>
                        <input
                          type="checkbox"
                          checked={row.enabled}
                          onChange={() =>
                            change(
                              tables.map((t) =>
                                t === row
                                  ? { ...row, enabled: !row.enabled }
                                  : t,
                              ),
                            )
                          }
                        />{" "}
                        {row.filename} {row.sheet}
                      </label>
                      <input
                        aria-label="表名"
                        value={row.table_name}
                        onChange={(e) =>
                          change(
                            tables.map((t) =>
                              t === row
                                ? { ...row, table_name: e.target.value }
                                : t,
                            ),
                          )
                        }
                      />
                      <select
                        value={row.mode}
                        onChange={(e) =>
                          change(
                            tables.map((t) =>
                              t === row ? { ...row, mode: e.target.value } : t,
                            ),
                          )
                        }
                      >
                        <option value="replace">替换</option>
                        <option value="append">追加</option>
                      </select>
                    </div>
                  ))}
                  <label>
                    <input
                      type="checkbox"
                      checked={unlock}
                      onChange={(e) => gate(e.target.checked)}
                    />{" "}
                    确认指标口径并进入分析阶段
                  </label>
                  {unlock && (
                    <textarea
                      aria-label="口径决策"
                      rows={6}
                      value={decisions}
                      onChange={(e) => decide(e.target.value)}
                    />
                  )}
                  <button
                    className="primary"
                    disabled={busy || !tables.some((t) => t.enabled)}
                    onClick={() =>
                      void run(async () => {
                        await act("materialize", {
                          specs: tables
                            .filter((t) => t.enabled)
                            .map(({ source_id, sheet, table_name, mode }) => ({
                              source_id,
                              sheet,
                              table_name,
                              mode,
                            })),
                          unlock_phase_2: unlock,
                          decisions: unlock ? JSON.parse(decisions) : {},
                          note: "",
                        });
                        visit("数据建模");
                      })
                    }
                  >
                    导入选中数据
                  </button>
                </div>
              )}
              {panel === "探查" && project && (
                <ExploreWorkbench
                  projectId={pid}
                  documentId={documentId}
                  phase={project.phase}
                  themeId={(page.theme || "exec_brief") as ThemeId}
                  sources={project.sources}
                  assets={project.assets}
                  imageTags={project.tags}
                  cards={project.cards}
                  onRefresh={loadProject}
                  onOpenMaterializeWizard={() => visit("导入")}
                />
              )}
              {panel === "记忆" && project && (
                <>
                  <MemoryWorkspace
                    projectId={pid}
                    memory={project.memory}
                    onRefresh={loadProject}
                    onDirtyChange={onDirty}
                  />
                  <div className="form">
                    <b>共享审批</b>
                    {proposals.map((p) => (
                      <div key={p.proposal_id}>
                        {p.title} · {p.status}
                        <pre>{p.content}</pre>
                        {p.status === "pending" &&
                          ["approve", "reject"].map((a) => (
                            <button
                              key={a}
                              onClick={() =>
                                void run(async () => {
                                  await call(
                                    "context/proposals/" +
                                      p.proposal_id +
                                      "/" +
                                      a,
                                    "POST",
                                    { reviewer: "analyst" },
                                  );
                                  await review();
                                })
                              }
                            >
                              {a === "approve" ? "批准" : "拒绝"}
                            </button>
                          ))}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </aside>
          )}
        </div>
      ) : (
        !status && <p>正在读取看板…</p>
      )}
    </div>
  );
}
window.addEventListener(
  "message",
  async (e) => {
    if (e.source !== parent || !e.ports[0]) return;
    connect(e.ports[0], () =>
      window.dispatchEvent(new Event("bih-board-changed")),
    );
    initializeAppearance();
    const root = createRoot(document.getElementById("root")!);
    if (e.data.display) {
      const { data } = await call("snapshot");
      root.render(
        <StudioDesign>
          <BoardDisplay
            projectId={data.project_id}
            documentId={data.document_id}
          />
        </StudioDesign>,
      );
    } else
      root.render(
        <StudioDesign>
          <Editor />
        </StudioDesign>,
      );
  },
  { once: true },
);
