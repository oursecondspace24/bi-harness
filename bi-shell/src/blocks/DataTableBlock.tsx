import { useId, useMemo, useState } from 'react';
import type { WidgetQueryResult, WidgetSpec } from '../types';
import { downloadRowsAsCsv, formatValue } from '../runtime/format';

interface TableColDef {
  field: string;
  label: string;
  format?: 'text' | 'number' | 'currency' | 'percent' | 'date' | 'badge';
  align?: 'left' | 'right' | 'center';
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function DataTableBlock({ widget, data }: { widget: WidgetSpec; data?: WidgetQueryResult }) {
  const captionId = useId();
  const rows = useMemo(
    () => data?.rows ?? (widget.query ? [] : (widget.rows as Array<Record<string, unknown>>) || []),
    [data?.rows, widget.rows, widget.query],
  );

  const columns: TableColDef[] = useMemo(() => {
    const explicit = (widget.columns as TableColDef[]) || [];
    if (explicit.length > 0) return explicit;
    const keys = data?.columns || (rows[0] ? Object.keys(rows[0]) : []);
    return keys.map((k) => ({ field: k, label: k, format: 'text' }));
  }, [widget.columns, data?.columns, rows]);

  const [search, setSearch] = useState('');
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'ascending' | 'descending'>('ascending');
  const [statusMsg, setStatusMsg] = useState('');
  const [page, setPage] = useState(0);
  const pageSize = Number(widget.page_size || 12);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      columns.some((c) =>
        String(r[c.field] ?? '')
          .toLowerCase()
          .includes(q),
      ),
    );
  }, [rows, columns, search]);

  const sorted = useMemo(() => {
    if (!sortCol) return filtered;
    const colDef = columns.find((c) => c.field === sortCol);
    const isNumeric = colDef?.format === 'number' || colDef?.format === 'currency' || colDef?.format === 'percent';
    const factor = sortDir === 'ascending' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const av = a[sortCol];
      const bv = b[sortCol];
      if (isNumeric || (typeof av === 'number' && typeof bv === 'number')) {
        return factor * ((Number(av) || 0) - (Number(bv) || 0));
      }
      return factor * collator.compare(String(av ?? ''), String(bv ?? ''));
    });
  }, [filtered, sortCol, sortDir, columns]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = sorted.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const handleSort = (col: TableColDef) => {
    const nextDir: 'ascending' | 'descending' =
      sortCol === col.field && sortDir === 'ascending' ? 'descending' : 'ascending';
    setSortCol(col.field);
    setSortDir(nextDir);
    setPage(0);
    setStatusMsg(`已按 ${col.label} ${nextDir === 'ascending' ? '升序' : '降序'} 排列，共 ${filtered.length} 行`);
  };

  const isNavy = widget.variant === 'navy';
  const hideCaption = Boolean(widget.hide_caption);
  const showSearch = widget.searchable !== false;
  const hasDownload = Boolean(widget.download_filename);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      {(showSearch || hasDownload || totalPages > 1) && (
        <div className="bih-table-toolbar">
          {showSearch ? (
            <input
              type="search"
              className="bih-input"
              placeholder="搜索表格内容..."
              aria-label={`搜索 ${widget.title}`}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(0);
              }}
              style={{ maxWidth: '240px' }}
            />
          ) : hasDownload ? (
            <button
              type="button"
              className="bih-dlb"
              disabled={sorted.length === 0}
              onClick={() =>
                downloadRowsAsCsv(
                  String(widget.download_filename),
                  columns.map((c) => c.field),
                  sorted,
                )
              }
            >
              下载明细
            </button>
          ) : (
            <span />
          )}
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', marginLeft: 'auto' }}>
            <span style={{ fontSize: '12px', color: 'var(--bih-text-muted)' }} className="tabular">
              共 {sorted.length} 行{totalPages > 1 ? ` · 第 ${safePage + 1} / ${totalPages} 页` : ''}
            </span>
            {showSearch && hasDownload && (
              <button
                type="button"
                className="bih-dlb"
                disabled={sorted.length === 0}
                onClick={() =>
                  downloadRowsAsCsv(
                    String(widget.download_filename),
                    columns.map((c) => c.field),
                    sorted,
                  )
                }
              >
                下载明细
              </button>
            )}
          </div>
        </div>
      )}

      {/* Visually-hidden status announcement for accessible sort feedback */}
      <div role="status" className="sr-only">
        {statusMsg}
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby={hideCaption ? undefined : captionId}
        aria-label={hideCaption ? widget.title : undefined}
        className={`bih-table-wrap ${isNavy ? 'bih-table-wrap-navy' : ''}`.trim()}
      >
        <table className={`bih-table ${isNavy ? 'bih-table-navy' : ''}`.trim()}>
          {!hideCaption && <caption id={captionId}>{widget.title}</caption>}
          <thead>
            <tr>
              {columns.map((col) => {
                const isSorted = sortCol === col.field;
                const isNum = col.format === 'number' || col.format === 'currency' || col.format === 'percent';
                return (
                  <th
                    key={col.field}
                    scope="col"
                    data-type={isNum ? 'number' : 'text'}
                    aria-sort={isSorted ? sortDir : undefined}
                  >
                    <button type="button" className="bih-sort-btn" onClick={() => handleSort(col)}>
                      <span>{col.label}</span>
                      <span className="bih-sort-icon" aria-hidden="true">
                        {isSorted ? (sortDir === 'ascending' ? '▲' : '▼') : '⇅'}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {pageRows.length === 0 ? (
              <tr>
                <td
                  colSpan={Math.max(1, columns.length)}
                  style={{ textAlign: 'center', color: 'var(--bih-text-muted)', padding: '20px' }}
                >
                  暂无匹配数据
                </td>
              </tr>
            ) : (
              pageRows.map((row, rIdx) => {
                const isAlert = typeof row.root_cause === 'string' && row.root_cause !== 'MATCHED';
                return (
                  <tr key={rIdx} className={isAlert ? 'row-alert' : undefined}>
                    {columns.map((col) => {
                      const val = row[col.field];
                      const isNum = col.format === 'number' || col.format === 'currency' || col.format === 'percent';
                      const align = col.align || (isNum ? 'right' : 'left');
                      return (
                        <td
                          key={col.field}
                          style={{ textAlign: align }}
                          className={isNum ? 'tabular' : undefined}
                          data-value={val !== null && val !== undefined ? String(val) : ''}
                        >
                          {col.format === 'badge' ? (
                            <span className="bih-pill bih-pill-neutral">{String(val ?? '—')}</span>
                          ) : (
                            formatValue(val, col.format || 'text')
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
          <button
            type="button"
            className="bih-btn"
            disabled={safePage === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            上一页
          </button>
          <button
            type="button"
            className="bih-btn"
            disabled={safePage >= totalPages - 1}
            onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
          >
            下一页
          </button>
        </div>
      )}
    </div>
  );
}
