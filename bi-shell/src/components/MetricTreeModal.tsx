import { useEffect, useMemo, useState } from 'react';
import type { MetricTreeData, MetricTreeMetric } from '../types';

interface MetricTreeModalProps {
  open: boolean;
  data: MetricTreeData;
  onClose: () => void;
}

export function MetricTreeModal({ open, data, onClose }: MetricTreeModalProps) {
  const [query, setQuery] = useState<string>('');
  const [selectedMetric, setSelectedMetric] = useState<MetricTreeMetric | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selectedMetric) setSelectedMetric(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, selectedMetric, onClose]);

  const matchedIds = useMemo(() => {
    const q = query.trim().toLowerCase();
    const set = new Set<string>();
    for (const [mid, m] of Object.entries(data.metrics || {})) {
      if (q) {
        const hay = [m.id, m.legacy, m.name, m.definition, m.formula, ...(m.aliases || [])]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      set.add(mid);
    }
    return set;
  }, [data.metrics, query]);

  if (!open) return null;

  const total = data.meta.total || Object.keys(data.metrics || {}).length;
  const totalFamilies = data.groups.reduce((acc, g) => acc + g.families.length, 0);
  const cols = Math.min(6, Math.max(2, data.groups.length));

  return (
    <div className="bih-mt-overlay" role="dialog" aria-modal="true" aria-label={data.meta.title || '指标树'}>
      <div className="bih-mt-shell">
        <header className="bih-mt-hero">
          <div className="bih-mt-hero-top">
            <div>
              <div className="bih-mt-kicker">
                <i />
                {data.meta.kicker || 'PSIG · 指标树'}
              </div>
              <h2>{data.meta.headline || '指标树'}</h2>
              {data.meta.subtitle && <p>{data.meta.subtitle}</p>}
            </div>
            <button type="button" className="bih-mt-close" onClick={onClose}>
              ← 返回经营看板
            </button>
          </div>
          <div className="bih-mt-chips">
            {data.meta.data_date && (
              <span className="bih-mt-chip">
                数据日 <b>{data.meta.data_date}</b>
              </span>
            )}
            {data.meta.data_month && (
              <span className="bih-mt-chip">
                月度截至 <b>{data.meta.data_month}</b>
              </span>
            )}
            {data.meta.version && (
              <span className="bih-mt-chip">
                语义层 <b>v{data.meta.version}</b>
              </span>
            )}
          </div>
          <div className="bih-mt-stats" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
            <div className="bih-mt-stat">
              <b>{total}</b>
              <span>看板指标口径</span>
            </div>
            <div className="bih-mt-stat">
              <b>{data.groups.length}</b>
              <span>指标族 / {totalFamilies} 个指标组</span>
            </div>
            <div className="bih-mt-stat">
              <b>{data.meta.non_additive}</b>
              <span>非可加 / 快照指标</span>
            </div>
          </div>
        </header>

        <div className="bih-mt-body">
          <div className="bih-mt-sec-hd">
            <div>
              <div className="bih-mt-sec-kicker">指标树</div>
              <h3>经营结果 → 指标族 → 指标组 → 指标</h3>
            </div>
            <div className="bih-mt-toolbar">
              <input
                type="search"
                className="bih-input"
                style={{ width: '280px' }}
                placeholder="搜索指标 ID、名称、别名或定义…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <span className="bih-mt-count-box">
                当前显示 <b>{matchedIds.size}</b> / {total}
              </span>
              <button
                type="button"
                className="bih-btn"
                onClick={() => {
                  setQuery('');
                }}
              >
                重置
              </button>
            </div>
          </div>

          <div className="bih-mt-tree-shell">
            <div className="bih-mt-root">
              <div className="bih-mt-root-kicker">
                <span>ROOT / {data.meta.root_label || '经营结果'}</span>
                <span>契约全景</span>
              </div>
              <div className="bih-mt-root-main">
                <h4>{data.meta.root_label || '经营结果'}</h4>
                <b className="tabular">{matchedIds.size}</b>
              </div>
            </div>

            {matchedIds.size === 0 ? (
              <div style={{ textAlign: 'center', padding: '36px', color: 'var(--bih-text-muted)' }}>
                当前筛选没有匹配指标，请更换关键词或点击「重置」。
              </div>
            ) : (
              <div className="bih-mt-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
                {data.groups.map((g) => {
                  const visibleFams = g.families
                    .map((f) => ({ ...f, ids: f.ids.filter((id) => matchedIds.has(id)) }))
                    .filter((f) => f.ids.length > 0);
                  if (visibleFams.length === 0) return null;
                  const gCount = visibleFams.reduce((a, f) => a + f.ids.length, 0);
                  return (
                    <div key={g.id} className="bih-mt-col" style={{ ['--gc' as string]: g.color }}>
                      <div className="bih-mt-col-hd">
                        <div className="bih-mt-col-top">
                          <span style={{ color: g.color, fontWeight: 700 }}>{g.id}</span>
                          <span className="tabular">{gCount} 项</span>
                        </div>
                        <h4>{g.name}</h4>
                      </div>
                      <div className="bih-mt-fams">
                        {visibleFams.map((f) => (
                          <div key={f.name} className="bih-mt-fam">
                            <div className="bih-mt-fam-hd">
                              <span>{f.name}</span>
                              <b>{f.ids.length}</b>
                            </div>
                            <div className="bih-mt-metrics">
                              {f.ids.map((mid) => {
                                const m = data.metrics[mid];
                                if (!m) return null;
                                return (
                                  <button
                                    key={mid}
                                    type="button"
                                    className="bih-mt-card"
                                    onClick={() => setSelectedMetric(m)}
                                  >
                                    <div className="bih-mt-card-top">
                                      <span>{m.id}</span>
                                      {m.typeLabel && <em>{m.typeLabel}</em>}
                                    </div>
                                    <div className="bih-mt-card-name">{m.name}</div>
                                    <div className="bih-mt-card-flags">
                                      {m.nonAdditive && <span className="bih-mt-badge warn">非可加</span>}
                                      {m.clarify && <span className="bih-mt-badge alert">需澄清</span>}
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {data.meta.source_note && <div className="bih-mt-source">{data.meta.source_note}</div>}
          </div>
        </div>

        {selectedMetric && (
          <>
            <div className="bih-mt-scrim" onClick={() => setSelectedMetric(null)} />
            <aside className="bih-mt-drawer" aria-label="指标契约详情">
              <div className="bih-mt-drawer-hd">
                <div>
                  <div className="bih-mt-sec-kicker">指标契约 · {selectedMetric.id}</div>
                  <h3>{selectedMetric.name}</h3>
                </div>
                <button type="button" className="bih-btn" onClick={() => setSelectedMetric(null)}>
                  ×
                </button>
              </div>
              <div className="bih-mt-drawer-body">
                <div className="bih-mt-meta-grid">
                  <div>
                    <span>聚合方式</span>
                    <b>{selectedMetric.aggregation || '—'}</b>
                  </div>
                  <div>
                    <span>粒度 / 单位</span>
                    <b>
                      {selectedMetric.grain || '—'} / {selectedMetric.unit || '—'}
                    </b>
                  </div>
                  <div>
                    <span>时间字段</span>
                    <b>{selectedMetric.timeField || '—'}</b>
                  </div>
                  <div>
                    <span>所属分区</span>
                    <b>{(selectedMetric.sections || []).join(', ') || '—'}</b>
                  </div>
                </div>
                {selectedMetric.definition && (
                  <div className="bih-mt-dsec">
                    <h4>业务定义</h4>
                    <p>{selectedMetric.definition}</p>
                  </div>
                )}
                {selectedMetric.formula && (
                  <div className="bih-mt-dsec">
                    <h4>计算公式</h4>
                    <pre>{selectedMetric.formula}</pre>
                  </div>
                )}
                {selectedMetric.defaultFilters && selectedMetric.defaultFilters.length > 0 && (
                  <div className="bih-mt-dsec">
                    <h4>默认过滤条件</h4>
                    <ul>
                      {selectedMetric.defaultFilters.map((f, i) => (
                        <li key={i}>
                          <code>{f}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {selectedMetric.caveats && (
                  <div className="bih-mt-dsec">
                    <h4>口径说明</h4>
                    <p>{selectedMetric.caveats}</p>
                  </div>
                )}
              </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
}
