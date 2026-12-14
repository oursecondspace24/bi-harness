import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../platform/bridge';
import { downloadRowsAsCsv } from '../runtime/format';
import { path } from './canvasStore';
import { Select } from '../components/ui';
import { IconTable } from '../components/Icons';

interface PreviewSchemaCol {
  name: string;
  type: string;
  null_count: number;
  null_rate: number;
}

interface DataPreviewPayload {
  path: string;
  name: string;
  ext: string;
  sheets: string[];
  active_sheet: string | null;
  row_count: number;
  columns: string[];
  schema: PreviewSchemaCol[];
  rows: Array<Record<string, unknown>>;
}

interface DataFilePreviewTabProps {
  projectId: string;
  ensureDocument?: () => Promise<string>;
  filePath: string;
  onMaterialized: () => void;
  onOpenSqlForFile: (sql: string, suggestedTitle: string) => void;
}

export function DataFilePreviewTab({
  projectId,
  ensureDocument,
  filePath,
  onMaterialized,
  onOpenSqlForFile,
}: DataFilePreviewTabProps) {
  const [data, setData] = useState<DataPreviewPayload | null>(null);
  const [sheet, setSheet] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tableName, setTableName] = useState('');
  const [ingesting, setIngesting] = useState(false);
  const [ingestMsg, setIngestMsg] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const loadPreview = async (targetSheet: string | null) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const r = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files/preview-data`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, sheet: targetSheet, limit: 120 }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d: DataPreviewPayload = await r.json();
      if (seq !== loadSeq.current) return;
      setData(d);
      setSheet(d.active_sheet);
      const baseSlug = d.name
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .toLowerCase();
      setTableName(`raw_${baseSlug || 'data'}`);
    } catch (e) {
      if (seq === loadSeq.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    setIngestMsg(null);
    void loadPreview(null);
    return () => {
      loadSeq.current++;
    };
  }, [projectId, filePath]);

  const handleMaterialize = async () => {
    if (!tableName.trim() || ingesting) return;
    setIngesting(true);
    setIngestMsg(null);
    try {
      const documentId = await ensureDocument?.();
      if (ensureDocument && !documentId) return;
      const r = await apiFetch(`${path(projectId, documentId)}/files/ingest-to-db`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: filePath,
          table_name: tableName.trim(),
          sheet: sheet,
          mode: 'replace',
        }),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.message || JSON.stringify(d));
      setIngestMsg(`已导入 ${tableName.trim()}${d.row_count != null ? `（${d.row_count} 行）` : ''}`);
      onMaterialized();
    } catch (e) {
      setIngestMsg(`入库失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setIngesting(false);
    }
  };

  const handleQuickSql = () => {
    const ext = filePath.split('.').pop()?.toLowerCase() || 'csv';
    const esc = filePath.replace(/'/g, "''");
    const sql =
      ext === 'parquet'
        ? `-- 零拷贝直查当前目录 Parquet 文件\nSELECT * FROM read_parquet('${esc}') LIMIT 100;`
        : ext === 'json' || ext === 'jsonl' || ext === 'ndjson'
          ? `-- 零拷贝直查 JSON\nSELECT * FROM read_json_auto('${esc}') LIMIT 100;`
          : `-- 零拷贝直查当前目录 CSV 文件\nSELECT * FROM read_csv_auto('${esc}') LIMIT 100;`;
    onOpenSqlForFile(
      sql,
      `query_${
        filePath
          .split('/')
          .pop()
          ?.replace(/\.[^.]+$/, '') || 'data'
      }.sql`,
    );
  };

  if (loading) {
    return (
      <div className="ide-tab-pad">
        正在零拷贝读取 <code>{filePath}</code>...
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="ide-tab-pad">
        <div className="bih-error-box">
          无法预览 {filePath}：{error || '未知错误'}
        </div>
      </div>
    );
  }

  return (
    <div className="ide-tab-pad" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div className="ide-data-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <IconTable />
          <strong>{data.path}</strong>
          <span className="bih-pill bih-pill-neutral tabular">共 {data.row_count.toLocaleString('zh-CN')} 行</span>
          <span className="bih-pill bih-pill-neutral tabular">{data.columns.length} 列</span>
          {data.sheets.length > 1 && (
            <Select
              aria-label="工作表"
              disabled={ingesting}
              value={sheet || ''}
              onChange={(e) => {
                setIngestMsg(null);
                void loadPreview(e.target.value);
              }}
            >
              {data.sheets.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </Select>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {data.ext !== '.xlsx' && data.ext !== '.xls' && (
            <button type="button" className="bih-btn" onClick={handleQuickSql}>
              SQL 零拷贝直查 →
            </button>
          )}
          <input
            type="text"
            className="bih-input"
            style={{ width: '150px', fontSize: '12px', padding: '5px 8px', fontFamily: 'var(--bih-font-mono)' }}
            value={tableName}
            disabled={ingesting}
            onChange={(e) => setTableName(e.target.value)}
            placeholder="目标 DuckDB 表名"
          />
          <button
            type="button"
            className="bih-btn bih-btn-primary"
            disabled={ingesting || !tableName.trim()}
            onClick={() => void handleMaterialize()}
          >
            {ingesting ? '导入中…' : ensureDocument ? '导入看板' : '物化建表入库'}
          </button>
          <button
            type="button"
            className="bih-btn"
            onClick={() => downloadRowsAsCsv(`${data.name}_preview.csv`, data.columns, data.rows)}
          >
            导出 CSV
          </button>
        </div>
      </div>

      {ingestMsg && (
        <div
          style={{
            padding: '8px 12px',
            borderRadius: '8px',
            background: 'var(--bih-accent-soft)',
            color: 'var(--bih-accent)',
            fontSize: '12.5px',
          }}
        >
          {ingestMsg}
        </div>
      )}

      {/* Field Profile Strip */}
      <div className="ide-schema-strip">
        {data.schema.map((col) => (
          <div key={col.name} className="ide-schema-chip">
            <div style={{ fontWeight: 700, fontSize: '12px' }}>{col.name}</div>
            <div
              style={{
                fontSize: '11px',
                color: 'var(--bih-text-muted)',
                display: 'flex',
                justifyContent: 'space-between',
                gap: '8px',
              }}
            >
              <span>{col.type}</span>
              <span className="tabular" style={{ color: col.null_rate > 20 ? 'var(--bih-negative)' : undefined }}>
                空 {col.null_rate}%
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* Data Grid */}
      <div className="ide-table-wrap">
        <table className="bih-table">
          <thead>
            <tr>
              <th style={{ width: '44px' }}>#</th>
              {data.columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row, idx) => (
              <tr key={idx}>
                <td className="tabular" style={{ color: 'var(--bih-text-muted)' }}>
                  {idx + 1}
                </td>
                {data.columns.map((c) => (
                  <td key={c} className="tabular">
                    {row[c] === null || row[c] === undefined ? (
                      <span style={{ opacity: 0.45 }}>NULL</span>
                    ) : (
                      String(row[c])
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
