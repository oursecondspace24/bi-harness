import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DataGrid, type GridColumn } from '@crackrammer/prism-design-grid';
import '@crackrammer/prism-design-grid/styles.css';
import { downloadRowsAsCsv } from '../runtime/format';

type Row = Record<string, unknown>;
type Entry = { index: number; row: Row };
const display = (v: unknown) => (v == null ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const rowKey = (entry: Entry) => entry.index;
const collator = new Intl.Collator('zh-CN', { numeric: true });

export function SampleGrid({
  columns,
  rows,
  title,
  filename,
}: {
  columns: string[];
  rows: Row[];
  title: string;
  filename: string;
}) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('');
  const [desc, setDesc] = useState(false);
  const [cell, setCell] = useState<{ entry: Entry; col: number }>();
  const [message, setMessage] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(300);
  useLayoutEffect(() => {
    const node = host.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([box]) => {
      if (box.contentRect.height > 0) setHeight(Math.floor(box.contentRect.height));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const fields = useMemo<GridColumn<Entry>[]>(
    () =>
      columns.map((name, i) => ({
        key: String(i),
        title: name,
        width: name.length > 10 ? Math.min(320, name.length * 13 + 25) : undefined,
        value: ({ row }) => display(row[name]),
        render: ({ row }) => {
          const value = row[name];
          const text = display(value);
          return (
            <span
              title={text}
              className={value == null ? 'sample-null' : typeof value === 'number' ? 'sample-number' : ''}
            >
              {text}
            </span>
          );
        },
      })),
    [columns],
  );

  const shown = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    const data = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => !q || columns.some((name) => display(row[name]).toLocaleLowerCase().includes(q)));
    if (sort)
      data.sort((a, b) => {
        const x = a.row[sort],
          y = b.row[sort];
        if (x == null || y == null) return Number(x == null) - Number(y == null);
        const diff = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(display(x), display(y));
        return desc ? -diff : diff;
      });
    return data;
  }, [columns, rows, search, sort, desc]);

  const selected =
    cell && shown.some((e) => e.row === cell.entry.row && e.index === cell.entry.index) ? cell : undefined;
  async function copy() {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(display(selected.entry.row[columns[selected.col]]));
      setMessage('已复制');
    } catch {
      setMessage('复制失败，请检查剪贴板权限');
    }
  }
  return (
    <div className="sample-grid">
      <div className="sample-tools">
        <input
          type="search"
          className="bih-input"
          aria-label="筛选当前样本"
          placeholder="搜索当前样本"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setCell(undefined);
            setMessage('');
          }}
        />
        <select
          className="bih-input"
          aria-label="样本排序字段"
          value={sort}
          onChange={(e) => {
            setSort(e.target.value);
            setDesc(false);
          }}
        >
          <option value="">原始顺序</option>
          {columns.map((name, i) => (
            <option key={i} value={name}>
              {name}
            </option>
          ))}
        </select>
        {sort && (
          <button type="button" className="bih-btn" onClick={() => setDesc(!desc)}>
            {desc ? '↓ 降序' : '↑ 升序'}
          </button>
        )}
        <small role="status">
          {shown.length} / {rows.length} 行
        </small>
        <button
          type="button"
          className="bih-btn sample-export"
          disabled={!shown.length}
          onClick={() =>
            downloadRowsAsCsv(
              filename,
              columns,
              shown.map((entry) => entry.row),
            )
          }
        >
          导出当前 CSV
        </button>
      </div>
      <div className="sample-viewport" ref={host}>
        {!!fields.length && !!shown.length ? (
          <DataGrid
            aria-label={title}
            height={height}
            rowHeight={35}
            columns={fields}
            rows={shown}
            rowKey={rowKey}
            onSelect={(entry, col) => {
              setCell({ entry, col });
              setMessage('');
            }}
            isSelected={(entry, col) => selected?.entry.index === entry.index && selected.col === col}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && selected) {
                e.preventDefault();
                void copy();
              }
            }}
          />
        ) : (
          <div className="st-empty">{rows.length ? '没有匹配的行' : '暂无数据'}</div>
        )}
      </div>
      <div className="sample-detail">
        {selected ? (
          <>
            <strong>{columns[selected.col]}</strong>
            <code>{display(selected.entry.row[columns[selected.col]])}</code>
            <button className="bih-btn" type="button" onClick={() => void copy()}>
              复制单元格
            </button>
            <small role="status">{message}</small>
          </>
        ) : (
          <small>选择单元格查看完整内容 · 方向键移动 · Ctrl / ⌘ C 复制</small>
        )}
      </div>
    </div>
  );
}
