import { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../platform/bridge';
import { SampleGrid } from './SampleGrid';
import { path } from './canvasStore';
import { Select } from '../components/ui';
import { IconTable } from '../components/Icons';

interface PreviewSchemaCol {
  name: string;
  type: string;
}

interface DataPreviewPayload {
  path: string;
  name: string;
  filename?: string;
  total_rows?: number;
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
        body: JSON.stringify({
          path: filePath,
          sheet: targetSheet,
          limit: 120,
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d: DataPreviewPayload = await r.json();
      if (seq !== loadSeq.current) return;
      if (!Array.isArray(d.columns) || !Array.isArray(d.rows)) throw new Error('预览数据格式错误');
      d.name ||= d.filename || filePath.split('/').pop() || 'data';
      d.sheets ??= [];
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
          mode: ensureDocument ? 'create' : 'replace',
        }),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.message || d.detail || d.error?.message || JSON.stringify(d));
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

  const [mode, setMode] = useState<'data' | 'schema'>('data');
  const schema = useMemo(
    () =>
      data?.columns.map((name, i) => {
        const count = data.rows.reduce((sum, row) => sum + Number(row[name] == null), 0);
        const type = data.schema?.[i];
        return {
          字段: name,
          类型: (type?.name === name ? type : data.schema?.find((col) => col.name === name))?.type || '未知',
          样本空值: count,
          样本空值率: data.rows.length ? ((count * 100) / data.rows.length).toFixed(1) + '%' : '—',
        };
      }) ?? [],
    [data],
  );
  if (loading)
    return (
      <div role="status" className="st-empty">
        正在读取 {filePath}…
      </div>
    );
  if (error || !data)
    return (
      <div className="ide-tab-pad">
        <p role="alert" className="bih-error-box">
          无法预览 {filePath} · {error}
        </p>
        <button type="button" className="bih-btn" onClick={() => void loadPreview(null)}>
          重新读取
        </button>
      </div>
    );

  const validName = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName.trim());
  return (
    <section className="ide-tab-pad data-preview">
      <header className="sample-tools">
        <IconTable />
        <strong title={filePath}>{data.name}</strong>
        <span className="cdx-cat-badge">
          共 {(data.total_rows ?? data.row_count).toLocaleString('zh-CN')} 行 · {data.columns.length} 列
        </span>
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
        {/.(csv|tsv|parquet|json|jsonl|ndjson)$/i.test(filePath) && (
          <button type="button" className="bih-btn sample-export" onClick={handleQuickSql}>
            SQL 直查 →
          </button>
        )}
      </header>
      <div className="sample-tools">
        <div className="ide-view-toggle" role="group" aria-label="数据视图">
          <button type="button" className="bih-btn" aria-pressed={mode === 'data'} onClick={() => setMode('data')}>
            数据预览
          </button>
          <button type="button" className="bih-btn" aria-pressed={mode === 'schema'} onClick={() => setMode('schema')}>
            字段概览
          </button>
        </div>
        <small>取前 {data.rows.length} 行作为样本</small>
      </div>
      {mode === 'data' ? (
        <SampleGrid
          key="data"
          title="文件数据样本"
          columns={data.columns}
          rows={data.rows}
          filename={data.name + '_preview.csv'}
        />
      ) : (
        <SampleGrid
          key="schema"
          title="字段概览"
          columns={['字段', '类型', '样本空值', '样本空值率']}
          rows={schema}
          filename={data.name + '_schema.csv'}
        />
      )}
      <div className="sample-import">
        <div className="sample-tools">
          <label>
            目标表名{' '}
            <input
              type="text"
              className="bih-input"
              value={tableName}
              disabled={ingesting}
              aria-invalid={!validName}
              onChange={(e) => {
                setTableName(e.target.value);
                setIngestMsg(null);
              }}
            />
          </label>
          <button
            type="button"
            className="bih-btn bih-btn-primary"
            disabled={ingesting || !validName}
            onClick={() => void handleMaterialize()}
          >
            {ingesting ? '导入中…' : ensureDocument ? '导入看板' : '物化建表入库'}
          </button>
          <small role="status">
            {ingestMsg ||
              (!validName ? '请以英文字母或下划线开头，仅使用字母、数字和下划线' : '导入完整数据，保留同名表')}
          </small>
        </div>
      </div>
    </section>
  );
}
