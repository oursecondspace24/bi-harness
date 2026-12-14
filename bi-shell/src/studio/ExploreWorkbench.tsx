import { Select } from '../components/ui';
import { useEffect, useState, type ClipboardEvent, type DragEvent } from 'react';
import type { EChartsOption } from 'echarts';
import { getThemePalette } from '../themes/tokens';
import type { ExploreCard, ImageAsset, SourceEntry, SourcePreview, ThemeId } from '../types';
import { EChartBox } from '../blocks/EChartBox';
import { DataTableBlock } from '../blocks/DataTableBlock';
import { InsightMarkdownBlock } from '../blocks/InsightMarkdownBlock';
import { formatValue } from '../runtime/format';
import { apiUrl, apiFetch, confirmAction } from '../platform/bridge';
import { NativeDialog } from './NativeDialog';
import { path } from './canvasStore';

interface ExploreWorkbenchProps {
  projectId: string;
  documentId?: string;
  phase: string;
  themeId: ThemeId;
  sources: SourceEntry[];
  assets: ImageAsset[];
  imageTags: Record<string, string>;
  cards: ExploreCard[];
  onRefresh: () => Promise<void>;
  onOpenMaterializeWizard: () => void;
}

export function ExploreWorkbench({
  projectId,
  documentId,
  phase,
  themeId,
  sources,
  assets,
  imageTags,
  cards,
  onRefresh,
  onOpenMaterializeWizard,
}: ExploreWorkbenchProps) {
  const theme = getThemePalette(themeId);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(sources[0]?.source_id || null);
  const [activeSheet, setActiveSheet] = useState<string | null>(null);
  const [preview, setPreview] = useState<SourcePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [resources, setResources] = useState(!sources.length);
  const [problem, setProblem] = useState('');
  const [dragging, setDragging] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadTag, setUploadTag] = useState('legacy_board');

  // Lightbox modal for inspecting & annotating an uploaded screenshot
  const [inspectAsset, setInspectAsset] = useState<ImageAsset | null>(null);
  const [assetCaption, setAssetCaption] = useState('');
  const [assetNotes, setAssetNotes] = useState('');
  const [assetTag, setAssetTag] = useState('legacy_board');
  const [assetSaving, setAssetSaving] = useState(false);

  // Quick manual caliber diff card modal
  const [quickDiffOpen, setQuickDiffOpen] = useState(false);
  const [qdMetric, setQdMetric] = useState('');
  const [qdAName, setQdAName] = useState('口径 A（原始未去重）');
  const [qdAVal, setQdAVal] = useState('');
  const [qdAFormula, setQdAFormula] = useState('');
  const [qdBName, setQdBName] = useState('口径 B（去重剔除测试单）');
  const [qdBVal, setQdBVal] = useState('');
  const [qdBFormula, setQdBFormula] = useState('');

  useEffect(() => {
    if (!sources.some((s) => s.source_id === selectedSourceId)) {
      setSelectedSourceId(sources[0]?.source_id || null);
      setActiveSheet(null);
    }
  }, [sources, selectedSourceId]);

  useEffect(() => {
    if (!selectedSourceId) {
      setPreview(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreview(null);
    setProblem('');
    setPreviewLoading(true);
    const qs = activeSheet ? `?sheet=${encodeURIComponent(activeSheet)}&limit=60` : '?limit=60';
    apiFetch(`${path(projectId, documentId)}/sources/${encodeURIComponent(selectedSourceId)}/preview${qs}`)
      .then((r) => {
        if (!r.ok) throw Error(`预览失败 (${r.status})`);
        return r.json();
      })
      .then((data) => {
        if (!cancelled && data) setPreview(data);
      })
      .catch((e) => {
        if (!cancelled) setProblem(String(e));
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, documentId, selectedSourceId, activeSheet]);

  const [writeProblem, showWriteProblem] = useState('');
  async function write(url: string, opts: RequestInit) {
    showWriteProblem('');
    try {
      const r = await apiFetch(url, opts);
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw Error(body.message || body.detail || `HTTP ${r.status}`);
      }
      return r;
    } catch (e) {
      showWriteProblem(String(e));
      return null;
    }
  }
  const uploadFiles = async (files: FileList | File[]) => {
    setUploadBusy(true);
    try {
      for (const file of Array.from(files)) {
        const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
        const fd = new FormData();
        fd.append('file', file);
        if (isImage) {
          fd.append('tag', uploadTag);
          fd.append('caption', file.name);
          if (
            !(await write(`/api/projects/${encodeURIComponent(projectId)}/assets/upload`, { method: 'POST', body: fd }))
          )
            break;
        } else {
          const r = await write(`${path(projectId, documentId)}/sources/upload`, {
            method: 'POST',
            body: fd,
          });
          if (!r) break;
          if (r.ok) {
            const d = await r.json();
            if (d.source?.source_id) {
              setSelectedSourceId(d.source.source_id);
              setActiveSheet(null);
            }
          }
        }
      }
      await onRefresh();
    } finally {
      setUploadBusy(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files?.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.clipboardData.items || []);
    const imgFiles: File[] = [];
    for (const it of items) {
      if (it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length > 0) {
      e.preventDefault();
      void uploadFiles(imgFiles);
    }
  };

  const handleSaveAssetNotes = async (pinToMemory: boolean) => {
    if (!inspectAsset) return;
    setAssetSaving(true);
    try {
      const saved = await write(
        `/api/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(inspectAsset.asset_id)}/notes`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tag: assetTag,
            caption: assetCaption,
            extracted_notes: assetNotes,
            pin_to_memory: pinToMemory,
          }),
        },
      );
      if (!saved) return;
      setInspectAsset(null);
      await onRefresh();
    } finally {
      setAssetSaving(false);
    }
  };

  const handlePinCard = async (cardId: string) => {
    const saved = await write(
      `/api/projects/${encodeURIComponent(projectId)}/explore/cards/${encodeURIComponent(cardId)}/pin`,
      {
        method: 'POST',
      },
    );
    if (saved) await onRefresh();
  };

  const handleDeleteCard = async (cardId: string) => {
    if (!(await confirmAction('删除这张探查卡片？'))) return;
    const saved = await write(
      `/api/projects/${encodeURIComponent(projectId)}/explore/cards/${encodeURIComponent(cardId)}`,
      {
        method: 'DELETE',
      },
    );
    if (saved) await onRefresh();
  };

  const handleCreateQuickDiff = async () => {
    if (!qdMetric.trim() || !qdAVal.trim() || !qdBVal.trim()) {
      showWriteProblem('请填写指标名称及两个口径的数值');
      return;
    }
    const va = Number(qdAVal);
    const vb = Number(qdBVal);
    const deltaPct =
      !Number.isNaN(va) && !Number.isNaN(vb) && va !== 0
        ? Number((((vb - va) / Math.abs(va)) * 100).toFixed(2))
        : undefined;
    const saved = await write(`/api/projects/${encodeURIComponent(projectId)}/explore/cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'caliber_diff',
        title: `${qdMetric.trim()} · 多口径差异对比`,
        payload: {
          metric_name: qdMetric.trim(),
          recommended: qdBFormula || qdBName,
          calibers: [
            { name: qdAName, value: Number.isNaN(va) ? qdAVal : va, formula: qdAFormula },
            {
              name: qdBName,
              value: Number.isNaN(vb) ? qdBVal : vb,
              formula: qdBFormula,
              delta_pct: deltaPct,
              recommended: true,
            },
          ],
        },
      }),
    });
    if (!saved) return;
    setQuickDiffOpen(false);
    setQdMetric('');
    setQdAFormula('');
    setQdBFormula('');
    setQdAVal('');
    setQdBVal('');
    await onRefresh();
  };

  const renderExploreCardBody = (card: ExploreCard) => {
    const p = card.payload || {};
    if (card.kind === 'caliber_diff') {
      const calibers = (p.calibers as Array<Record<string, unknown>>) || [];
      const breakdown = (p.breakdown_rows as Array<Record<string, unknown>>) || [];
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="caliber-diff-grid">
            {calibers.map((c, idx) => {
              const dp = typeof c.delta_pct === 'number' ? c.delta_pct : null;
              return (
                <div key={idx} className={`caliber-box ${c.recommended ? 'recommended' : ''}`}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                    <strong style={{ fontSize: '13.5px' }}>{String(c.name || `口径 ${idx + 1}`)}</strong>
                    {Boolean(c.recommended) && <span className="bih-pill bih-pill-phase2">推荐口径</span>}
                  </div>
                  <div className="tabular" style={{ fontSize: '24px', fontWeight: 800 }}>
                    {typeof c.value === 'number' ? formatValue(c.value, 'number') : String(c.value ?? '—')}
                  </div>
                  {dp !== null && (
                    <div className={`tabular kpi-delta ${dp >= 0 ? 'pos' : 'neg'}`}>
                      相对基准差异：{dp >= 0 ? '+' : ''}
                      {dp.toFixed(2)}%
                    </div>
                  )}
                  {Boolean(c.formula) && (
                    <code style={{ fontSize: '11.5px', opacity: 0.85, wordBreak: 'break-all' }}>
                      {String(c.formula)}
                    </code>
                  )}
                  {Boolean(c.note) && (
                    <div style={{ fontSize: '12px', color: 'var(--bih-text-muted)' }}>{String(c.note)}</div>
                  )}
                </div>
              );
            })}
          </div>
          {breakdown.length > 0 && (
            <DataTableBlock
              widget={{
                id: `${card.card_id}_tbl`,
                type: 'data_table',
                title: `${card.title} 差异拆解`,
                rows: breakdown,
                page_size: 8,
              }}
            />
          )}
        </div>
      );
    }

    if (card.kind === 'chart') {
      const chartType = String(p.chart_type || 'bar');
      const rows = (p.rows as Array<Record<string, unknown>>) || [];
      const xField = String(p.x_field || 'x');
      const seriesDefs = (p.series as Array<{ field: string; name?: string }>) || [
        { field: String(p.y_field || 'y'), name: String(p.y_field || '值') },
      ];
      const option: EChartsOption =
        chartType === 'pie'
          ? {
              color: theme.palette,
              tooltip: { trigger: 'item' },
              legend: { bottom: 0, textStyle: { color: theme.tokens.textMuted } },
              series: [
                {
                  type: 'pie',
                  radius: ['42%', '70%'],
                  data: rows.map((r) => ({
                    name: String(r[xField] ?? ''),
                    value: Number(r[seriesDefs[0].field] ?? 0),
                  })),
                },
              ],
            }
          : {
              color: theme.palette,
              tooltip: { trigger: 'axis' },
              legend: { top: 0, textStyle: { color: theme.tokens.textMuted } },
              grid: { left: 50, right: 20, top: 36, bottom: 32 },
              xAxis: {
                type: 'category',
                data: rows.map((r) => String(r[xField] ?? '')),
                axisLabel: { color: theme.tokens.textMuted },
              },
              yAxis: {
                type: 'value',
                axisLabel: { color: theme.tokens.textMuted },
                splitLine: { lineStyle: { color: theme.tokens.gridLine } },
              },
              series: seriesDefs.map((s) => ({
                name: s.name || s.field,
                type: chartType === 'line' ? 'line' : chartType === 'scatter' ? 'scatter' : 'bar',
                smooth: chartType === 'line',
                barMaxWidth: 32,
                data: rows.map((r) => Number(r[s.field] ?? 0)),
              })),
            };
      return <EChartBox option={option} height={270} />;
    }

    if (card.kind === 'table') {
      const rawCols = (p.columns as Array<string | Record<string, unknown>>) || [];
      const rawRows = (p.rows as Array<Record<string, unknown> | unknown[]>) || [];
      const normCols: Array<{ field: string; label: string }> | undefined =
        rawCols.length > 0
          ? rawCols.map((c, idx) => {
              if (typeof c === 'string') return { field: c, label: c };
              const f = String(c.field ?? c.key ?? c.name ?? `col_${idx}`);
              const l = String(c.label ?? c.title ?? f);
              return { field: f, label: l };
            })
          : undefined;
      const rows: Array<Record<string, unknown>> = rawRows.map((r) => {
        if (Array.isArray(r) && normCols) {
          const obj: Record<string, unknown> = {};
          normCols.forEach((c, idx) => {
            obj[c.field] = r[idx];
          });
          return obj;
        }
        return (r as Record<string, unknown>) || {};
      });
      return (
        <DataTableBlock
          widget={{ id: card.card_id, type: 'data_table', title: card.title, rows, columns: normCols, page_size: 10 }}
        />
      );
    }

    if (card.kind === 'image_ref') {
      const target = assets.find((a) => a.asset_id === p.asset_id);
      return target ? (
        <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <img
            src={apiUrl(target.url)}
            alt={target.caption || target.filename}
            style={{
              maxWidth: '320px',
              maxHeight: '220px',
              borderRadius: '10px',
              border: '1px solid var(--bih-border)',
            }}
          />
          <div style={{ flex: 1, minWidth: '200px', fontSize: '13px' }}>
            <div className="bih-pill bih-pill-neutral">{target.tag_label}</div>
            <p>{String(p.extracted_notes || target.extracted_notes || '暂无解析备注')}</p>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: '13px', color: 'var(--bih-text-muted)' }}>
          引用的图片素材 `{String(p.asset_id)}` 不存在。
        </div>
      );
    }

    return (
      <InsightMarkdownBlock
        widget={{
          id: card.card_id,
          type: 'insight_markdown',
          title: card.title,
          badge: String(p.badge || '探查发现'),
          markdown: String(p.markdown || p.summary || ''),
        }}
        insights={{}}
      />
    );
  };

  return (
    <div
      className="bih-page-container st-explore"
      onPaste={handlePaste}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        if (!e.defaultPrevented) handleDrop(e);
      }}
    >
      <div className="explore-tools">
        <button className="cdx-btn" aria-expanded={resources} onClick={() => setResources(!resources)}>
          数据源 · {sources.length} {resources ? '⌃' : '⌄'}
        </button>
        <Select
          aria-label="选择预览文件"
          className="cdx-select"
          value={selectedSourceId || ''}
          onChange={(e) => {
            setSelectedSourceId(e.target.value);
            setActiveSheet(null);
          }}
        >
          {!sources.length && <option>尚未添加文件</option>}
          {sources.map((s) => (
            <option key={s.source_id} value={s.source_id}>
              {s.filename}
            </option>
          ))}
        </Select>
        <button className="cdx-btn" onClick={() => setQuickDiffOpen(true)}>
          ＋ 对比口径
        </button>
        <button className="cdx-btn cdx-btn-dark" onClick={onOpenMaterializeWizard}>
          {phase === 'phase_2_modeling' ? '刷新数据' : '建表并进入 BI'}
        </button>
      </div>
      {problem && <p role="alert">{problem}</p>}
      {writeProblem && !inspectAsset && !quickDiffOpen && <p role="alert">{writeProblem}</p>}
      <div className="explore-flow">
        <div className="source-drawer" hidden={!resources}>
          <section className="bih-section-card" style={{ marginBottom: 0 }}>
            <div className="bih-section-header" style={{ marginBottom: '10px' }}>
              <div className="bih-section-title-group">
                <span className="bih-section-num">源</span>
                <h2 className="bih-section-heading" style={{ fontSize: '15px' }}>
                  原始文件 ({sources.length})
                </h2>
              </div>
            </div>

            <div
              className={`bih-dropzone ${dragging ? 'dragging' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
            >
              <div>{uploadBusy ? '正在读取解析...' : '拖拽 Excel / CSV / Parquet 或截图到此'}</div>
              <div style={{ fontSize: '11.5px', marginTop: '4px' }}>也可直接在本页按 Ctrl+V / Cmd+V 粘贴截图</div>
              <label className="bih-btn" style={{ marginTop: '10px', display: 'inline-flex' }}>
                选择文件上传
                <input
                  type="file"
                  multiple
                  accept=".xlsx,.xlsm,.csv,.tsv,.parquet,.json,.jsonl,.png,.jpg,.jpeg,.webp,.gif"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files?.length) void uploadFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '12px' }}>
              {sources.length === 0 ? (
                <div style={{ fontSize: '12.5px', color: 'var(--bih-text-muted)' }}>
                  暂无探查源文件，请拖拽或上传 Excel / CSV。
                </div>
              ) : (
                sources.map((s) => {
                  const matCount = Object.keys(s.materialized_tables || {}).length;
                  return (
                    <button
                      key={s.source_id}
                      type="button"
                      className={`source-item ${selectedSourceId === s.source_id ? 'active' : ''}`}
                      onClick={() => {
                        setSelectedSourceId(s.source_id);
                        setActiveSheet(null);
                      }}
                    >
                      <div
                        style={{ display: 'flex', justifyContent: 'space-between', gap: '6px', alignItems: 'center' }}
                      >
                        <strong style={{ fontSize: '13px', wordBreak: 'break-all' }}>{s.filename}</strong>
                        <span
                          className={`bih-pill ${matCount > 0 ? 'bih-pill-phase2' : 'bih-pill-neutral'}`}
                          style={{ fontSize: '10.5px' }}
                        >
                          {matCount > 0 ? `已建表(${matCount})` : '直读态'}
                        </span>
                      </div>
                      <div style={{ fontSize: '11.5px', color: 'var(--bih-text-muted)' }}>
                        {s.kind.toUpperCase()}
                        {s.sheets?.length
                          ? ` · ${s.sheets.length} 个 Sheet`
                          : s.row_count != null
                            ? ` · ${s.row_count.toLocaleString('zh-CN')} 行`
                            : ''}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {/* Persistent Image Assets Gallery */}
          <section className="bih-section-card" style={{ marginBottom: 0 }}>
            <div className="bih-section-header" style={{ marginBottom: '10px' }}>
              <div className="bih-section-title-group">
                <span className="bih-section-num">图</span>
                <h2 className="bih-section-heading" style={{ fontSize: '15px' }}>
                  图片素材 ({assets.length})
                </h2>
              </div>
              <Select
                aria-label="默认图片用途标签"
                className="bih-select"
                style={{ fontSize: '11.5px', padding: '3px 6px' }}
                value={uploadTag}
                onChange={(e) => setUploadTag(e.target.value)}
              >
                {Object.entries(imageTags).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </Select>
            </div>

            {assets.length === 0 ? (
              <div style={{ fontSize: '12.5px', color: 'var(--bih-text-muted)' }}>
                按 <strong>Cmd+V / Ctrl+V</strong> 即可贴入旧看板对数截图、群聊口径图或样式参考图。
              </div>
            ) : (
              <div className="asset-thumb-grid">
                {assets.map((a) => (
                  <button
                    key={a.asset_id}
                    type="button"
                    className="asset-thumb-card"
                    onClick={() => {
                      setInspectAsset(a);
                      setAssetCaption(a.caption || a.filename);
                      setAssetNotes(a.extracted_notes || '');
                      setAssetTag(a.tag || 'other');
                    }}
                  >
                    <img src={apiUrl(a.url)} alt={a.caption || a.filename} />
                    <div className="asset-thumb-meta">
                      <div
                        style={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      >
                        {a.tag_label}
                      </div>
                      <div
                        style={{
                          color: 'var(--bih-text-muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {a.caption || a.filename}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Right Main Column: Multi-Sheet Excel Direct Preview + Explore Feed Cards */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
          {/* Multi-Sheet Excel / CSV Direct Viewer */}
          <section className="bih-section-card" style={{ marginBottom: 0 }}>
            <div className="bih-section-header">
              <div className="bih-section-title-group">
                <span className="bih-section-num">00</span>
                <h2 className="bih-section-heading">{preview ? `直览：${preview.filename}` : '原始文件零建表直览'}</h2>
                {preview && (
                  <span className="bih-pill bih-pill-neutral tabular">
                    共 {preview.total_rows.toLocaleString('zh-CN')} 行 · {preview.columns.length} 列（预览前{' '}
                    {preview.rows.length} 行）
                  </span>
                )}
              </div>
            </div>

            {preview?.sheets && preview.sheets.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '12px' }}>
                {preview.sheets.map((sh) => (
                  <button
                    key={sh}
                    type="button"
                    className={`bih-filter-pill ${preview.active_sheet === sh ? 'active' : ''}`}
                    onClick={() => setActiveSheet(sh)}
                  >
                    Sheet: {sh}
                  </button>
                ))}
              </div>
            )}

            {previewLoading ? (
              <div style={{ padding: '20px', color: 'var(--bih-text-muted)', fontSize: '13px' }}>
                正在内存直读数据...
              </div>
            ) : preview ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {/* Column quick anomaly badges */}
                {preview.column_badges.some((b) => b.flags.length > 0) && (
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {preview.column_badges
                      .filter((b) => b.flags.length > 0)
                      .map((b) => (
                        <span key={b.column} className="bih-pill bih-pill-phase1" style={{ fontSize: '11.5px' }}>
                          <code>{b.column}</code>: {b.flags.join(' · ')}
                        </span>
                      ))}
                  </div>
                )}
                <DataTableBlock
                  widget={{
                    id: `preview_${preview.source_id}`,
                    type: 'data_table',
                    title: `${preview.filename}${preview.active_sheet ? ` [${preview.active_sheet}]` : ''}`,
                    rows: preview.rows,
                    page_size: 10,
                  }}
                />
              </div>
            ) : (
              <div style={{ padding: '18px', color: 'var(--bih-text-muted)', fontSize: '13px' }}>
                拖入 Excel、CSV 或 Parquet，无需建表即可预览。
              </div>
            )}
          </section>

          {/* Zero-Table Explore Feed */}
          <section className="bih-section-card" style={{ marginBottom: 0 }}>
            <div className="bih-section-header">
              <div className="bih-section-title-group">
                <span className="bih-section-num">01</span>
                <h2 className="bih-section-heading">分析记录 ({cards.length})</h2>
                <span className="bih-pill bih-pill-caliber">实时同步</span>
              </div>
            </div>

            {cards.length === 0 ? (
              <div style={{ padding: '24px', textAlign: 'center', color: 'var(--bih-text-muted)', fontSize: '13px' }}>
                让助手分析数据，或添加一组口径对比。
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {cards.map((card) => (
                  <article key={card.card_id} className="bih-widget-shell">
                    <div className="bih-widget-head">
                      <div>
                        <h3 className="bih-widget-title">{card.title}</h3>
                        {card.subtitle && <div className="bih-widget-sub">{card.subtitle}</div>}
                      </div>
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <span className="bih-pill bih-pill-neutral">{card.kind}</span>
                        <button
                          type="button"
                          className={`bih-btn ${card.pinned ? 'bih-btn-primary' : ''}`}
                          style={{ padding: '3px 9px', fontSize: '12px' }}
                          onClick={() => void handlePinCard(card.card_id)}
                        >
                          {card.pinned ? '已钉选记忆' : '钉选进记忆'}
                        </button>
                        <button
                          type="button"
                          className="bih-btn bih-btn-danger"
                          style={{ padding: '3px 9px', fontSize: '12px' }}
                          onClick={() => void handleDeleteCard(card.card_id)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                    {renderExploreCardBody(card)}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Image Lightbox & Extracted Notes Modal */}
      <NativeDialog
        open={Boolean(inspectAsset)}
        title={`图片素材审阅：${inspectAsset?.filename || ''}`}
        onClose={() => setInspectAsset(null)}
        footer={
          <>
            <button type="button" className="bih-btn" onClick={() => setInspectAsset(null)}>
              关闭
            </button>
            <button
              type="button"
              className="bih-btn"
              disabled={assetSaving}
              onClick={() => void handleSaveAssetNotes(false)}
            >
              仅保存标注
            </button>
            <button
              type="button"
              className="bih-btn bih-btn-primary"
              disabled={assetSaving}
              onClick={() => void handleSaveAssetNotes(true)}
            >
              保存并钉选进项目记忆
            </button>
          </>
        }
      >
        {writeProblem && <p role="alert">{writeProblem}</p>}
        {inspectAsset && (
          <>
            <img
              src={apiUrl(inspectAsset.url)}
              alt={inspectAsset.filename}
              style={{
                width: '100%',
                maxHeight: '320px',
                objectFit: 'contain',
                borderRadius: '10px',
                background: 'var(--bih-surface-muted)',
              }}
            />
            <div style={{ fontSize: '11.5px', color: 'var(--bih-text-muted)' }}>
              本地路径：<code>{inspectAsset.abs_path}</code>
            </div>
            <label style={{ fontSize: '13px', fontWeight: 600 }}>
              用途标签：
              <Select
                className="bih-select"
                style={{ width: '100%', marginTop: '4px' }}
                value={assetTag}
                onChange={(e) => setAssetTag(e.target.value)}
              >
                {Object.entries(imageTags).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </Select>
            </label>
            <label style={{ fontSize: '13px', fontWeight: 600 }}>
              标题/说明：
              <input
                type="text"
                className="bih-input"
                style={{ width: '100%', marginTop: '4px' }}
                value={assetCaption}
                onChange={(e) => setAssetCaption(e.target.value)}
              />
            </label>
            <label style={{ fontSize: '13px', fontWeight: 600 }}>
              从图里提取的基准数字/口径要点（自动同步至 MEMORY.md）：
              <textarea
                className="bih-textarea"
                style={{ marginTop: '4px' }}
                value={assetNotes}
                onChange={(e) => setAssetNotes(e.target.value)}
                placeholder="例如：旧看板 2026 H1 GMV 为 ¥1,405.9万（含测试单），净收入 ¥1,373.4万..."
              />
            </label>
          </>
        )}
      </NativeDialog>

      {/* Quick Caliber Diff Card Modal */}
      <NativeDialog
        open={quickDiffOpen}
        title="新增多口径差异对比卡片（零建表直出）"
        onClose={() => setQuickDiffOpen(false)}
        footer={
          <>
            <button type="button" className="bih-btn" onClick={() => setQuickDiffOpen(false)}>
              取消
            </button>
            <button type="button" className="bih-btn bih-btn-primary" onClick={() => void handleCreateQuickDiff()}>
              渲染到探查画布
            </button>
          </>
        }
      >
        <label style={{ fontSize: '13px', fontWeight: 600 }}>
          {writeProblem && <p role="alert">{writeProblem}</p>}指标名称：
          <input
            type="text"
            className="bih-input"
            style={{ width: '100%', marginTop: '4px' }}
            value={qdMetric}
            onChange={(e) => setQdMetric(e.target.value)}
            placeholder="如：H1 净收入 (Net GMV)"
          />
        </label>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
          <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
            口径 A 名称：
            <input
              type="text"
              className="bih-input"
              style={{ width: '100%', marginTop: '4px' }}
              value={qdAName}
              onChange={(e) => setQdAName(e.target.value)}
            />
          </label>
          <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
            口径 A 数值：
            <input
              type="text"
              className="bih-input"
              style={{ width: '100%', marginTop: '4px' }}
              value={qdAVal}
              onChange={(e) => setQdAVal(e.target.value)}
              placeholder="14059400"
            />
          </label>
        </div>
        <input
          type="text"
          className="bih-input"
          value={qdAFormula}
          onChange={(e) => setQdAFormula(e.target.value)}
          placeholder="口径 A 公式/前提（可选）"
        />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
          <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
            口径 B 名称（推荐）：
            <input
              type="text"
              className="bih-input"
              style={{ width: '100%', marginTop: '4px' }}
              value={qdBName}
              onChange={(e) => setQdBName(e.target.value)}
            />
          </label>
          <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
            口径 B 数值：
            <input
              type="text"
              className="bih-input"
              style={{ width: '100%', marginTop: '4px' }}
              value={qdBVal}
              onChange={(e) => setQdBVal(e.target.value)}
              placeholder="13734400"
            />
          </label>
        </div>
        <input
          type="text"
          className="bih-input"
          value={qdBFormula}
          onChange={(e) => setQdBFormula(e.target.value)}
          placeholder="口径 B 公式/前提（可选）"
        />
      </NativeDialog>
    </div>
  );
}
