import { confirmInApp } from "../components/confirm";
import { useState } from "react";
import {
  Field,
  Fields,
  Dictionary,
  Controls,
  List,
  Tags,
  unique,
  type Obj,
} from "./VisualFields";
import type { PageSpec } from "../types";
import { safeHref } from "../runtime/sanitize";

const labels: Record<string, string> = {
  global_filters: "全局筛选",
  section_controls: "分区控件",
  metric_tree: "指标树",
  meta: "页面与导航",
};
const metaKeys = [
  "title",
  "subtitle",
  "org_badge",
  "data_date",
  "data_range",
  "caliber_note",
  "nav_groups",
  "nav_links",
  "header_links",
  "section_meta",
  "insights",
];
function initial(field: string, page: PageSpec, tree: any): any {
  if (field === "metric_tree")
    return (
      tree ?? {
        meta: { title: "指标口径" },
        sections: [],
        groups: [],
        metrics: {},
      }
    );
  if (field === "meta")
    return Object.fromEntries(
      metaKeys
        .filter((k) => Object.hasOwn(page, k))
        .map((k) => [k, (page as Obj)[k]]),
    );
  return (page as Obj)[field] ?? (field === "global_filters" ? [] : {});
}
const targets = { _blank: "新窗口", _self: "当前窗口" };
function Meta({
  value,
  set,
  sections,
  anchors,
}: {
  value: Obj;
  set: (o: Obj) => void;
  sections: string[];
  anchors: string[];
}) {
  const change = (k: string) => (v: any) => set({ ...value, [k]: v });
  return (
    <>
      <Fields
        obj={value}
        set={set}
        defs={{
          title: "看板标题",
          subtitle: "副标题",
          org_badge: "组织标识",
          data_date: ["建模日期", "date"],
          data_range: "数据周期",
          caliber_note: ["口径说明", "memo"],
        }}
      />
      {["header_links", "nav_links"].map((k) => (
        <List
          key={k}
          title={k === "header_links" ? "页首链接" : "导航链接"}
          items={value[k]}
          set={change(k)}
          make={() => ({ label: "", url: "", target: "_blank" })}
        >
          {(v, update) => (
            <Fields
              obj={v}
              set={update}
              defs={{
                label: "链接名称",
                url: "地址",
                target: ["打开方式", targets],
                ...(k === "header_links"
                  ? { badge: "标记" }
                  : {
                      tone: ["色调", { default: "默认", amber: "琥珀" }] as [
                        string,
                        Record<string, string>,
                      ],
                    }),
              }}
            />
          )}
        </List>
      ))}
      <List
        title="导航组"
        items={value.nav_groups}
        set={change("nav_groups")}
        make={() => ({ no: "", items: [] })}
      >
        {(v, update) => (
          <>
            <Fields obj={v} set={update} defs={{ no: "组编号" }} />
            <Tags
              title="分区编号"
              options={sections}
              value={v.items}
              set={(items) => update({ ...v, items })}
            />
          </>
        )}
      </List>
      <details>
        <summary>分区说明与跳转</summary>
        <Dictionary
          title="分区"
          hints={sections}
          value={value.section_meta}
          set={change("section_meta")}
          make={() => ({})}
        >
          {(s, edit) => (
            <>
              <Fields
                obj={s}
                set={edit}
                defs={{
                  subtitle: "说明",
                  download_widget_id: ["下载卡片", "text", anchors],
                  download_filename: "下载文件名",
                }}
              />
              <List
                title="提示"
                items={s.chips}
                make={() => ({ text: "" })}
                set={(chips) => edit({ ...s, chips })}
              >
                {(v, update) => (
                  <Fields
                    obj={v}
                    set={update}
                    defs={{ text: "提示文字", warn: ["警告", "check"] }}
                  />
                )}
              </List>
              <List
                title="跳转卡片"
                items={s.jump_cards}
                make={() => ({
                  title: "",
                  desc: "",
                  url: "",
                  link_label: "打开",
                })}
                set={(jump_cards) => edit({ ...s, jump_cards })}
              >
                {(v, update) => (
                  <Fields
                    obj={v}
                    set={update}
                    defs={{
                      title: "标题",
                      desc: "描述",
                      url: "地址",
                      link_label: "链接文字",
                      target: ["打开方式", targets],
                    }}
                  />
                )}
              </List>
            </>
          )}
        </Dictionary>
      </details>
      <details>
        <summary>文字洞察</summary>
        <Dictionary
          title="槽位"
          value={value.insights}
          set={change("insights")}
          make={() => ""}
        >
          {(v, update) => (
            <Field title="洞察正文" value={v} kind="memo" change={update} />
          )}
        </Dictionary>
      </details>
    </>
  );
}
function Metrics({ tree, set }: { tree: Obj; set: (v: Obj) => void }) {
  const meta = tree.meta,
    metrics = tree.metrics;
  const groups = tree.groups ?? [],
    sections = tree.sections ?? [];
  const names = Object.keys(metrics);
  function replaceMetrics(next: Obj) {
    const added = Object.keys(next).find((k) => !Object.hasOwn(metrics, k));
    const removed = names.find((k) => !Object.hasOwn(next, k));
    const changed = removed
      ? groups.map((g: Obj) => ({
          ...g,
          families: (g.families || []).map((f: Obj) => ({
            ...f,
            ids: (f.ids || []).flatMap((id: string) =>
              id === removed ? (added ? [added] : []) : [id],
            ),
          })),
        }))
      : groups;
    set({ ...tree, groups: changed, metrics: next });
  }
  return (
    <>
      <div className="vf-line">
        <strong>{names.length} 个指标</strong>
        <span>
          {groups.length} 组 · {sections.length} 个分区
        </span>
      </div>
      <Fields
        obj={meta}
        set={(meta) => set({ ...tree, meta })}
        defs={{ title: "指标树名称", root_label: "根节点名称" }}
      />
      <details>
        <summary>摘要与诊断</summary>
        <Fields
          obj={meta}
          set={(meta) => set({ ...tree, meta })}
          defs={{
            kicker: "引题",
            headline: "摘要",
            subtitle: "副标题",
            data_date: ["数据日期", "date"],
            data_month: "月份",
            version: "版本",
            status_headline: "状态标题",
            status_sub: "状态注释",
            tree_sub: "树说明",
            source_note: "来源",
            footer_title: "页尾标题",
            footer_note: "页尾注释",
          }}
        />
        <List
          title="诊断"
          items={meta.diagnoses}
          make={() => ({ tone: "info", tag: "", title: "", body: "" })}
          set={(diagnoses) => set({ ...tree, meta: { ...meta, diagnoses } })}
        >
          {(v, edit) => (
            <Fields
              obj={v}
              set={edit}
              defs={{
                tag: "标签",
                tone: [
                  "级别",
                  { good: "良好", info: "信息", warn: "警告", alert: "异常" },
                ],
                title: "标题",
                body: ["说明", "memo"],
              }}
            />
          )}
        </List>
      </details>
      <Dictionary
        title="指标"
        value={metrics}
        set={replaceMetrics}
        make={(id) => ({ id, name: id, definition: "", formula: "" })}
        rename={(_, id, m) => ({ ...m, id })}
      >
        {(m, edit) => (
          <>
            <Fields
              obj={m}
              set={edit}
              defs={{
                name: "指标名称",
                unit: "单位",
                definition: ["定义", "memo"],
                formula: ["公式", "memo"],
                aggregation: [
                  "聚合方式",
                  "text",
                  ["sum", "avg", "count", "count_distinct", "min", "max"],
                ],
                grain: "统计粒度",
                nonAdditive: ["不可加", "check"],
                clarify: ["待澄清", "check"],
              }}
            />
            <details>
              <summary>维度、别名与归属</summary>
              <Fields
                obj={m}
                set={edit}
                defs={{
                  legacy: "旧名称",
                  type: "类型",
                  typeLabel: "类型名称",
                  status: "状态",
                  timeField: "时间字段",
                  timeGrains: "时间粒度",
                  owner: "负责人",
                  version: "版本",
                  caveats: "注意事项",
                  group: "组名",
                  group_id: ["组标识", "text", groups.map((g: Obj) => g.id)],
                  family: "指标族",
                }}
              />
              <Tags
                title="别名"
                value={m.aliases}
                set={(aliases) => edit({ ...m, aliases })}
              />
              <Tags
                title="所属分区"
                value={m.sections}
                options={sections.map((s: Obj) => s.id)}
                set={(sections) => edit({ ...m, sections })}
              />
              <Tags
                title="默认条件"
                value={m.defaultFilters}
                set={(defaultFilters) => edit({ ...m, defaultFilters })}
              />
              {["allowed", "forbidden"].map((k) => (
                <Tags
                  key={k}
                  title={k === "allowed" ? "可用维度" : "禁用维度"}
                  value={m.dimensions?.[k]}
                  set={(a) =>
                    edit({ ...m, dimensions: { ...m.dimensions, [k]: a } })
                  }
                />
              ))}
            </details>
          </>
        )}
      </Dictionary>
      <List
        title="指标组"
        items={groups}
        make={() => ({
          id: unique(
            "g",
            groups.map((g: Obj) => g.id),
          ),
          name: "新分组",
          color: "#375be5",
          families: [],
        })}
        set={(groups) => set({ ...tree, groups })}
      >
        {(g, edit) => (
          <>
            <Fields
              obj={g}
              set={edit}
              defs={{ id: "组标识", name: "组名称", color: ["颜色", "color"] }}
            />
            <List
              title="指标族"
              items={g.families}
              set={(families) => edit({ ...g, families })}
              make={() => ({ name: "新指标族", ids: [] })}
            >
              {(f, change) => (
                <>
                  <Field
                    title="族名称"
                    value={f.name}
                    change={(name) => change({ ...f, name })}
                  />
                  {names.length === 0 && <small>请先添加指标</small>}
                  {names.map((id) => (
                    <Field
                      key={id}
                      kind="check"
                      title={metrics[id].name + " · " + id}
                      value={f.ids.includes(id)}
                      change={(on) =>
                        change({
                          ...f,
                          ids: on
                            ? [...f.ids, id]
                            : f.ids.filter((i: string) => i !== id),
                        })
                      }
                    />
                  ))}
                </>
              )}
            </List>
          </>
        )}
      </List>
      <List
        title="指标分区"
        items={sections}
        set={(sections) => set({ ...tree, sections })}
        make={() => ({
          id: unique(
            "s",
            sections.map((s: Obj) => s.id),
          ),
          title: "新分区",
          desc: "",
          note: "",
          count: 0,
        })}
      >
        {(s, update) => (
          <Fields
            obj={s}
            set={update}
            defs={{
              id: "分区标识",
              title: "分区名称",
              desc: "描述",
              note: "备注",
              count: ["数量", "number"],
            }}
          />
        )}
      </List>
    </>
  );
}
function uniqueIds(rows: Obj[], title: string) {
  const ids = new Set<string>();
  for (const r of rows) {
    if (
      !r.id?.trim() ||
      r.id !== r.id.trim() ||
      ids.has(r.id) ||
      r.id in Object.prototype ||
      r.id === "prototype"
    )
      throw Error(title + "标识为空、重复或不可用");
    ids.add(r.id);
  }
}
export function prepare(field: string, value: any, page: PageSpec) {
  if (field === "metric_tree") {
    const metrics = Object.values<Obj>(value.metrics);
    if (!value.meta.title?.trim() || metrics.some((m) => !m.name?.trim()))
      throw Error("请填写指标树和指标名称");
    uniqueIds(value.groups || [], "指标组");
    uniqueIds(value.sections || [], "指标分区");
    return {
      ...value,
      meta: { ...value.meta, mappings: metrics.filter((m) => m.legacy).length },
    };
  }
  if (field === "meta") {
    if (!value.title?.trim()) throw Error("请填写标题");
    for (const v of [
      ...(value.header_links || []),
      ...(value.nav_links || []),
      ...Object.values<Obj>(value.section_meta || {}).flatMap(
        (s) => s.jump_cards || [],
      ),
    ])
      if (!safeHref(v.url) || !(v.label || v.title)?.trim())
        throw Error("请填写链接名称与有效地址");
    const changed = Object.fromEntries(
      Object.entries(value).filter(
        ([k, v]) => JSON.stringify(v) !== JSON.stringify((page as Obj)[k]),
      ),
    );
    return changed;
  }
  const all = { ...page, [field]: value };
  const rows = [
    ...(all.global_filters || []),
    ...Object.values<any[]>(all.section_controls || {}).flat(),
  ];
  uniqueIds(rows, "筛选");
  for (const c of rows) {
    if (!c.label?.trim()) throw Error("请填写筛选名称");
    if (c.type === "date_range") {
      for (const d of [
        c.default,
        ...(c.presets || []).map((p: Obj) => p.value),
      ])
        if (d?.start && d.end && d.start > d.end)
          throw Error("开始日期不能晚于结束日期");
    } else {
      const vals = (c.options || []).map((o: Obj) => String(o.value));
      if (new Set(vals).size !== vals.length)
        throw Error("同一筛选的选项值不能重复");
    }
  }
  return value;
}
export function BoardSettings({
  page,
  tree,
  fields,
  apply,
  legacy,
  busy,
  dirty,
}: {
  page: PageSpec;
  tree: any;
  fields: string[];
  apply: (v: Obj) => Promise<void>;
  legacy: () => Promise<any>;
  busy: boolean;
  dirty: (b: boolean) => void;
}) {
  const [field, select] = useState("global_filters");
  const [draft, edit] = useState<{ base: string; value: any }>();
  const [error, fail] = useState("");
  const base = initial(field, page, tree),
    v = draft ? draft.value : base;
  const sections = Array.from(
    new Set(page.widgets.map((w) => w.section || "00")),
  );
  const anchors = page.widgets.map((w) => w.id);
  const controls = {
    fields,
    anchors,
    globals: (page.global_filters || []).map((c) => c.id),
    used: [
      ...(page.global_filters || []),
      ...Object.values(page.section_controls || {}).flat(),
    ].map((c) => c.id),
  };
  function set(value: any) {
    edit({ base: draft?.base ?? JSON.stringify(base), value });
    dirty(true);
    fail("");
  }
  function reset() {
    edit(undefined);
    dirty(false);
    fail("");
  }
  async function submit() {
    try {
      if (draft && draft.base !== JSON.stringify(base))
        throw Error("原设置已更改，请重置并核对");
      const next = prepare(field, v, page);
      await apply({ [field]: next });
      reset();
    } catch (e) {
      fail(String(e));
    }
  }
  return (
    <div className="vf">
      <nav>
        {Object.entries(labels).map(([k, l]) => (
          <button
            type="button"
            key={k}
            aria-pressed={field === k}
            disabled={busy}
            onClick={async () => {
              if (
                field !== k &&
                (!draft || (await confirmInApp("放弃未应用的设置？")))
              ) {
                reset();
                select(k);
              }
            }}
          >
            {l}
          </button>
        ))}
      </nav>
      <fieldset disabled={busy} key={field}>
        {field === "global_filters" && (
          <Controls items={v} set={set} {...controls} />
        )}
        {field === "section_controls" && (
          <>
            <small>选择已有分区或填写分区编号</small>
            <Dictionary
              title="分区"
              value={v}
              set={set}
              hints={sections}
              make={() => []}
            >
              {(items, set) => (
                <Controls items={items} set={set} {...controls} />
              )}
            </Dictionary>
          </>
        )}
        {field === "meta" && (
          <Meta value={v} set={set} sections={sections} anchors={anchors} />
        )}
        {field === "metric_tree" && (
          <>
            <button
              type="button"
              onClick={async () => {
                if (
                  (!draft && !tree) ||
                  (await confirmInApp(
                    "用旧项目指标树替换当前表单？应用后才会更新草稿。",
                  ))
                )
                  void legacy()
                    .then(set)
                    .catch((e) => fail(String(e)));
              }}
            >
              从旧项目载入指标树
            </button>
            <Metrics tree={v} set={set} />
          </>
        )}
      </fieldset>
      <footer>
        {error && <span role="alert">{error}</span>}
        <div className="vf-line">
          <span>{draft ? "尚未应用" : "当前看板"}</span>
          <button disabled={busy || !draft} onClick={reset}>
            重置
          </button>
          <button
            className="primary"
            disabled={busy || !draft}
            onClick={submit}
          >
            应用设置
          </button>
        </div>
      </footer>
    </div>
  );
}
