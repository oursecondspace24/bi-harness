import { confirmInApp } from "../components/confirm";
import { useState } from "react";
import { THEME_PALETTES } from "../themes/tokens";
import {
  Field,
  Fields,
  ValueEditor,
  ChartOptions,
  Dictionary,
  List,
  type Obj,
} from "./VisualFields";
import type { CatalogData, PageSpec } from "../types";

const colors: Record<string, string> = {
  bg: "背景",
  surface: "卡片",
  surfaceMuted: "次级背景",
  border: "边框",
  text: "正文",
  textMuted: "次级文字",
  accent: "强调",
  accentStrong: "深强调",
  positive: "正向",
  negative: "负向",
  warning: "警告",
  gridLine: "网格",
};
const kinds = {
  theme: "主题",
  template: "模板",
  module: "模块",
  component: "组件",
};
type Kind = keyof typeof kinds;
function layout() {
  return { kind: "text", template: "新文本" };
}
function seed(kind: Kind, page: PageSpec): Obj {
  const base = { name: "", id: "" };
  const t = THEME_PALETTES.exec_brief;
  switch (kind) {
    case "theme":
      return {
        ...base,
        palette: t.palette,
        color_scheme: "light",
        tokens: t.tokens,
      };
    case "component":
      return { ...base, default_span: 12, layout: layout() };
    case "module":
      return { ...base, kind: "widget", widgets: [] };
    case "template":
      return {
        ...base,
        default_theme: page.theme,
        widgets: [],
        phase: "phase_2",
      };
  }
}
function Node({ node, set }: { node: Obj; set: (o: Obj) => void }) {
  const child = (k: string) => (v: any) => set({ ...node, [k]: v });
  return (
    <>
      <Fields
        obj={node}
        set={set}
        defs={{
          kind: [
            "元素",
            {
              grid: "网格",
              stack: "堆叠",
              metric: "指标",
              text: "文本",
              badge: "徽标",
              progress: "进度",
              divider: "分隔线",
              chart: "图表",
              table: "表格",
            },
          ],
          span: ["列宽", "number"],
        }}
      />
      {["grid", "stack"].includes(node.kind) ? (
        <>
          <Fields
            obj={node}
            set={set}
            defs={{
              columns: ["列数", "number"],
              direction: ["方向", { row: "横向", column: "纵向" }],
              gap: ["间隔", "number"],
            }}
          />
          <List
            title="子元素"
            items={node.children}
            set={child("children")}
            make={layout}
          >
            {(n, edit) => <Node node={n} set={edit} />}
          </List>
        </>
      ) : (
        <>
          <Fields
            obj={node}
            set={set}
            defs={{
              label: "标签",
              field: "取值字段",
              template: ["文字模板", "memo"],
              format: [
                "数值格式",
                {
                  currency: "货币",
                  number: "数字",
                  percent: "百分比",
                  integer: "整数",
                  decimal: "小数",
                  text: "文字",
                  wan: "万",
                },
              ],
              size: ["字号", { sm: "小", md: "中", lg: "大", xl: "特大" }],
              tone: [
                "色调",
                {
                  neutral: "中性",
                  accent: "强调",
                  positive: "正向",
                  negative: "负向",
                  warning: "警告",
                },
              ],
              target_value: ["目标值", "number"],
            }}
          />
          {node.kind === "chart" && (
            <ChartOptions value={node.option || {}} set={child("option")} />
          )}
          {node.kind === "table" && (
            <List
              title="表格列"
              items={node.table_columns}
              set={child("table_columns")}
              make={() => ({ label: "", field: "" })}
            >
              {(c, edit) => (
                <Fields
                  obj={c}
                  set={edit}
                  defs={{ label: "列标题", field: "字段" }}
                />
              )}
            </List>
          )}
        </>
      )}
    </>
  );
}
export function LibraryEditor({
  page,
  catalog,
  busy,
  save,
  dirty,
}: {
  page: PageSpec;
  catalog: CatalogData;
  busy: boolean;
  save: (o: Obj) => Promise<void>;
  dirty: (b: boolean) => void;
}) {
  const [kind, select] = useState<Kind>("theme");
  const [spec, edit] = useState<Obj>();
  const [error, fail] = useState("");
  const data: Record<Kind, Obj[]> = {
    theme: catalog.custom_themes,
    template: catalog.custom_templates,
    module: catalog.modules,
    component: catalog.components,
  };
  const s = { ...seed(kind, page), ...spec };
  const set = (o?: Obj) => {
    edit(o);
    dirty(!!o);
    fail("");
  };
  const child = (k: string) => (v: any) => set({ ...s, [k]: v });
  const options = Object.fromEntries(
    data[kind].map((t) => [t.id, t.name + " · " + t.id]),
  );
  const widgets = page.widgets.filter((w) => !w.hero_card && !w.section_card);
  async function submit() {
    try {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{1,47}$/.test(s.id) || !s.name.trim())
        throw Error(
          "请填写名称和 2 至 48 位英文标识，以字母开头，可含数字、下划线或短横线",
        );
      if (kind === "theme" && s.palette.length < 4)
        throw Error("调色板请保留至少 4 种颜色");
      if (kind === "module" && !s.widgets.length) throw Error("请选择卡片");
      if (
        Object.hasOwn(options, s.id) &&
        !(await confirmInApp("更新项目资源 " + s.id + "？"))
      )
        return;
      await save({ name: kind, spec: s });
      set();
    } catch (e) {
      fail(String(e));
    }
  }
  return (
    <details className="vf">
      <summary>添加或更新项目资源</summary>
      <fieldset disabled={busy}>
        <Field
          title="资源类型"
          value={kind}
          choices={kinds}
          change={async (k) => {
            if (!spec || (await confirmInApp("放弃资源编辑？"))) {
              select(k);
              set();
            }
          }}
        />
        <Field
          title="载入资源"
          value={Object.hasOwn(options, s.id) ? s.id : ""}
          choices={{ "": "新建", ...options }}
          change={async (id) => {
            if (!spec || (await confirmInApp("放弃资源编辑？")))
              set(data[kind].find((t) => t.id === id));
          }}
        />
        <Fields
          obj={s}
          set={set}
          defs={{ id: "资源标识", name: "资源名称", description: "说明" }}
        />
        {kind === "theme" ? (
          <>
            <Fields
              obj={s}
              set={set}
              defs={{ color_scheme: ["明暗", { light: "浅色", dark: "深色" }] }}
            />
            <div className="vf-grid">
              {Object.keys(colors).map((k) => (
                <Field
                  key={k}
                  title={colors[k]}
                  kind="color"
                  value={s.tokens[k]}
                  change={(v) => child("tokens")({ ...s.tokens, [k]: v })}
                />
              ))}
            </div>
            <Field
              title="页首背景"
              value={s.tokens.heroBg}
              change={(v) => child("tokens")({ ...s.tokens, heroBg: v })}
            />
            <List
              title="系列颜色"
              items={s.palette}
              limit={12}
              make={() => s.tokens.accent}
              set={child("palette")}
            >
              {(v, update) => (
                <Field title="颜色" kind="color" value={v} change={update} />
              )}
            </List>
          </>
        ) : kind === "component" ? (
          <>
            <Field
              title="默认宽度"
              value={s.default_span}
              kind="number"
              change={child("default_span")}
            />
            <Node node={s.layout} set={child("layout")} />
          </>
        ) : (
          <>
            {kind === "template" ? (
              <>
                <Fields
                  obj={s}
                  set={set}
                  defs={{
                    default_theme: [
                      "默认主题",
                      Object.fromEntries(
                        [
                          ...Object.values(THEME_PALETTES),
                          ...catalog.custom_themes,
                        ].map((t) => [t.id, t.name]),
                      ),
                    ],
                    phase: ["阶段", { phase_1: "探查", phase_2: "建模" }],
                  }}
                />
                <button
                  onClick={() =>
                    set({
                      ...s,
                      widgets: page.widgets,
                      global_filters: page.global_filters,
                      section_controls: page.section_controls,
                      section_meta: page.section_meta,
                      nav_groups: page.nav_groups,
                      header_links: page.header_links,
                      nav_links: page.nav_links,
                    })
                  }
                >
                  套用当前布局与筛选
                </button>
              </>
            ) : (
              <>
                <Fields
                  obj={s}
                  set={set}
                  defs={{
                    kind: ["模块类型", { widget: "卡片", section: "分区" }],
                    category: "类别",
                  }}
                />
                <List
                  title="参数"
                  items={s.params}
                  set={child("params")}
                  make={() => ({ name: "" })}
                >
                  {(v, edit) => (
                    <Fields
                      obj={v}
                      set={edit}
                      defs={{
                        name: "参数名",
                        label: "说明",
                        default: "默认值",
                      }}
                    />
                  )}
                </List>
              </>
            )}
            <small>
              选择卡片会包含子卡片、查询与静态内容。保存前请核对数据范围。
            </small>
            {widgets
              .filter((w) => !widgets.some((p) => w.parent_id === p.id))
              .map((w) => (
                <Field
                  key={w.id}
                  title={w.title || w.id}
                  kind="check"
                  value={s.widgets?.some((v: Obj) => v.id === w.id)}
                  change={(on) => {
                    const ids = new Set([w.id]);
                    for (let before = 0; before !== ids.size; ) {
                      before = ids.size;
                      for (const item of widgets)
                        if (item.parent_id && ids.has(item.parent_id))
                          ids.add(item.id);
                    }
                    const rest = (s.widgets || []).filter(
                      (v: Obj) => !ids.has(v.id),
                    );
                    child("widgets")(
                      on
                        ? [
                            ...rest,
                            ...widgets
                              .filter((c) => ids.has(c.id))
                              .map((c) =>
                                c.id === w.id ? { ...c, parent_id: null } : c,
                              ),
                          ]
                        : rest,
                    );
                  }}
                />
              ))}
            <List
              title="已选卡片"
              items={s.widgets}
              set={child("widgets")}
              make={() => ({
                type: "text",
                id: "text_" + Date.now(),
                title: "文本",
                text: "",
              })}
            >
              {(v, edit) => (
                <ValueEditor fixed value={v} title="卡片" set={edit} />
              )}
            </List>
          </>
        )}
      </fieldset>
      <footer>
        {error && <span role="alert">{error}</span>}
        <div className="vf-line">
          <button disabled={busy || !spec} onClick={() => set()}>
            取消
          </button>
          <button className="primary" disabled={busy || !spec} onClick={submit}>
            保存到项目库
          </button>
        </div>
      </footer>
    </details>
  );
}
const decisionLabels = {
  exclude_test_accounts: "排除测试账号",
  deduplicate_orders_by: "订单去重",
  revenue_caliber: "收入口径",
};
export function Decisions({
  value,
  set,
}: {
  value: Obj;
  set: (v: Obj) => void;
}) {
  return (
    <div className="vf vf-list">
      <strong>常用口径</strong>
      <div className="vf-line">
        {Object.entries(decisionLabels).map(([key, label]) => (
          <button
            type="button"
            key={key}
            disabled={Object.hasOwn(value, key)}
            onClick={() =>
              set({
                ...value,
                [key]: key === "exclude_test_accounts" ? true : "",
              })
            }
          >
            ＋ {label}
          </button>
        ))}
      </div>
      <Dictionary
        value={value}
        set={set}
        title="口径"
        labels={decisionLabels}
        make={() => ""}
      >
        {(v, update, key) => {
          if (key === "exclude_test_accounts" && typeof v === "boolean")
            return (
              <Field
                title="统计时排除测试账号"
                kind="check"
                value={v}
                change={update}
              />
            );
          if (
            (key === "deduplicate_orders_by" || key === "revenue_caliber") &&
            typeof v === "string"
          )
            return (
              <Field
                title={
                  key === "deduplicate_orders_by" ? "去重依据" : "收入计算方式"
                }
                value={v}
                change={update}
              />
            );
          return <ValueEditor title="口径值" value={v} set={update} />;
        }}
      </Dictionary>
    </div>
  );
}
