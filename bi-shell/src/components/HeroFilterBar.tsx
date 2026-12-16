import { Select, DatePicker } from './ui';
import { useEffect, useState, type ReactNode } from 'react';
import type { GlobalFilterSpec, PageSpec, WidgetSpec } from '../types';
import { resolveDynamicDatePreset } from '../runtime/queryCompiler';
import { safeHref } from '../runtime/sanitize';
import { isTauriRuntime, openExternalUrl } from '../platform/bridge';

export function shouldRenderAsDropdown(ctl: GlobalFilterSpec): boolean {
  if (ctl.type !== 'select') return false;
  if (ctl.display === 'dropdown') return true;
  if (ctl.display === 'pills') return false;
  return (ctl.options || []).length > 5;
}

export function MultiFilter({
  spec,
  value,
  disabled,
  update,
}: {
  spec: GlobalFilterSpec;
  value: unknown;
  disabled: boolean;
  update: (value: unknown[]) => void;
}) {
  const selected = Array.isArray(value) ? value : [];
  return (
    <div className="bih-filter-group">
      <span className="bih-filter-label">{spec.label}</span>
      {(spec.options || []).map((o) => {
        const all = o.value === 'ALL';
        const active = all ? !selected.length : selected.includes(o.value);
        return (
          <button
            type="button"
            key={String(o.value)}
            aria-pressed={active}
            className={`bih-filter-pill ${active ? 'active' : ''}`}
            disabled={disabled}
            onClick={() =>
              update(
                all
                  ? []
                  : active
                    ? selected.filter((v) => v !== o.value)
                    : [...selected.filter((v) => v !== 'ALL'), o.value],
              )
            }
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

interface HeroFilterBarProps {
  page: PageSpec;
  hero?: WidgetSpec;
  frame?: (widget: WidgetSpec, children: ReactNode) => ReactNode;
  activeFilters: Record<string, unknown>;
  onApplyFilters: (next: Record<string, unknown>) => void;
  sections: Array<{ code: string; title: string }>;
  exportBanner?: string | null;
  filtersDisabled?: boolean;
  filtersDisabledReason?: string;
  hasMetricTree?: boolean;
  onOpenMetricTree?: () => void;
}

// Keep the sticky section navigation outside the header's containing block.
function HeroFrame({
  hero,
  frame,
  children,
}: Pick<HeroFilterBarProps, 'hero' | 'frame'> & { children: ReactNode }) {
  return hero && frame ? frame(hero, children) : <header className="bih-hero-card">{children}</header>;
}

export function HeroFilterBar({
  page,
  hero,
  frame,
  activeFilters,
  onApplyFilters,
  sections,
  exportBanner,
  filtersDisabled = false,
  filtersDisabledReason,
  hasMetricTree = false,
  onOpenMetricTree,
}: HeroFilterBarProps) {
  const [draft, setDraft] = useState<Record<string, unknown>>(activeFilters);
  const [activeSec, setActiveSec] = useState<string>(sections[0]?.code || '00');
  const [selectedPresets, setSelectedPresets] = useState<Record<string, string>>({});

  useEffect(() => {
    setDraft(activeFilters);
  }, [activeFilters]);

  useEffect(() => {
    if (sections.length < 2 || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const code = entry.target.id.replace(/^section-/, '');
            if (code) setActiveSec(code);
          }
        }
      },
      { rootMargin: '-80px 0px -70% 0px', threshold: 0 },
    );
    for (const s of sections) {
      const el = document.getElementById(`section-${s.code}`);
      if (el) io.observe(el);
    }
    return () => io.disconnect();
  }, [sections]);

  const applyWithSync = (baseNext: Record<string, unknown>, changedId?: string, changedVal?: unknown) => {
    const next = { ...baseNext };
    if (changedId) {
      for (const ctls of Object.values(page.section_controls || {})) {
        for (const ctl of ctls || []) {
          if (ctl.sync_from === changedId) {
            next[ctl.id] = changedVal;
          }
        }
      }
      for (const w of page.widgets || []) {
        if (w.type === 'control_bar' && Array.isArray(w.controls)) {
          for (const ctl of w.controls as GlobalFilterSpec[]) {
            if (ctl.sync_from === changedId) {
              next[ctl.id] = changedVal;
            }
          }
        }
      }
    }
    setDraft(next);
    onApplyFilters(next);
  };

  const updateFilter = (id: string, value: unknown, immediate = true) => {
    const next = { ...draft, [id]: value };
    setDraft(next);
    if (immediate) applyWithSync(next, id, value);
  };

  const renderFilterControl = (f: GlobalFilterSpec) => {
    if (f.type === 'date_range') {
      const cur = (resolveDynamicDatePreset(draft[f.id], page.data_date) ||
        (draft[f.id] as { start?: string; end?: string }) ||
        {}) as { start?: string; end?: string };
      const resolvedPresets = (f.presets || []).map((preset) => ({
        preset,
        pv:
          resolveDynamicDatePreset(preset.value, page.data_date) || (preset.value as { start?: string; end?: string }),
      }));
      const preferred = selectedPresets[f.id];
      const preferredMatch = preferred
        ? resolvedPresets.find(
            (x) => x.preset.label === preferred && x.pv?.start === cur.start && x.pv?.end === cur.end,
          )
        : undefined;
      const activePresetLabel =
        preferredMatch?.preset.label ??
        resolvedPresets.find((x) => x.pv?.start === cur.start && x.pv?.end === cur.end)?.preset.label;
      return (
        <div key={f.id} className="bih-filter-group">
          <span className="bih-filter-label">{f.label}</span>
          {resolvedPresets.length > 0 && (
            <span className="bih-seg bih-gseg">
              {resolvedPresets.map(({ preset, pv }) => {
                const isActive = preset.label === activePresetLabel;
                return (
                  <button
                    key={preset.label}
                    type="button"
                    disabled={filtersDisabled}
                    className={isActive ? 'on' : ''}
                    onClick={() => {
                      setSelectedPresets((prev) => ({ ...prev, [f.id]: preset.label }));
                      updateFilter(f.id, pv, true);
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </span>
          )}
          <span className="bih-gdates">
            <DatePicker
              aria-label={`${f.label} 开始日期`}
              disabled={filtersDisabled}
              className="bih-filter-date tabular"
              value={cur.start || ''}
              onChange={(e) => {
                setSelectedPresets((prev) => ({ ...prev, [f.id]: '' }));
                updateFilter(f.id, { ...cur, start: e.target.value }, false);
              }}
            />
            <span style={{ opacity: 0.6 }}>~</span>
            <DatePicker
              aria-label={`${f.label} 结束日期`}
              disabled={filtersDisabled}
              className="bih-filter-date tabular"
              value={cur.end || ''}
              onChange={(e) => {
                setSelectedPresets((prev) => ({ ...prev, [f.id]: '' }));
                updateFilter(f.id, { ...cur, end: e.target.value }, false);
              }}
            />
          </span>
        </div>
      );
    }

    if (f.type === 'multi_select')
      return (
        <MultiFilter
          key={f.id}
          spec={f}
          value={draft[f.id]}
          disabled={filtersDisabled}
          update={(v) => updateFilter(f.id, v)}
        />
      );
    if (shouldRenderAsDropdown(f)) {
      const curVal = String(draft[f.id] ?? f.default ?? 'ALL');
      return (
        <label key={f.id} className="bih-filter-dd">
          <span>{f.label}</span>
          <Select
            className="bih-filter-select"
            aria-label={f.label}
            disabled={filtersDisabled}
            value={curVal}
            onChange={(e) => {
              const match = f.options?.find((opt) => String(opt.value) === e.target.value);
              updateFilter(f.id, match ? match.value : e.target.value, true);
            }}
          >
            {(f.options || []).map((opt) => (
              <option key={String(opt.value)} value={String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </Select>
        </label>
      );
    }

    if (f.type === 'toggle' || f.type === 'select') {
      const curVal = draft[f.id] ?? f.default ?? 'ALL';
      return (
        <div key={f.id} className="bih-filter-group">
          <span className="bih-filter-label">{f.label}</span>
          {(f.options || []).map((opt) => {
            const isActive = String(curVal) === String(opt.value);
            return (
              <button
                key={String(opt.value)}
                type="button"
                disabled={filtersDisabled}
                className={`bih-filter-pill ${isActive ? 'active' : ''}`}
                onClick={() => updateFilter(f.id, opt.value, true)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      );
    }

    return null;
  };

  const hasDateFilter = (page.global_filters || []).some((f) => f.type === 'date_range');
  const secByCode = new Map(sections.map((s) => [s.code, s]));
  const heading = hero ?? page;

  return (
    <>
      <HeroFrame hero={hero} frame={frame}>
        <div className="bih-hero-top" style={{ gap: hero?.style?.gap }}>
          <div>
            {heading.org_badge && <div className="bih-org-badge">{heading.org_badge}</div>}
            <h1 className="bih-hero-title">{heading.title}</h1>
            {((hasMetricTree && onOpenMetricTree) || (page.header_links && page.header_links.length > 0)) && (
              <div style={{ marginTop: '10px', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                {hasMetricTree && (
                  <button
                    type="button"
                    onClick={onOpenMetricTree}
                    className="bih-hero-link"
                    style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}
                  >
                    指标树
                  </button>
                )}
                {(page.header_links || []).map((lnk, idx) => {
                  const href = safeHref(lnk.url);
                  if (!href) return null;
                  const isAnchor = href.startsWith('#');
                  return (
                    <a
                      key={idx}
                      href={href}
                      target={lnk.target || (isAnchor ? '_self' : '_blank')}
                      rel={isAnchor ? undefined : 'noopener noreferrer'}
                      onClick={(e) => {
                        if (!isAnchor && isTauriRuntime()) {
                          e.preventDefault();
                          void openExternalUrl(href);
                        }
                      }}
                      className="bih-hero-link"
                      style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                    >
                      <span>{lnk.label}</span>
                      {lnk.badge && (
                        <span
                          style={{
                            fontSize: '11px',
                            opacity: 0.85,
                            padding: '1px 6px',
                            borderRadius: '999px',
                            background: 'rgba(255,255,255,0.16)',
                          }}
                        >
                          {lnk.badge}
                        </span>
                      )}
                    </a>
                  );
                })}
              </div>
            )}
            {heading.subtitle && <p className="bih-hero-subtitle">{heading.subtitle}</p>}
            {heading.caliber_note && (
              <div style={{ marginTop: '8px', fontSize: '13px', opacity: 0.9 }}>口径：{heading.caliber_note}</div>
            )}
          </div>
          <div className="bih-hero-date-box">
            {page.data_date && <div className="bih-hero-date-pill tabular">数据日：{page.data_date}</div>}
            {heading.data_range && (
              <div style={{ opacity: 0.88 }} className="tabular">
                数据周期：{heading.data_range}
              </div>
            )}
            {exportBanner && <div style={{ marginTop: '6px', opacity: 0.92, fontWeight: 600 }}>{exportBanner}</div>}
          </div>
        </div>

        {page.global_filters && page.global_filters.length > 0 && (
          <div className="bih-filter-bar" role="region" aria-label="全局筛选器">
            {page.global_filters.map(renderFilterControl)}
            {hasDateFilter && (
              <button
                type="button"
                disabled={filtersDisabled}
                className="bih-filter-apply"
                onClick={() => {
                  const dateFilter = page.global_filters.find((f) => f.type === 'date_range');
                  applyWithSync(draft, dateFilter?.id, dateFilter ? draft[dateFilter.id] : undefined);
                }}
              >
                应用
              </button>
            )}
            {filtersDisabled && (
              <span style={{ fontSize: '12px', color: 'var(--bih-warning)', marginLeft: 'auto' }}>
                {filtersDisabledReason || '静态快照模式'}
              </span>
            )}
          </div>
        )}
      </HeroFrame>
      {sections.length > 1 && (
        <nav className="bih-section-nav bih-section-nav-sticky" aria-label="章节导航">
          {page.nav_groups && page.nav_groups.length > 0 ? (
            <div className="bih-sn-in">
              {page.nav_groups.map((grp, gIdx) => (
                <div key={grp.no} style={{ display: 'inline-flex', alignItems: 'center' }}>
                  {gIdx > 0 && <span className="bih-sn-sep" aria-hidden="true" />}
                  <div className="bih-sn-group">
                    <span className="bih-sn-no">{grp.no}</span>
                    {grp.items.map((code, iIdx) => {
                      const sec = secByCode.get(code);
                      if (!sec) return null;
                      return (
                        <span key={code} style={{ display: 'inline-flex', alignItems: 'center' }}>
                          {iIdx > 0 && <span className="bih-sn-dot">·</span>}
                          <a
                            href={`#section-${sec.code}`}
                            className={activeSec === sec.code ? 'active' : undefined}
                            onClick={() => setActiveSec(sec.code)}
                          >
                            {sec.title}
                          </a>
                        </span>
                      );
                    })}
                  </div>
                </div>
              ))}
              {(page.nav_links || []).map((nl, nIdx) => {
                const href = safeHref(nl.url);
                if (!href) return null;
                const isAnchor = href.startsWith('#');
                return (
                  <div key={`navlink-${nIdx}`} style={{ display: 'inline-flex', alignItems: 'center' }}>
                    <span className="bih-sn-sep" aria-hidden="true" />
                    <div className="bih-sn-group">
                      <a
                        href={href}
                        target={nl.target || (isAnchor ? '_self' : '_blank')}
                        rel={isAnchor ? undefined : 'noopener noreferrer'}
                        onClick={(e) => {
                          if (!isAnchor && isTauriRuntime()) {
                            e.preventDefault();
                            void openExternalUrl(href);
                          }
                        }}
                        className={nl.tone === 'amber' ? 'bih-sn-ext amber' : 'bih-sn-ext'}
                      >
                        {nl.label}
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            sections.map((sec) => (
              <a
                key={sec.code}
                href={`#section-${sec.code}`}
                className={activeSec === sec.code ? 'active' : undefined}
                onClick={() => setActiveSec(sec.code)}
              >
                {sec.code} {sec.title}
              </a>
            ))
          )}
        </nav>
      )}
    </>
  );
}
