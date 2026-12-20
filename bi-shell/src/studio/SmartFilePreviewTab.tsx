import { SampleGrid } from './SampleGrid';
import { Button } from '@crackrammer/prism-design-react';
import { useEffect, useState } from 'react';
import { apiFetch, openPreviewInNewTab } from '../platform/bridge';
import { IconDatabase, IconGlobe } from '../components/Icons';
import { request, path } from './canvasStore';
import { Dialog } from '../components/ui';

interface DbRelation {
  name: string;
  kind: string;
  row_count: number | null;
  columns: Array<{ name: string; type: string }>;
}

interface SmartFilePreviewTabProps {
  projectId: string;
  filePath: string;
  kind: 'db' | 'html';
}

export function SmartFilePreviewTab({ projectId, filePath, kind }: SmartFilePreviewTabProps) {
  const [loading, setLoading] = useState(kind === 'db');
  const [relations, setRelations] = useState<DbRelation[]>([]);
  const [fileSize, setFileSize] = useState<number>(0);
  const [err, setErr] = useState<string | null>(null);
  const [embedHtml, setEmbedHtml] = useState(false);
  const [htmlDoc, setHtmlDoc] = useState<string | null>(null);
  const [htmlLoading, setHtmlLoading] = useState(false);
  const [htmlErr, setHtmlErr] = useState<string | null>(null);
  const [table, setTable] = useState('');
  const [sample, setSample] = useState<{
    columns: string[];
    rows: unknown[][];
  }>();
  const [sampleError, setSampleError] = useState('');
  const root = path(projectId);
  useEffect(() => {
    setTable('');
    setSample(undefined);
    setSampleError('');
    setEmbedHtml(false);
    setHtmlDoc(null);
    setHtmlErr(null);
  }, [root, filePath, kind]);

  useEffect(() => {
    if (kind !== 'html' || !embedHtml) return;
    const controller = new AbortController();
    setHtmlLoading(true);
    setHtmlErr(null);
    void (async () => {
      try {
        const r = await apiFetch(`${root}/files/raw?path=${encodeURIComponent(filePath)}`, {
          signal: controller.signal,
        });
        if (!r.ok) throw new Error(await r.text());
        const text = await r.text();
        if (!controller.signal.aborted) setHtmlDoc(text);
      } catch (e) {
        if (!controller.signal.aborted) setHtmlErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!controller.signal.aborted) setHtmlLoading(false);
      }
    })();
    return () => controller.abort();
  }, [kind, embedHtml, root, filePath]);
  useEffect(() => {
    if (!table) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ path: filePath, table });
    void request<{ columns: string[]; rows: unknown[][] }>(
      `${root}/files/inspect-db?${query}`,
      'GET',
      undefined,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) setSample(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setSampleError(String(e));
      });
    return () => controller.abort();
  }, [root, filePath, table]);

  useEffect(() => {
    if (kind !== 'db') return;
    let cancelled = false;
    setLoading(true);
    setErr(null);
    void (async () => {
      try {
        const r = await apiFetch(`${root}/files/inspect-db?path=${encodeURIComponent(filePath)}`);
        if (!r.ok) throw new Error(await r.text());
        const d = await r.json();
        if (!cancelled) {
          setRelations(d.relations || []);
          setFileSize(d.size || 0);
        }
      } catch (e) {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, filePath, kind]);

  if (kind === 'html') {
    const openExternal = () => {
      setHtmlErr(null);
      void openPreviewInNewTab({
        project_id: projectId,
        kind: 'file',
        path: filePath,
      }).catch((e) => {
        setHtmlErr(e instanceof Error ? e.message : String(e));
      });
    };
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div className="cdx-smart-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <IconGlobe size={15} />
            <code style={{ fontWeight: 600, fontSize: '12.5px' }}>{filePath}</code>
            <span className="cdx-cat-badge">HTML 导出报告（沙箱预览，避免编辑器卡顿）</span>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => setEmbedHtml((v) => !v)}>
              {embedHtml ? '关闭内嵌预览' : '在当前标签页预览'}
            </button>
            <button type="button" className="cdx-btn cdx-btn-dark cdx-btn-sm" onClick={openExternal}>
              新标签页打开 ↗
            </button>
          </div>
        </div>
        {htmlErr && (
          <div
            style={{
              padding: '10px 16px',
              color: '#dc2626',
              fontSize: '12.5px',
            }}
          >
            预览加载失败：{htmlErr}
          </div>
        )}
        {embedHtml ? (
          htmlLoading ? (
            <div
              style={{
                padding: '32px',
                textAlign: 'center',
                color: 'var(--ui-muted)',
                fontSize: '13px',
              }}
            >
              正在安全加载 HTML 报告...
            </div>
          ) : (
            <iframe
              title={filePath}
              sandbox="allow-scripts allow-downloads"
              referrerPolicy="no-referrer"
              srcDoc={htmlDoc || ''}
              style={{
                flex: 1,
                width: '100%',
                border: 0,
                background: '#ffffff',
              }}
            />
          )
        ) : (
          <div
            style={{
              padding: '40px 24px',
              textAlign: 'center',
              color: 'var(--ui-muted)',
              fontSize: '13px',
            }}
          >
            已识别为导出的 HTML 单文件报告（可能包含大型内联 DuckDB-WASM 资产，因此跳过文本编辑器渲染）。
            <div
              style={{
                marginTop: '14px',
                display: 'flex',
                justifyContent: 'center',
                gap: '10px',
              }}
            >
              <Button type="button" preset="secondary" onClick={() => setEmbedHtml(true)}>
                立即在当前标签页内预览
              </Button>
              <Button type="button" preset="primary" onClick={openExternal}>
                新标签页全屏打开 ↗
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      style={{
        padding: '18px 22px',
        display: 'flex',
        flexDirection: 'column',
        gap: '14px',
      }}
    >
      <div className="cdx-smart-bar" style={{ borderRadius: '10px', border: '1px solid var(--ui-border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <IconDatabase size={16} />
          <code style={{ fontWeight: 600, fontSize: '13px' }}>{filePath}</code>
          <span className="cdx-cat-badge">{/\.duckdb$/i.test(filePath) ? 'DuckDB' : 'SQLite'} · 只读</span>
          {fileSize > 0 && (
            <span style={{ fontSize: '12px', color: 'var(--ui-muted)' }}>
              {(fileSize / (1024 * 1024)).toFixed(2)} MB · {relations.length} 张表/视图
            </span>
          )}
        </div>
      </div>

      {loading && <div style={{ fontSize: '13px', color: 'var(--ui-muted)' }}>正在读取表结构…</div>}
      {err && <div style={{ fontSize: '13px', color: '#dc2626' }}>读取数据库结构失败：{err}</div>}

      {!loading && !err && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(min(320px,100%), 1fr))',
            gap: '12px',
          }}
        >
          {!relations.length && <p>数据库中暂无表或视图</p>}
          {relations.map((rel) => (
            <div key={rel.name} className="cdx-cat-card" style={{ padding: '12px 14px' }}>
              <div className="cdx-cat-card-top">
                <strong
                  style={{
                    fontSize: '13px',
                    fontFamily: 'var(--bih-font-mono)',
                  }}
                >
                  {rel.name}
                </strong>
                <span className="cdx-cat-badge">
                  {rel.kind} · {rel.row_count !== null ? `${rel.row_count.toLocaleString()} 行` : '—'}
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '4px',
                  marginTop: '6px',
                }}
              >
                {rel.columns.slice(0, 12).map((c) => (
                  <span key={c.name} className="cdx-col-pill">
                    {c.name}: <em>{c.type}</em>
                  </span>
                ))}
                {rel.columns.length > 12 && <span className="cdx-col-pill">+{rel.columns.length - 12} 列</span>}
              </div>
              <div className="pref-actions" style={{ marginTop: '8px' }}>
                <button
                  type="button"
                  className="cdx-btn cdx-btn-sm"
                  onClick={() => {
                    setSample(undefined);
                    setSampleError('');
                    setTable(rel.name);
                  }}
                >
                  预览前 100 行
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {table && (
        <Dialog open title={`${table} · 只读预览`} onClose={() => setTable('')}>
          <small>{filePath} · 最多 100 行</small>
          {sampleError ? (
            <p role="alert">{sampleError}</p>
          ) : sample ? (
            <div className="db-sample">
              <SampleGrid
                title={table}
                columns={sample.columns}
                rows={sample.rows.map((row) => Object.fromEntries(sample.columns.map((c, i) => [c, row[i]])))}
                filename={table + '_preview.csv'}
              />
            </div>
          ) : (
            <small>正在读取…</small>
          )}
        </Dialog>
      )}
    </div>
  );
}
