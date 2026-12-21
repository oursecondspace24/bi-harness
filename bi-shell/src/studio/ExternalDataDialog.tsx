import { Button, Checkbox } from '@crackrammer/prism-design-react';
import { useEffect, useState } from 'react';
import { Dialog, Select } from '../components/ui';
import { IconFolder, IconPlus, IconRefresh } from '../components/Icons';
import { confirmAction, isTauriRuntime, embedded } from '../platform/bridge';
import type { Board } from './Harness';
import { path, request } from './canvasStore';
import './external-data.css';

type Table = {
  table_name: string;
  source_table?: string;
  source_schema?: string;
  sheet_name?: string;
  kind?: string;
};
type Source = {
  source_id: string;
  filename: string;
  path: string;
  tables: Table[];
  connected: boolean;
  available: boolean;
  mode: string;
  size_bytes: number;
  snapshot_bytes: number;
  original_bytes?: number;
  original_available?: boolean;
};
type Status = {
  sources: Source[];
  estimated_bytes: number;
  warning_mb: number;
  revision: string;
  embedded: string[];
  missing: string[];
};
type Picker = { kind: 'add' | 'file' | 'directory'; source?: Source };
const size = (n: number) => (n < 1024 ** 2 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`);
const label = (t: Table) => [t.source_schema, t.source_table || t.sheet_name].filter(Boolean).join('.');
const missingOriginal = (s: Source) => s.mode === 'file' && s.original_available === false;
const extensions = [
  'duckdb',
  'db',
  'sqlite',
  'sqlite3',
  'xlsx',
  'xlsm',
  'csv',
  'tsv',
  'json',
  'jsonl',
  'ndjson',
  'parquet',
];

export function ExternalDataDialog({
  pid,
  board,
  close,
  onUpdated,
}: {
  pid: string;
  board: Board;
  close: () => void;
  onUpdated: () => void;
}) {
  const root = path(pid, board.document_id) + '/external';
  const [status, show] = useState<Status>();
  const [error, fail] = useState('');
  const [busy, work] = useState(false);
  const [picker, pick] = useState<Picker>();
  const [localFiles, showFiles] = useState<string[]>([]);
  useEffect(() => {
    if (!embedded || !picker || picker.kind === 'directory') return;
    const ctrl = new AbortController();
    request<string[]>(path(pid, board.document_id) + '/data-files', 'GET', undefined, ctrl.signal)
      .then(files => { if (!ctrl.signal.aborted) showFiles(files); })
      .catch(e => { if (!ctrl.signal.aborted) fail(String(e)); });
    return () => ctrl.abort();
  }, [pid,board.document_id,picker]);
  const [location, locate] = useState('');
  const [tables, list] = useState<(Table & { selected: boolean })[]>([]);
  const [batch, setBatch] = useState('snapshot');
  const [version, reload] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    request<Status>(root, 'GET', undefined, ctrl.signal)
      .then((s) => {
        if (!ctrl.signal.aborted) show(s);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(String(e));
      });
    return () => ctrl.abort();
  }, [root, version]);
  function choose(p?: Picker) {
    pick(p);
    locate('');
    list([]);
    fail('');
  }
  async function browse() {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const result = await open(
        picker?.kind === 'directory'
          ? { directory: true, multiple: false }
          : { multiple: false, filters: [{ name: '数据文件', extensions }] },
      );
      if (result) {
        locate(result);
        list([]);
        fail('');
      }
    } catch (e) {
      fail(String(e));
    }
  }
  async function run(action: string, data: Record<string, unknown>) {
    if (!status || busy) return;
    work(true);
    fail('');
    try {
      if (action === 'inspect') {
        const result = await request<{ tables: Table[] }>(`${root}/inspect`, 'POST', data);
        list(
          result.tables.map((t) => ({
            ...t,
            selected: result.tables.length === 1,
          })),
        );
      } else {
        const updated = await request<Status>(`${root}/${action}`, 'POST', {
          ...data,
          revision: status.revision,
        });
        show(updated);
        choose();
        onUpdated();
      }
    } catch (e) {
      fail(String(e));
    } finally {
      work(false);
    }
  }
  async function pack(mode: string, source?: Source) {
    if (
      mode === 'file' &&
      !(await confirmAction(
        `将完整原文件和所引用表的快照写入看板。原文件可能包含未使用的表、隐藏工作表或敏感信息。确认导入${source?.filename || '所有原文件'}？`,
      ))
    )
      return;
    void run('pack', {
      mode,
      source_ids: source ? [source.source_id] : undefined,
    });
  }
  function apply() {
    const file = location.trim();
    if (picker?.kind === 'directory') return run('relink', { directory: file });
    if (picker?.kind === 'file') return run('relink', { path: file, source_id: picker.source?.source_id });
    if (!tables.length) return run('inspect', { path: file });
    return run('add', { path: file, tables: tables.filter((t) => t.selected) });
  }
  const sources = status?.sources || [];
  const total = status?.estimated_bytes || 0;
  const large = total >= (status?.warning_mb || 200) * 1024 ** 2;
  const options = (
    <>
      <option value="reference">仅引用</option>
      <option value="snapshot">表快照</option>
      <option value="file">完整原文件</option>
    </>
  );
  const selected = tables.filter((t) => t.selected);
  const title =
    picker?.kind === 'add'
      ? '添加外部数据'
      : picker?.kind === 'file'
        ? `重新连接 ${picker.source?.filename}`
        : picker?.kind === 'directory'
          ? '按目录批量重连'
          : '管理外部数据';
  return (
    <Dialog
      open
      title={title}
      busy={busy}
      onClose={picker ? () => choose() : close}
      footer={
        <>
          {picker ? (
            <>
              <Button preset="secondary" disabled={busy} onClick={() => choose()}>
                返回
              </Button>
              <Button
                preset="primary"
                disabled={
                  busy ||
                  !location.trim() ||
                  (!!tables.length && (!selected.length || selected.some((t) => !t.table_name.trim())))
                }
                onClick={() => void apply()}
              >
                {busy
                  ? '处理中…'
                  : picker.kind !== 'add'
                    ? '重新连接'
                    : tables.length
                      ? `引用 ${selected.length} 张表`
                      : '读取表结构'}
              </Button>
            </>
          ) : (
            <Button preset="primary" disabled={busy} onClick={close}>
              完成
            </Button>
          )}
        </>
      }
    >
      <div className="hs-external">
        {error && (
          <div role="alert" className="bih-error-box">
            {error}{' '}
            <Button
              preset="secondary"
              onClick={() => {
                fail('');
                reload((v) => v + 1);
              }}
            >
              重新读取
            </Button>
          </div>
        )}
        {picker ? (
          <>
            <p>
              {picker.kind === 'directory'
                ? '将用此目录中同名、同格式的文件重连。字段或类型不匹配时保留原有数据。'
                : picker.kind === 'file'
                  ? '重新连接会校验表、字段和数据类型，并刷新依赖的视图。'
                  : '支持 DuckDB、SQLite、Excel、CSV、TSV、JSON、JSONL、NDJSON 和 Parquet。'}
            </p>
            <div className="hs-external-line">
              <input
                className="cdx-input"
                autoFocus
                aria-label="数据路径"
                list={picker.kind !== 'directory' && localFiles.length ? 'project-source-files' : undefined}
                placeholder={picker.kind === 'directory' ? '输入目录路径' : '输入本机或项目内的数据文件路径'}
                value={location}
                disabled={busy}
                onChange={(e) => {
                  locate(e.target.value);
                  list([]);
                }}
              />
              {localFiles.length>0 && <datalist id="project-source-files">{localFiles.map(f=><option value={f} key={f}/>)}</datalist>}
              {isTauriRuntime() && (
                <Button preset="secondary" disabled={busy} onClick={() => void browse()}>
                  <IconFolder /> 浏览…
                </Button>
              )}
            </div>
            {!!tables.length && (
              <>
                <div className="hs-external-line">
                  <label>
                    <Checkbox
                      wrapLabel={false}
                      checked={selected.length === tables.length}
                      onChange={(e) =>
                        list(
                          tables.map((t) => ({
                            ...t,
                            selected: e.target.checked,
                          })),
                        )
                      }
                    />{' '}
                    全选 · {selected.length}/{tables.length}
                  </label>
                  <small>看板内的表名</small>
                </div>
                {tables.map((t, i) => (
                  <div key={i} className="hs-external-line">
                    <label>
                      <Checkbox
                        wrapLabel={false}
                        checked={t.selected}
                        disabled={busy}
                        onChange={(e) =>
                          list(tables.map((v, j) => (i === j ? { ...v, selected: e.target.checked } : v)))
                        }
                      />{' '}
                      {label(t) || '数据表'}
                      {t.kind === 'view' ? ' · 视图' : ''}
                    </label>
                    <input
                      aria-label={`表名 ${label(t) || i + 1}`}
                      className="cdx-input"
                      value={t.table_name}
                      disabled={busy || !t.selected}
                      onChange={(e) => list(tables.map((v, j) => (i === j ? { ...v, table_name: e.target.value } : v)))}
                    />
                  </div>
                ))}
                <small>表名使用英文字母、数字或下划线，不能以数字开头。</small>
              </>
            )}
          </>
        ) : status ? (
          <>
            <p>默认只保存引用，本机保留只读快照。分享前可导入表快照（打包所引用表/工作表的全部行列，不做字段裁剪）或完整原文件，再保存看板。</p>
            <div className="hs-external-line">
              <Button preset="secondary" disabled={busy} onClick={() => choose({ kind: 'add' })}>
                <IconPlus /> 添加数据
              </Button>
              {!!sources.length && (
                <Button preset="secondary" disabled={busy} onClick={() => choose({ kind: 'directory' })}>
                  按目录重连
                </Button>
              )}
            </div>
            {!sources.length && <p className="hs-external-empty">此看板尚未引用外部文件</p>}
            {sources.map((s) => (
              <section key={s.source_id}>
                <div className="hs-external-line">
                  <strong title={s.path || s.filename}>{s.filename}</strong>
                  {missingOriginal(s) ? (
                    <b>原文件副本缺失</b>
                  ) : (
                    <small>{s.connected ? '已连接' : s.available ? '使用本地快照' : '待重连'}</small>
                  )}
                </div>
                <small>
                  {s.tables.map((t) => (label(t) ? `${label(t)} → ${t.table_name}` : t.table_name)).join('、')}
                </small>
                <div className="hs-external-line">
                  <Select
                    aria-label={`${s.filename} 打包方式`}
                    disabled={busy}
                    value={s.mode}
                    onChange={(e) => void pack(e.target.value, s)}
                  >
                    {options}
                  </Select>
                  <Button
                    preset="secondary"
                    disabled={busy || !s.connected}
                    onClick={() => void run('refresh', { source_ids: [s.source_id] })}
                  >
                    <IconRefresh /> 刷新
                  </Button>
                  <Button preset="secondary" disabled={busy} onClick={() => choose({ kind: 'file', source: s })}>
                    重连
                  </Button>
                </div>
                {missingOriginal(s) ? (
                  <div className="hs-external-line" role="alert">
                    <span>无法打包完整原文件。请{s.connected ? '刷新或重连' : '重连'}源文件。</span>
                    {s.available && (
                      <Button preset="secondary" disabled={busy} onClick={() => void pack('snapshot', s)}>
                        改用表快照
                      </Button>
                    )}
                  </div>
                ) : (
                  <small>
                    {s.mode === 'reference'
                      ? '仅保存文件名和表结构'
                      : s.tables.some((t) => !status.embedded.includes(t.table_name))
                        ? '追加表需要一并导入其他来源，才能离线查看'
                        : `表快照 ${size(s.snapshot_bytes)}`}
                    {s.mode === 'file' && s.original_bytes != null && ` · 原文件 ${size(s.original_bytes)}`}
                  </small>
                )}
              </section>
            ))}
            {!!sources.length && (
              <div className="hs-external-line">
                <Select
                  aria-label="全部数据打包方式"
                  disabled={busy}
                  value={batch}
                  onChange={(e) => setBatch(e.target.value)}
                >
                  {options}
                </Select>
                <Button preset="secondary" disabled={busy} onClick={() => void pack(batch)}>
                  {batch === 'reference' ? '全部改为仅引用' : '全部导入看板'}
                </Button>
              </div>
            )}
            <div className="hs-external-line">
              <strong>预计打包大小{sources.some(missingOriginal) && '（不含缺失副本）'}</strong>
              <b>{size(total)}</b>
            </div>
            {large && (
              <p role="status">
                {total >= 4 * 1024 ** 3
                  ? '超过 4 GiB 上限，请减少导入数据。'
                  : `超过 ${status.warning_mb} MB 提醒值，建议改用表快照或仅引用。`}
              </p>
            )}
            <small>
              估算包含运行时和已导入的数据，以保存后的文件大小为准。改回「仅引用」可移除内嵌数据，保留本机缓存。
            </small>
          </>
        ) : (
          !error && <p>正在读取外部数据…</p>
        )}
      </div>
    </Dialog>
  );
}
