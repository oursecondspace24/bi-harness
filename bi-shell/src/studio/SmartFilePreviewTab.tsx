import { useEffect, useState } from 'react';
import { apiFetch, apiUrl } from '../platform/bridge';
import { IconDatabase, IconGlobe } from '../components/Icons';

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
  onOpenSqlForTable?: (sql: string, suggestedName: string) => void;
}

export function SmartFilePreviewTab({ projectId, filePath, kind, onOpenSqlForTable }: SmartFilePreviewTabProps) {
  const [loading, setLoading] = useState(kind === 'db');
  const [relations, setRelations] = useState<DbRelation[]>([]);
  const [fileSize, setFileSize] = useState<number>(0);
  const [err, setErr] = useState<string | null>(null);
  const [embedHtml, setEmbedHtml] = useState(false);

  useEffect(() => {
    if (kind !== 'db') return;
    let cancelled = false;
    setLoading(true);
    setErr(null);
    void (async () => {
      try {
        const r = await apiFetch(
          `/api/projects/${encodeURIComponent(projectId)}/files/inspect-db?path=${encodeURIComponent(filePath)}`,
        );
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
    const rawUrl = apiUrl(`/api/projects/${encodeURIComponent(projectId)}/files/raw?path=${encodeURIComponent(filePath)}`);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div className="cdx-smart-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <IconGlobe size={15} />
            <code style={{ fontWeight: 600, fontSize: '12.5px' }}>{filePath}</code>
            <span className="cdx-cat-badge">HTML 导出报告（智能预览，避免编辑器卡顿）</span>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => setEmbedHtml((v) => !v)}>
              {embedHtml ? '关闭内嵌预览' : '在当前标签页预览'}
            </button>
            <a href={rawUrl} target="_blank" rel="noopener noreferrer" className="cdx-btn cdx-btn-dark cdx-btn-sm" style={{ textDecoration: 'none' }}>
              新标签页打开 ↗
            </a>
          </div>
        </div>
        {embedHtml ? (
          <iframe
            title={filePath}
            src={rawUrl}
            style={{ flex: 1, width: '100%', border: 0, background: '#ffffff' }}
          />
        ) : (
          <div style={{ padding: '40px 24px', textAlign: 'center', color: '#6b7280', fontSize: '13px' }}>
            已识别为导出的 HTML 单文件报告（可能包含大型内联 DuckDB-WASM 资产，因此跳过文本编辑器渲染）。
            <div style={{ marginTop: '14px', display: 'flex', justifyContent: 'center', gap: '10px' }}>
              <button type="button" className="cdx-btn" onClick={() => setEmbedHtml(true)}>
                立即在当前标签页内预览
              </button>
              <a href={rawUrl} target="_blank" rel="noopener noreferrer" className="cdx-btn cdx-btn-dark" style={{ textDecoration: 'none' }}>
                新标签页全屏打开 ↗
              </a>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div className="cdx-smart-bar" style={{ borderRadius: '10px', border: '1px solid #e5e7eb' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <IconDatabase size={16} />
          <code style={{ fontWeight: 600, fontSize: '13px' }}>{filePath}</code>
          <span className="cdx-cat-badge">DuckDB 二进制数据库 · 只读结构视图</span>
          {fileSize > 0 && (
            <span style={{ fontSize: '12px', color: '#6b7280' }}>
              {(fileSize / (1024 * 1024)).toFixed(2)} MB · {relations.length} 张表/视图
            </span>
          )}
        </div>
      </div>

      {loading && <div style={{ fontSize: '13px', color: '#6b7280' }}>正在只读解析 DuckDB Schema...</div>}
      {err && <div style={{ fontSize: '13px', color: '#dc2626' }}>读取数据库结构失败：{err}</div>}

      {!loading && !err && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '12px' }}>
          {relations.map((rel) => (
            <div key={rel.name} className="cdx-cat-card" style={{ padding: '12px 14px' }}>
              <div className="cdx-cat-card-top">
                <strong style={{ fontSize: '13px', fontFamily: 'var(--bih-font-mono)' }}>{rel.name}</strong>
                <span className="cdx-cat-badge">
                  {rel.kind} · {rel.row_count !== null ? `${rel.row_count.toLocaleString()} 行` : '—'}
                </span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '6px' }}>
                {rel.columns.slice(0, 12).map((c) => (
                  <span key={c.name} className="cdx-col-pill">
                    {c.name}: <em>{c.type}</em>
                  </span>
                ))}
                {rel.columns.length > 12 && <span className="cdx-col-pill">+{rel.columns.length - 12} 列</span>}
              </div>
              {onOpenSqlForTable && (
                <div style={{ marginTop: '8px', display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-sm"
                    onClick={() =>
                      onOpenSqlForTable(
                        `-- 预览 ${rel.name} 前 100 行\nSELECT * FROM "${rel.name}" LIMIT 100;\n`,
                        `query_${rel.name}.sql`,
                      )
                    }
                  >
                    SQL 查询前 100 行 →
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
