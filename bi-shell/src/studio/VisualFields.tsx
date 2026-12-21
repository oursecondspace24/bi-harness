import { useState, type ReactNode } from "react";
import "./visual.css";

export type Obj = Record<string, any>;
type Change = (v: any) => void;
export function updateAt(items: any[], i: number, v: any) {
  return items.map((item, j) => (j === i ? v : item));
}
export function unique(prefix: string, names: string[]) {
  let n = 1;
  while (names.includes(prefix + n)) n++;
  return prefix + n;
}
export function Field({
  title,
  value,
  change,
  kind = "text",
  choices,
  hints,
  placeholder,
}: {
  title: string;
  value: any;
  change: Change;
  kind?: string;
  choices?: Record<string, string>;
  hints?: string[];
  placeholder?: string;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const attrs = { "aria-label": title, value: value ?? "", placeholder };
  return (
    <label className={"vf-cell vf-" + kind}>
      <span>{title}</span>
      {choices ? (
        <select {...attrs} onChange={(e) => change(e.target.value)}>
          {!Object.hasOwn(choices, String(value ?? "")) && (
            <option value={value ?? ""}>{value || "请选择"}</option>
          )}
          {Object.entries(choices).map(([v, l]) => (
            <option value={v} key={v}>
              {l}
            </option>
          ))}
        </select>
      ) : kind === "check" ? (
        <input
          aria-label={title}
          type="checkbox"
          checked={!!value}
          onChange={(e) => change(e.target.checked)}
        />
      ) : kind === "memo" ? (
        <textarea
          rows={3}
          {...attrs}
          onChange={(e) => change(e.target.value)}
        />
      ) : (
        <>
          <input
            type={kind}
            {...attrs}
            step={kind === "number" ? "any" : undefined}
            list={hints?.length ? id : undefined}
            onChange={(e) =>
              change(
                kind === "number"
                  ? e.target.value === ""
                    ? null
                    : e.target.valueAsNumber
                  : e.target.value,
              )
            }
          />
          {hints?.length ? (
            <datalist id={id}>
              {hints.map((h) => (
                <option key={h} value={h} />
              ))}
            </datalist>
          ) : null}
        </>
      )}
    </label>
  );
}
export function Fields({
  obj,
  set,
  defs,
}: {
  obj: Obj;
  set: Change;
  defs: Record<
    string,
    string | [string, string | Record<string, string>, string[]?]
  >;
}) {
  return (
    <div className="vf-grid">
      {Object.entries(defs).map(([k, def]) => {
        const [title, kind, hints] =
          typeof def === "string" ? [def, "text"] : def;
        return (
          <Field
            key={k}
            title={title}
            kind={typeof kind === "string" ? kind : "text"}
            hints={hints}
            choices={typeof kind === "object" ? kind : undefined}
            value={obj[k]}
            change={(v) => set({ ...obj, [k]: v })}
          />
        );
      })}
    </div>
  );
}
export function List({
  title,
  items,
  set,
  make,
  children,
  limit = 5000,
}: {
  title: string;
  items: any[];
  set: Change;
  make: () => any;
  children: (v: any, change: Change, i: number) => ReactNode;
  limit?: number;
}) {
  const rows = Array.isArray(items) ? items : [];
  function move(i: number, to: number) {
    const a = rows.slice();
    a.splice(to, 0, ...a.splice(i, 1));
    set(a);
  }
  return (
    <div className="vf-list">
      <div className="vf-line">
        <strong>
          {title} · {rows.length}
        </strong>
        <button
          type="button"
          disabled={rows.length >= limit}
          onClick={() => set([...rows, make()])}
        >
          ＋ 添加{title}
        </button>
      </div>
      {rows.map((item, i) => (
        <div className="vf-card" key={i}>
          <div className="vf-line">
            <span>
              <small>{i + 1} · </small>
              {String(
                item?.label || item?.title || item?.name || item?.id || title,
              )}
            </span>
            <button
              type="button"
              aria-label={"上移" + title}
              disabled={!i}
              onClick={() => move(i, i - 1)}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label={"下移" + title}
              disabled={i === rows.length - 1}
              onClick={() => move(i, i + 1)}
            >
              ↓
            </button>
            <button
              type="button"
              aria-label={"移除" + title}
              onClick={() => set(rows.filter((_, j) => j !== i))}
            >
              移除
            </button>
          </div>
          {children(item, (v) => set(updateAt(rows, i, v)), i)}
        </div>
      ))}
    </div>
  );
}
export function Dictionary({
  value,
  set,
  title,
  make,
  children,
  hints = [],
  labels,
  rename,
}: {
  value: Obj;
  set: Change;
  title: string;
  make: (name: string) => any;
  children: (v: any, change: Change, key: string) => ReactNode;
  hints?: string[];
  labels?: Record<string, string>;
  rename?: (old: string, key: string, v: any) => any;
}) {
  const obj = value ?? {};
  const [name, type] = useState("");
  const key = name.trim();
  const valid =
    key &&
    !/[\x00-\x1f]/.test(key) &&
    !Object.hasOwn(obj, key) &&
    !(key in Object.prototype) &&
    key !== "prototype";
  return (
    <div className="vf-list">
      <div className="vf-line">
        <Field
          title={title + "标识"}
          value={name}
          hints={hints}
          change={type}
        />
        <button
          type="button"
          disabled={!valid}
          onClick={() => {
            set({ ...obj, [key]: make(key) });
            type("");
          }}
        >
          ＋ 添加{title}
        </button>
      </div>
      {key && !valid && <small role="alert">标识已存在或不可用</small>}
      {Object.entries(obj).map(([k, v]) => (
        <details key={k} className="vf-card" open>
          <summary>
            {labels && Object.hasOwn(labels, k) ? labels[k] : k}
            {typeof v?.name === "string" && v.name ? " · " + v.name : ""}
          </summary>
          <div className="vf-line">
            <button
              type="button"
              onClick={() => {
                const copy = { ...obj };
                delete copy[k];
                set(copy);
              }}
            >
              移除{title}
            </button>
            <button
              type="button"
              disabled={!valid}
              title="先在标识栏填写新名称"
              onClick={() => {
                set(
                  Object.fromEntries(
                    Object.entries(obj).map(([id, x]) =>
                      id === k
                        ? [key, rename ? rename(k, key, x) : x]
                        : [id, x],
                    ),
                  ),
                );
                type("");
              }}
            >
              改为{key || "新标识"}
            </button>
          </div>
          {children(v, (next) => set({ ...obj, [k]: next }), k)}
        </details>
      ))}
    </div>
  );
}
const types: Record<string, string> = {
  string: "文本",
  number: "数字",
  boolean: "开关",
  array: "列表",
  object: "分组",
  null: "空值",
};
const seed: Obj = {
  string: "",
  number: 0,
  boolean: false,
  array: [],
  object: {},
  null: null,
};
export function ValueEditor({
  value,
  set,
  title = "值",
  depth = 0,
  fixed = false,
}: {
  value: any;
  set: Change;
  title?: string;
  depth?: number;
  fixed?: boolean;
}) {
  const kind =
    value == null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const [expanded, toggle] = useState(depth === 0);
  const nested = kind === "array" || kind === "object";
  return (
    <div className="vf-value">
      <div className="vf-line">
        {!fixed && (
          <Field
            title={title + "类型"}
            value={kind}
            choices={types}
            change={(t) => set(seed[t])}
          />
        )}
        {!nested && kind !== "null" && (
          <Field
            title={title}
            value={value}
            kind={
              kind === "boolean"
                ? "check"
                : kind === "number"
                  ? "number"
                  : String(value).includes("\n")
                    ? "memo"
                    : "text"
            }
            change={set}
          />
        )}
      </div>
      {nested && (
        <details open={expanded} onToggle={(e) => toggle(e.currentTarget.open)}>
          <summary>
            {title} · {Object.keys(value).length}
          </summary>
          {!expanded ? null : kind === "array" ? (
            <List title="条目" items={value} set={set} make={() => ""}>
              {(item, edit) => (
                <ValueEditor depth={depth + 1} value={item} set={edit} />
              )}
            </List>
          ) : (
            <Dictionary title="字段" value={value} set={set} make={() => ""}>
              {(item, edit, k) => (
                <ValueEditor
                  title={k}
                  depth={depth + 1}
                  value={item}
                  set={edit}
                />
              )}
            </Dictionary>
          )}
        </details>
      )}
    </div>
  );
}
export function Buffered({
  value,
  save,
  children,
}: {
  value: any;
  save: Change;
  children?: (v: any, set: Change) => ReactNode;
}) {
  const [draft, edit] = useState<{ base: any; next: any }>();
  const stale = draft && JSON.stringify(value) !== JSON.stringify(draft.base);
  const v = draft ? draft.next : value;
  const set = (next: any) => edit({ base: draft ? draft.base : value, next });
  return (
    <div className="vf" data-vf-pending={!!draft}>
      {children ? (
        children(v, set)
      ) : (
        <ValueEditor
          value={v}
          set={set}
          fixed={value != null && typeof value === "object"}
        />
      )}
      {draft && (
        <div className="vf-line">
          {stale && <span role="alert">原值已更新，请重新编辑</span>}
          <button type="button" onClick={() => edit(undefined)}>
            取消
          </button>
          <button
            type="button"
            disabled={!!stale}
            onClick={() => {
              save(v);
              edit(undefined);
            }}
          >
            应用修改
          </button>
        </div>
      )}
    </div>
  );
}
export function Tags({
  value,
  set,
  title,
  options,
}: {
  value?: string[];
  set: Change;
  title: string;
  options?: string[];
}) {
  return (
    <List title={title} items={value || []} set={set} make={() => ""}>
      {(v, change) => (
        <Field title={title} value={v} hints={options} change={change} />
      )}
    </List>
  );
}
const periods = {
  "": "不筛选",
  today: "当日",
  last_7d: "最近 7 天",
  last_30d: "最近 30 天",
  mtd: "本月",
  qtd: "本季",
  ytd: "今年",
  all: "全部日期",
  fixed: "指定起止日期",
};
export function DateRange({ value, set }: { value: any; set: Change }) {
  const mode =
    typeof value === "string" ? value : value?.preset || (value ? "fixed" : "");
  return (
    <>
      <Field
        title="日期范围"
        value={mode}
        choices={periods}
        change={(v) => set(v === "fixed" ? { start: "", end: "" } : v || null)}
      />
      {mode === "fixed" && (
        <Fields
          obj={value}
          set={set}
          defs={{ start: ["开始日期", "date"], end: ["结束日期", "date"] }}
        />
      )}
    </>
  );
}
export function Controls({
  items,
  set,
  fields = [],
  globals = [],
  anchors = [],
  used = [],
}: {
  items: any[];
  set: Change;
  fields?: string[];
  globals?: string[];
  anchors?: string[];
  used?: string[];
}) {
  return (
    <List
      title="筛选"
      items={items}
      set={set}
      make={() => ({
        label: "新筛选",
        type: "select",
        id: unique("filter_", [...used, ...items.map((c) => c.id)]),
        options: [],
      })}
    >
      {(c, edit) => {
        const change = (key: string) => (v: any) => edit({ ...c, [key]: v });
        const selected: any[] = Array.isArray(c.default) ? c.default : [];
        return (
          <>
            <Fields
              obj={c}
              set={edit}
              defs={{
                label: "显示名称",
                id: "筛选 ID",
                column: ["数据列", "text", fields],
                display: [
                  "显示方式",
                  { auto: "自动", pills: "按钮", dropdown: "下拉框" },
                ],
              }}
            />
            <Field
              title="控件类型"
              value={c.type}
              choices={{
                select: "单选",
                multi_select: "多选",
                date_range: "日期区间",
                toggle: "切换",
              }}
              change={(type) => edit({ ...c, type, default: null })}
            />
            {c.type === "date_range" ? (
              <>
                <DateRange value={c.default} set={change("default")} />
                <List
                  title="日期预设"
                  items={c.presets || []}
                  make={() => ({ label: "最近 7 天", value: "last_7d" })}
                  set={change("presets")}
                >
                  {(p, update) => (
                    <>
                      <Fields
                        obj={p}
                        set={update}
                        defs={{ label: "预设名称" }}
                      />
                      <DateRange
                        value={p.value}
                        set={(value) => update({ ...p, value })}
                      />
                    </>
                  )}
                </List>
              </>
            ) : (
              <>
                <List
                  title="选项"
                  items={c.options || []}
                  make={() => ({
                    label: "新选项",
                    value: unique(
                      "value_",
                      (c.options || []).map((o: Obj) => o.value),
                    ),
                  })}
                  set={(options) => {
                    const valid = (v: any) =>
                      options.some((o: Obj) => Object.is(o.value, v));
                    edit({
                      ...c,
                      options,
                      default:
                        c.type === "multi_select"
                          ? selected.filter(valid)
                          : valid(c.default)
                            ? c.default
                            : null,
                    });
                  }}
                >
                  {(o, update) => (
                    <>
                      <Fields
                        obj={o}
                        set={update}
                        defs={{ label: "选项名称" }}
                      />
                      <ValueEditor
                        title="选项值"
                        value={o.value}
                        set={(value) => update({ ...o, value })}
                      />
                    </>
                  )}
                </List>
                <div className="vf-line">
                  <span>默认值</span>
                  <button type="button" onClick={() => change("default")(null)}>
                    清空
                  </button>
                </div>
                {(c.options || []).map((o: Obj, i: number) => (
                  <label key={i} className="vf-check">
                    <input
                      type={c.type === "multi_select" ? "checkbox" : "radio"}
                      checked={
                        c.type === "multi_select"
                          ? selected.includes(o.value)
                          : c.default === o.value
                      }
                      onChange={(e) =>
                        change("default")(
                          c.type === "multi_select"
                            ? e.target.checked
                              ? [...selected, o.value]
                              : selected.filter((v) => v !== o.value)
                            : o.value,
                        )
                      }
                    />
                    {o.label}
                  </label>
                ))}
                {!c.options?.length && (
                  <ValueEditor
                    value={c.default}
                    set={change("default")}
                    title="默认值"
                  />
                )}
              </>
            )}
            <details>
              <summary>联动与位置</summary>
              <Fields
                obj={c}
                set={edit}
                defs={{
                  sync_from: [
                    "跟随筛选",
                    "text",
                    globals.filter((k) => k !== c.id),
                  ],
                  anchor_before_widget_id: ["插入到卡片前", "text", anchors],
                }}
              />
            </details>
          </>
        );
      }}
    </List>
  );
}

export function ChartOptions({ value, set }: { value: Obj; set: Change }) {
  const obj = value || {};
  const plain = (o: any) => !o || (typeof o === "object" && !Array.isArray(o));
  const simple =
    plain(obj.xAxis) &&
    plain(obj.yAxis) &&
    (!obj.series ||
      (Array.isArray(obj.series) &&
        obj.series.every(
          (s: any) =>
            s &&
            ["bar", "line"].includes(s.type) &&
            (!s.data ||
              (Array.isArray(s.data) &&
                s.data.every((n: any) => typeof n === "number"))),
        ))) &&
    (!obj.xAxis?.data ||
      (Array.isArray(obj.xAxis.data) &&
        obj.xAxis.data.every((v: any) => typeof v === "string")));
  return (
    <>
      {simple && (
        <>
          <Tags
            title="横轴分类"
            value={obj.xAxis?.data}
            set={(data) =>
              set({
                ...obj,
                xAxis: { type: "category", ...obj.xAxis, data },
                yAxis: obj.yAxis || { type: "value" },
              })
            }
          />
          <List
            title="图表系列"
            items={obj.series}
            set={(series) =>
              set({
                ...obj,
                xAxis: obj.xAxis || { type: "category" },
                yAxis: obj.yAxis || { type: "value" },
                series,
              })
            }
            make={() => ({ name: "新系列", type: "bar", data: [] })}
          >
            {(item, update) => (
              <>
                <Fields
                  obj={item}
                  set={update}
                  defs={{
                    name: "系列名",
                    type: ["图形", { bar: "柱状", line: "折线" }],
                    smooth: ["平滑", "check"],
                  }}
                />
                <List
                  title="数据点"
                  items={item.data}
                  make={() => 0}
                  set={(data) => update({ ...item, data })}
                >
                  {(n, change) => (
                    <Field
                      title="数值"
                      value={n}
                      kind="number"
                      change={change}
                    />
                  )}
                </List>
              </>
            )}
          </List>
        </>
      )}
      <details>
        <summary>更多图表属性</summary>
        <ValueEditor fixed value={obj} title="图表" set={set} />
      </details>
    </>
  );
}
