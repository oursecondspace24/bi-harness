import {
  useEffect,
  useRef,
  useState,
  Fragment,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { WidgetQueryResult, WidgetSpec } from "../types";
import { DatePicker, Select, Switch } from "./ui";
import { downloadRowsAsCsv } from "../runtime/format";
import { HtmlCard } from "../blocks/HtmlCard";
import "./cardNodes.css";

export const isContainer = (w?: WidgetSpec) =>
  w?.type === "card" || w?.type === "layout";

export function cardIndex(widgets: WidgetSpec[]) {
  const children = new Map<string, WidgetSpec[]>();
  for (const w of widgets) {
    const key = w.parent_id || "";
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(w);
  }
  return children;
}

export function cardPath(
  w: WidgetSpec | undefined,
  byId: Record<string, WidgetSpec>,
) {
  const path: WidgetSpec[] = [];
  while (w && !path.includes(w)) {
    path.unshift(w);
    w = w.parent_id ? byId[w.parent_id] : undefined;
  }
  return path;
}

export function cardStyle(w: WidgetSpec, span = w.span || 12): CSSProperties {
  const s = w.style;
  const containerPadding =
    isContainer(w) && s?.padding != null ? Math.max(8, s.padding) : s?.padding;
  return {
    gridColumn: `span ${w.type === "control_bar" || w.variant === "banner" ? 12 : span}`,
    "--bih-mobile-span": s?.mobile_span || 12,
    padding: containerPadding,
    margin: s?.margin,
    backgroundColor: s?.background,
    border: s?.border ? `1px solid ${s.border}` : undefined,
    borderRadius: s?.radius,
    boxShadow:
      s?.shadow === "soft"
        ? "0 2px 10px #1d31451a"
        : s?.shadow === "raised"
          ? "0 6px 24px #1d31452b"
          : s?.shadow,
    textAlign: s?.align === "stretch" ? undefined : s?.align,
    minHeight: s?.min_height,
    maxWidth: s?.max_width,
  } as CSSProperties;
}

export function rawFrame(w: WidgetSpec, child: ReactNode) {
  return (
    <div
      className={`bih-card-frame bih-node-${w.type} ${w.section_card ? "bih-section-card" : ""}`}
      style={cardStyle(w)}
      id={w.section_card ? `section-${w.section}` : undefined}
      data-widget-id={w.id}
      data-section-card={w.section_card ? "" : undefined}
    >
      {child}
    </div>
  );
}

function CardContainer({
  widget: w,
  items,
  render,
  selected,
}: {
  widget: WidgetSpec;
  items: WidgetSpec[];
  render: (child: WidgetSpec) => ReactNode;
  selected?: string;
}) {
  const [tab, choose] = useState("");
  const fold = useRef<HTMLDetailsElement>(null);
  const active = items.find((c) => c.id === tab) || items[0];
  useEffect(() => {
    if (selected) {
      choose(selected);
      if (fold.current) fold.current.open = true;
    }
  }, [selected]);
  const style = { gap: w.style?.gap, alignItems: w.style?.align };
  const content = (
    <div
      className={`bih-card-children bih-card-${w.layout || "grid"}`}
      style={style}
    >
      {w.layout === "tabs" ? (
        <>
          <div className="bih-card-tabs" role="tablist" aria-label={w.title}>
            {items.map((c) => (
              <button
                role="tab"
                aria-selected={c.id === active?.id}
                key={c.id}
                type="button"
                onClick={() => choose(c.id)}
              >
                {c.title}
              </button>
            ))}
          </div>
          {active && render(active)}
        </>
      ) : (
        items.map((child) => <Fragment key={child.id}>{render(child)}</Fragment>)
      )}
    </div>
  );
  if (w.layout === "fold")
    return (
      <details ref={fold} open={w.default_open !== false}>
        <summary>{w.title}</summary>
        {content}
      </details>
    );
  return (
    <>
      {w.show_title !== false && (
        <h3 className="bih-widget-title">{w.title}</h3>
      )}
      {w.subtitle && <div className="bih-widget-sub">{w.subtitle}</div>}
      {content}
    </>
  );
}

type Filters = Record<string, unknown>;
export function CardNode({
  widget: w,
  items,
  render,
  filters,
  apply,
  disabled,
  results,
  selected,
  fallback,
}: {
  widget: WidgetSpec;
  items: WidgetSpec[];
  render: (child: WidgetSpec) => ReactNode;
  filters: Filters;
  apply: (next: Filters) => void;
  disabled: boolean;
  results: Record<string, WidgetQueryResult>;
  selected?: string;
  fallback: ReactNode;
}) {
  if (isContainer(w))
    return (
      <CardContainer
        widget={w}
        items={items}
        render={render}
        selected={selected}
      />
    );
  if (results[w.id]?.error)
    return (
      <div role="alert" className="bih-card-error">
        {results[w.id].error}
      </div>
    );
  switch (w.type) {
    case "text":
      return <div className="bih-card-text">{String(w.text || w.title)}</div>;
    case "badge":
      return (
        <span className="bih-pill bih-pill-neutral">
          {String(w.text || w.title)}
        </span>
      );
    case "divider":
      return <hr />;
    case "html":
      return <HtmlCard widget={w} data={results[w.id]} />;
    case "image":
      return typeof w.src === "string" && w.src ? (
        <img
          src={w.src}
          alt={String(w.alt || w.title)}
          style={{ objectFit: w.fit || "contain", height: w.height || "auto" }}
        />
      ) : null;
    case "button": {
      const target = String(w.target_widget_id || "");
      const data = results[target];
      return (
        <button
          className="bih-dlb"
          type="button"
          disabled={
            w.action === "reset"
              ? disabled
              : w.action === "download"
                ? !data?.rows
                : !target
          }
          data-preview-action={w.action === "download" ? undefined : "click"}
          onClick={() => {
            if (w.action === "reset") apply({});
            else if (w.action === "download")
              downloadRowsAsCsv(
                `${w.title}.csv`,
                data.columns || [],
                data.rows || [],
              );
            else
              document
                .querySelector(`[data-widget-id="${CSS.escape(target)}"]`)
                ?.scrollIntoView({ block: "center" });
          }}
        >
          {w.title}
        </button>
      );
    }
    case "input": {
      const key = String(w.filter_id || w.id);
      const value = String(filters[key] ?? "");
      const change = (next: unknown) => {
        const updated = { ...filters, [key]: next };
        if (next === "") delete updated[key];
        apply(updated);
      };
      return (
        <label className="bih-card-input">
          <span>{w.title}</span>
          {w.input_type === "switch" ? (
            <Switch
              data-preview-action="click"
              checked={Boolean(filters[key])}
              disabled={disabled}
              onChange={(e) => change(e.target.checked)}
            />
          ) : w.input_type === "select" ? (
            <Select
              value={value}
              disabled={disabled}
              onChange={(e) => change(e.target.value)}
            >
              <option value="">{String(w.placeholder || "全部")}</option>
              {((w.options as string[]) || []).map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </Select>
          ) : w.input_type === "date" ? (
            <DatePicker
              value={value}
              disabled={disabled}
              onChange={(e) => change(e.target.value)}
            />
          ) : (
            <input
              data-preview-action="fill"
              type={w.input_type === "number" ? "number" : "text"}
              disabled={disabled}
              placeholder={String(w.placeholder || "")}
              value={value}
              onChange={(e) =>
                change(
                  w.input_type === "number" && e.target.value
                    ? e.target.valueAsNumber
                    : e.target.value,
                )
              }
            />
          )}
        </label>
      );
    }
    default:
      return fallback;
  }
}
