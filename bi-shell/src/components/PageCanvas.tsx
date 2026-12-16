import { Select, DatePicker } from "./ui";
import { type ReactNode, Fragment, useEffect, useMemo, useState } from "react";
import { buildScopedThemeStyle, getThemePalette } from "../themes/tokens";
import type {
  CustomComponentSpec,
  GlobalFilterSpec,
  MetricTreeData,
  PageSpec,
  WidgetQueryResult,
  WidgetSpec,
} from "../types";
import { CardNode, cardIndex, rawFrame } from "./CardNodes";
import { BlockRenderer } from "../blocks/BlockRenderer";
import { downloadRowsAsCsv } from "../runtime/format";
import { resolveDynamicDatePreset } from "../runtime/queryCompiler";
import { safeHref } from "../runtime/sanitize";
import { isTauriRuntime, openExternalUrl } from "../platform/bridge";
import {
  HeroFilterBar,
  shouldRenderAsDropdown,
  MultiFilter,
} from "./HeroFilterBar";
import { MetricTreeModal } from "./MetricTreeModal";

interface PageCanvasProps {
  page: PageSpec;
  widgetData: Record<string, WidgetQueryResult>;
  activeFilters: Record<string, unknown>;
  onApplyFilters: (next: Record<string, unknown>) => void;
  studioMode?: boolean;
  lockedWidgetId?: string | null;
  onRequestPatch?: (widget: WidgetSpec) => void;
  exportBanner?: string | null;
  filtersDisabled?: boolean;
  filtersDisabledReason?: string;
  metricTree?: MetricTreeData | null;
  customComponents?: Record<string, CustomComponentSpec>;
  loadingWidgetIds?: Set<string>;
  selectionPath?: string[];
  frame?: (w: WidgetSpec, child: ReactNode) => ReactNode;
}

export function PageCanvas({
  page,
  widgetData,
  activeFilters,
  onApplyFilters,
  studioMode = false,
  lockedWidgetId = null,
  onRequestPatch,
  exportBanner = null,
  filtersDisabled = false,
  filtersDisabledReason,
  metricTree = null,
  customComponents,
  loadingWidgetIds,
  selectionPath = [],
  frame = rawFrame,
}: PageCanvasProps) {
  const theme = getThemePalette(page.theme);
  const scopedThemeStyle = buildScopedThemeStyle(theme);
  const [treeOpen, setTreeOpen] = useState(false);
  const [localDraft, setLocalDraft] =
    useState<Record<string, unknown>>(activeFilters);
  const [selectedPresets, setSelectedPresets] = useState<
    Record<string, string>
  >({});

  useEffect(() => {
    setLocalDraft(activeFilters);
  }, [activeFilters]);

  const children = useMemo(() => cardIndex(page.widgets || []), [page.widgets]);
  // The fixed page header has a stable widget ID, but no grid slot or section.
  const hero = children.get("")?.find((w) => w.hero_card);
  const groupedSections = useMemo(
    () =>
      (children.get("") || [])
        .filter((w) => w.section_card && !w.hero_card)
        .map((card) => ({
          card,
          code: String(card.section || "00"),
          title: card.title,
          caliber: card.caliber_badge || undefined,
          widgets: children.get(card.id) || [],
        })),
    [children],
  );
  const unsectionedRoots = useMemo(
    () => (children.get("") || []).filter((w) => !w.section_card && !w.hero_card),
    [children],
  );
  const emptyBody = !groupedSections.length && !unsectionedRoots.length;

  // Hand-authored pages passed directly to the canvas can still be rendered
  // before they have been loaded through PageManager's section-card adapter.
  const renderUnsectioned = (widget: WidgetSpec): ReactNode => {
    const fallback = (
      <BlockRenderer
        widget={widget}
        data={widgetData[widget.id]}
        insights={page.insights || {}}
        theme={theme}
        customComponents={customComponents}
        studioMode={studioMode}
        isLockedTarget={lockedWidgetId === widget.id}
        isLoading={Boolean(loadingWidgetIds?.has(widget.id))}
        onRequestPatch={onRequestPatch}
      />
    );
    return frame(
      widget,
      <CardNode
        widget={widget}
        items={children.get(widget.id) || []}
        filters={activeFilters}
        apply={onApplyFilters}
        disabled={filtersDisabled}
        results={widgetData}
        selected={
          selectionPath.includes(widget.id)
            ? selectionPath[selectionPath.indexOf(widget.id) + 1]
            : undefined
        }
        render={renderUnsectioned}
        fallback={fallback}
      />,
    );
  };

  const renderControlBarItems = (
    ctls: GlobalFilterSpec[],
    opts?: {
      downloadWidgetId?: string | null;
      downloadFilename?: string | null;
      fallbackFilePrefix?: string;
      inline?: boolean;
      barTitle?: string | null;
      widgetForPatch?: WidgetSpec;
    },
  ) => {
    const dlWidget = opts?.downloadWidgetId
      ? widgetData[opts.downloadWidgetId]
      : undefined;
    if (ctls.length === 0 && !dlWidget?.rows) return null;

    return (
      <div
        className={`bih-sec-ctl ${opts?.inline ? "bih-inline-ctl" : ""}`}
        style={
          opts?.inline ? { gridColumn: "span 12", marginBottom: 0 } : undefined
        }
      >
        {opts?.barTitle && (
          <span className="bih-ctl-bar-title">{opts.barTitle}</span>
        )}
        {ctls.map((ctl) => {
          if (ctl.type === "multi_select") {
            return (
              <MultiFilter
                key={ctl.id}
                spec={ctl}
                value={localDraft[ctl.id]}
                disabled={filtersDisabled}
                update={(value) => {
                  const next = { ...localDraft, [ctl.id]: value };
                  setLocalDraft(next);
                  onApplyFilters(next);
                }}
              />
            );
          }
          if (shouldRenderAsDropdown(ctl)) {
            const cur = String(localDraft[ctl.id] ?? ctl.default ?? "ALL");
            return (
              <label key={ctl.id} className="bih-sec-ctl-grp bih-sec-ctl-dd">
                <span>{ctl.label}</span>
                <Select
                  className="bih-filter-select bih-sec-select"
                  aria-label={ctl.label}
                  disabled={filtersDisabled}
                  value={cur}
                  onChange={(e) => {
                    const match = ctl.options?.find(
                      (opt) => String(opt.value) === e.target.value,
                    );
                    const next = {
                      ...localDraft,
                      [ctl.id]: match ? match.value : e.target.value,
                    };
                    setLocalDraft(next);
                    onApplyFilters(next);
                  }}
                >
                  {(ctl.options || []).map((opt) => (
                    <option key={String(opt.value)} value={String(opt.value)}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              </label>
            );
          }
          if (ctl.type === "toggle" || ctl.type === "select") {
            const cur = String(localDraft[ctl.id] ?? ctl.default ?? "ALL");
            return (
              <div key={ctl.id} className="bih-sec-ctl-grp">
                <span>{ctl.label}</span>
                <span className="bih-seg">
                  {(ctl.options || []).map((opt) => {
                    const on = cur === String(opt.value);
                    return (
                      <button
                        key={String(opt.value)}
                        type="button"
                        disabled={filtersDisabled}
                        className={on ? "on" : ""}
                        onClick={() => {
                          const next = { ...localDraft, [ctl.id]: opt.value };
                          setLocalDraft(next);
                          onApplyFilters(next);
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </span>
              </div>
            );
          }
          if (ctl.type === "date_range") {
            const cur = (resolveDynamicDatePreset(
              localDraft[ctl.id],
              page.data_date,
            ) ||
              (localDraft[ctl.id] as { start?: string; end?: string }) ||
              {}) as { start?: string; end?: string };
            const resolvedPresets = (ctl.presets || []).map((preset) => ({
              preset,
              pv:
                resolveDynamicDatePreset(preset.value, page.data_date) ||
                (preset.value as { start?: string; end?: string }),
            }));
            const preferred = selectedPresets[ctl.id];
            const preferredMatch = preferred
              ? resolvedPresets.find(
                  (x) =>
                    x.preset.label === preferred &&
                    x.pv?.start === cur.start &&
                    x.pv?.end === cur.end,
                )
              : undefined;
            const activePresetLabel =
              preferredMatch?.preset.label ??
              resolvedPresets.find(
                (x) => x.pv?.start === cur.start && x.pv?.end === cur.end,
              )?.preset.label;
            return (
              <div key={ctl.id} className="bih-sec-ctl-grp">
                <span>{ctl.label}</span>
                {resolvedPresets.length > 0 && (
                  <span className="bih-seg">
                    {resolvedPresets.map(({ preset, pv }) => {
                      const on = preset.label === activePresetLabel;
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          disabled={filtersDisabled}
                          className={on ? "on" : ""}
                          onClick={() => {
                            setSelectedPresets((prev) => ({
                              ...prev,
                              [ctl.id]: preset.label,
                            }));
                            const next = { ...localDraft, [ctl.id]: pv };
                            setLocalDraft(next);
                            onApplyFilters(next);
                          }}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </span>
                )}
                <DatePicker
                  aria-label={`${ctl.label} 开始日期`}
                  className="bih-filter-date tabular"
                  disabled={filtersDisabled}
                  value={cur.start || ""}
                  onChange={(e) => {
                    setSelectedPresets((prev) => ({ ...prev, [ctl.id]: "" }));
                    setLocalDraft((prev) => ({
                      ...prev,
                      [ctl.id]: { ...cur, start: e.target.value },
                    }));
                  }}
                />
                <span>至</span>
                <DatePicker
                  aria-label={`${ctl.label} 结束日期`}
                  className="bih-filter-date tabular"
                  disabled={filtersDisabled}
                  value={cur.end || ""}
                  onChange={(e) => {
                    setSelectedPresets((prev) => ({ ...prev, [ctl.id]: "" }));
                    setLocalDraft((prev) => ({
                      ...prev,
                      [ctl.id]: { ...cur, end: e.target.value },
                    }));
                  }}
                />
                <button
                  type="button"
                  className="bih-dlb"
                  disabled={filtersDisabled}
                  onClick={() => onApplyFilters({ ...localDraft })}
                >
                  应用
                </button>
              </div>
            );
          }
          return null;
        })}
        {opts?.downloadWidgetId && dlWidget?.rows && (
          <button
            type="button"
            className="bih-dlb"
            onClick={() =>
              downloadRowsAsCsv(
                opts.downloadFilename ||
                  `${opts.fallbackFilePrefix || page.project_id}.csv`,
                dlWidget.columns || [],
                dlWidget.rows || [],
              )
            }
          >
            下载明细
          </button>
        )}
        {studioMode && opts?.widgetForPatch && onRequestPatch && (
          <button
            type="button"
            className="bih-patch-btn"
            style={{ marginLeft: "auto" }}
            onClick={() => onRequestPatch(opts.widgetForPatch!)}
          >
            {lockedWidgetId === opts.widgetForPatch.id
              ? "● 定点锁定中"
              : "定点修改"}
          </button>
        )}
      </div>
    );
  };

  const renderSectionControlBar = (secCode: string) => {
    const allCtls: GlobalFilterSpec[] = page.section_controls?.[secCode] || [];
    const topCtls = allCtls.filter((c) => !c.anchor_before_widget_id);
    const meta = page.section_meta?.[secCode];
    return renderControlBarItems(topCtls, {
      downloadWidgetId: meta?.download_widget_id,
      downloadFilename: meta?.download_filename,
      fallbackFilePrefix: `${page.project_id}_${secCode}`,
    });
  };

  return (
    <div
      className="bih-page-container"
      data-theme={
        theme.isCustom
          ? theme.colorScheme === "dark"
            ? "dark_cockpit"
            : "exec_brief"
          : theme.id
      }
      style={scopedThemeStyle}
    >
      <HeroFilterBar
        page={page}
        hero={hero}
        frame={frame}
        activeFilters={activeFilters}
        onApplyFilters={onApplyFilters}
        sections={groupedSections.map((s) => ({
          code: s.code,
          title: s.title,
        }))}
        exportBanner={exportBanner}
        filtersDisabled={filtersDisabled}
        filtersDisabledReason={filtersDisabledReason}
        hasMetricTree={Boolean(metricTree)}
        onOpenMetricTree={() => setTreeOpen(true)}
      />

      {emptyBody ? (
        (!hero || studioMode) && (
          <div
            className="bih-section-card"
            style={{
              textAlign: "center",
              padding: "40px 24px",
              color: "var(--bih-text-muted)",
            }}
          >
            {studioMode
              ? "选择「＋ 组件」添加图表，或在聊天中描述你想分析的问题。"
              : "暂无组件。"}
          </div>
        )
      ) : groupedSections.length === 0 ? (
        <div className="bih-grid">
          {unsectionedRoots.map((widget) => (
            <Fragment key={widget.id}>{renderUnsectioned(widget)}</Fragment>
          ))}
        </div>
      ) : (
        <>
          {groupedSections.map((sec) => {
            const meta = page.section_meta?.[sec.code];
            const banners = sec.widgets.filter(
              (w) => w.type === "insight_markdown" && w.variant === "banner",
            );
            const rest = sec.widgets.filter(
              (w) => !(w.type === "insight_markdown" && w.variant === "banner"),
            );
            const anchoredControlsMap = new Map<string, GlobalFilterSpec[]>();
            for (const ctl of page.section_controls?.[sec.code] || []) {
              if (ctl.anchor_before_widget_id) {
                const list =
                  anchoredControlsMap.get(ctl.anchor_before_widget_id) || [];
                list.push(ctl);
                anchoredControlsMap.set(ctl.anchor_before_widget_id, list);
              }
            }
            const autoHideDefaultHtmlHeader =
              groupedSections.length === 1 &&
              sec.code === "00" &&
              sec.title === "核心概览" &&
              !meta?.subtitle &&
              !(meta?.chips && meta.chips.length > 0) &&
              !sec.caliber &&
              sec.widgets.length === 1 &&
              sec.widgets[0].type === "html" &&
              (sec.widgets[0].span ?? 12) >= 12 &&
              !sec.widgets[0].section_title;
            const hideHeader =
              sec.card.hide_header === true ||
              (sec.card.hide_header !== false && autoHideDefaultHtmlHeader);
            return (
              <Fragment key={sec.card.id}>
                {frame(
                  sec.card,
                  <section>
                    {!hideHeader && (
                      <div className="bih-section-header">
                        <div className="bih-section-title-group">
                          <span className="bih-section-num tabular">
                            {sec.code}
                          </span>
                          <h2 className="bih-section-heading">{sec.title}</h2>
                          {meta?.chips && meta.chips.length > 0 ? (
                            meta.chips.map((c, idx) => (
                              <span
                                key={idx}
                                className={`bih-pill ${c.warn ? "bih-pill-caliber" : "bih-pill-neutral"} tabular`}
                              >
                                {c.text}
                              </span>
                            ))
                          ) : (
                            <>
                              {page.data_date && (
                                <span className="bih-pill bih-pill-neutral tabular">
                                  数据日 {page.data_date}
                                </span>
                              )}
                              {sec.caliber && (
                                <span className="bih-pill bih-pill-caliber">
                                  {sec.caliber}
                                </span>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )}

                    {meta?.subtitle && (
                      <p className="bih-sec-sub">{meta.subtitle}</p>
                    )}

                    {banners.map((w) => (
                      <div key={w.id} style={{ marginBottom: "12px" }}>
                        {frame(
                          w,
                          <BlockRenderer
                            widget={w}
                            data={widgetData[w.id]}
                            insights={page.insights || {}}
                            theme={theme}
                            customComponents={customComponents}
                            studioMode={studioMode}
                            isLockedTarget={lockedWidgetId === w.id}
                            isLoading={Boolean(loadingWidgetIds?.has(w.id))}
                            onRequestPatch={onRequestPatch}
                          />,
                        )}
                      </div>
                    ))}

                    {renderSectionControlBar(sec.code)}

                    <div className="bih-grid">
                      {(() => {
                        const nodes: Array<
                          | { kind: "single"; w: WidgetSpec }
                          | {
                              kind: "fold";
                              fg: NonNullable<WidgetSpec["fold_group"]>;
                              widgets: WidgetSpec[];
                            }
                        > = [];
                        for (const w of rest) {
                          if (w.fold_group?.id) {
                            const prev = nodes[nodes.length - 1];
                            if (
                              prev &&
                              prev.kind === "fold" &&
                              prev.fg.id === w.fold_group.id
                            ) {
                              prev.widgets.push(w);
                            } else {
                              nodes.push({
                                kind: "fold",
                                fg: w.fold_group,
                                widgets: [w],
                              });
                            }
                          } else {
                            nodes.push({ kind: "single", w });
                          }
                        }
                        const renderSingle = (
                          w: WidgetSpec,
                          skipSubhead = false,
                        ): ReactNode => {
                          const anchoredCtls = anchoredControlsMap.get(w.id);
                          const subEl =
                            !skipSubhead && w.subhead ? (
                              <div
                                className="bih-grp9"
                                style={{ gridColumn: "span 12" }}
                              >
                                <b>{w.subhead.no}</b>
                                <span>{w.subhead.title}</span>
                                {w.subhead.note && (
                                  <small>{w.subhead.note}</small>
                                )}
                              </div>
                            ) : null;
                          if (w.type === "control_bar") {
                            const barCtls =
                              (w.controls as GlobalFilterSpec[] | undefined) ||
                              [];
                            return (
                              <Fragment key={w.id}>
                                {subEl}
                                {anchoredCtls &&
                                  renderControlBarItems(anchoredCtls, {
                                    inline: true,
                                  })}
                                {frame(
                                  w,
                                  renderControlBarItems(barCtls, {
                                    inline: true,
                                    barTitle: w.title || null,
                                    downloadWidgetId: w.download_widget_id as
                                      | string
                                      | undefined,
                                    downloadFilename: w.download_filename as
                                      | string
                                      | undefined,
                                    fallbackFilePrefix: `${page.project_id}_${w.id}`,
                                    widgetForPatch: w,
                                  }),
                                )}
                              </Fragment>
                            );
                          }
                          return (
                            <Fragment key={w.id}>
                              {subEl}
                              {anchoredCtls &&
                                renderControlBarItems(anchoredCtls, {
                                  inline: true,
                                })}
                              {frame(
                                w,
                                <CardNode
                                  widget={w}
                                  items={children.get(w.id) || []}
                                  filters={activeFilters}
                                  apply={onApplyFilters}
                                  disabled={filtersDisabled}
                                  results={widgetData}
                                  selected={
                                    selectionPath.includes(w.id)
                                      ? selectionPath[
                                          selectionPath.indexOf(w.id) + 1
                                        ]
                                      : undefined
                                  }
                                  render={(child) => renderSingle(child, true)}
                                  fallback={
                                    <BlockRenderer
                                      widget={w}
                                      data={widgetData[w.id]}
                                      insights={page.insights || {}}
                                      theme={theme}
                                      customComponents={customComponents}
                                      studioMode={studioMode}
                                      isLockedTarget={lockedWidgetId === w.id}
                                      isLoading={Boolean(
                                        loadingWidgetIds?.has(w.id),
                                      )}
                                      onRequestPatch={onRequestPatch}
                                    />
                                  }
                                />,
                              )}
                            </Fragment>
                          );
                        };
                        return nodes.map((node) => {
                          if (node.kind === "single")
                            return renderSingle(node.w);
                          const firstSub = node.widgets[0]?.subhead;
                          return (
                            <Fragment key={`fg-${node.fg.id}`}>
                              {firstSub && (
                                <div
                                  className="bih-grp9"
                                  style={{ gridColumn: "span 12" }}
                                >
                                  <b>{firstSub.no}</b>
                                  <span>{firstSub.title}</span>
                                  {firstSub.note && (
                                    <small>{firstSub.note}</small>
                                  )}
                                </div>
                              )}
                              <details
                                className="bih-cfold"
                                open={node.fg.default_open !== false}
                                style={{ gridColumn: "span 12" }}
                                onToggle={(e) => {
                                  if (
                                    (e.currentTarget as HTMLDetailsElement).open
                                  ) {
                                    requestAnimationFrame(() =>
                                      window.dispatchEvent(new Event("resize")),
                                    );
                                  }
                                }}
                              >
                                <summary>{node.fg.summary}</summary>
                                <div className="bih-cfold-body">
                                  <div className="bih-grid">
                                    {node.widgets.map((w, idx) =>
                                      renderSingle(w, idx === 0),
                                    )}
                                  </div>
                                </div>
                              </details>
                            </Fragment>
                          );
                        });
                      })()}
                    </div>

                    {meta?.jump_cards && meta.jump_cards.length > 0 && (
                      <div className="bih-jump-grid">
                        {meta.jump_cards.map((jc, jIdx) => {
                          const href = safeHref(jc.url);
                          const isAnchor = Boolean(href && href.startsWith("#"));
                          return (
                            <div key={jIdx} className="bih-jump-card">
                              <div className="bih-jump-head">
                                <b>{jc.title}</b>
                                {href ? (
                                  <a
                                    className="bih-jump-link"
                                    href={href}
                                    target={jc.target || (isAnchor ? "_self" : "_blank")}
                                    rel={isAnchor ? undefined : "noopener noreferrer"}
                                    onClick={(e) => {
                                      if (!isAnchor && isTauriRuntime()) {
                                        e.preventDefault();
                                        void openExternalUrl(href);
                                      }
                                    }}
                                  >
                                    {jc.link_label}
                                  </a>
                                ) : (
                                  <span className="bih-jump-link" aria-disabled="true">
                                    {jc.link_label}
                                  </span>
                                )}
                              </div>
                              <p className="bih-jump-desc">{jc.desc}</p>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>,
                )}
              </Fragment>
            );
          })}
          {unsectionedRoots.length > 0 && (
            <div className="bih-grid">
              {unsectionedRoots.map((widget) => (
                <Fragment key={widget.id}>{renderUnsectioned(widget)}</Fragment>
              ))}
            </div>
          )}
        </>
      )}

      {metricTree && (
        <MetricTreeModal
          open={treeOpen}
          data={metricTree}
          onClose={() => setTreeOpen(false)}
        />
      )}
    </div>
  );
}
