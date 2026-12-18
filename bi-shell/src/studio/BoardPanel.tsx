import { useEffect, useState } from 'react';
import { IconClose, IconCode, IconFolder, IconLayoutGrid, IconPlus, IconRefresh, IconTable } from '../components/Icons';
import { Dialog } from '../components/ui';
import type { Board } from './Harness';
import { ExternalDataDialog } from './ExternalDataDialog';
import { path, request } from './canvasStore';

interface BoardActions {
  boards: Board[];
  current?: Board;
  create: () => void;
  open: () => void;
  change: (id: string) => void;
}

export function BoardPanel({ boards, current, create, open, change }: BoardActions) {
  return (
    <section className="hs-resources" aria-label="项目看板">
      <div className="hs-section-head">
        <b>看板</b>
        <button className="hs-icon" title="打开看板" onClick={open}>
          <IconFolder size={17} />
        </button>
        <button className="hs-icon" title="新建看板" onClick={create}>
          <IconPlus size={18} />
        </button>
      </div>
      {boards.length === 0 ? (
        <BlankBoard create={create} open={open} />
      ) : (
        boards.map((d) => {
          const selected = current?.document_id === d.document_id;
          return (
            <div key={d.document_id} className="hs-line hs-board-row" data-selected={selected}>
              <button
                title={d.path || d.title}
                className="hs-row-main"
                onClick={() => change(d.document_id)}
                aria-pressed={selected}
              >
                <IconLayoutGrid size={17} />
                <span>
                  {d.title}
                  {d.dirty ? ' •' : ''}
                  <small>
                    {d.path?.split(/[/\\]/).pop() || `${d.title}.bihx`} · {d.datasets.length} 个数据集
                  </small>
                </span>
              </button>
              {selected && (
                <button className="hs-icon" title="解除绑定" onClick={() => change('')}>
                  <IconClose />
                </button>
              )}
            </div>
          );
        })
      )}
      {boards.length > 0 && (
        <p className="hs-help">选择看板与当前聊天绑定。关闭预览仍可继续编辑，保存为 .bihx 后可独立打开。</p>
      )}
    </section>
  );
}
export function BlankBoard({ create, open }: Pick<BoardActions, 'create' | 'open'>) {
  return (
    <div className="hs-blank">
      <IconLayoutGrid size={27} />
      <h3>未打开文件或看板</h3>
      <p>在右侧文件树点击 .bihx / Markdown / SQL / CSV 文件，或新建一个 .bihx 看板。</p>
      <div>
        <button className="cdx-btn cdx-btn-dark" onClick={create}>
          新建看板
        </button>
        <button className="cdx-btn" onClick={open}>
          打开 .bihx…
        </button>
      </div>
    </div>
  );
}

type ViewSpec = { view: string; sql_text: string; dependencies: string[] };
type Model = Board & {
  relations: { name: string; kind: string; columns: { name: string; type: string }[] }[];
  views: ViewSpec[];
};
interface DataProps {
  pid: string;
  board?: Board;
  openBoards: () => void;
  explore: () => void;
  files: () => void;
  onQuery: (sql: string, name: string) => void;
  onUpdated: () => void;
}
function ViewEditor({
  root,
  model,
  initial,
  close,
  saved,
}: {
  root: string;
  model: Model;
  initial: ViewSpec;
  close: () => void;
  saved: (model: Model) => void;
}) {
  const [name, setName] = useState(initial.view),
    [sql, setSQL] = useState(initial.sql_text);
  // Keep the edit's base revision even when a live refresh arrives in the background.
  const [base] = useState(model.revision);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    setError('');
    try {
      saved(
        await request<Model>(root + '/views', 'POST', { view_name: name.trim(), sql_text: sql.trim(), revision: base }),
      );
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      title={initial.view ? '编辑 SQL 视图' : '新建 SQL 视图'}
      busy={busy}
      onClose={close}
      footer={
        <>
          <button disabled={busy} className="cdx-btn" onClick={close}>
            取消
          </button>
          <button
            disabled={busy || !sql.trim() || !name.trim()}
            className="cdx-btn cdx-btn-dark"
            onClick={() => void save()}
          >
            {busy ? '验证中…' : '验证并保存'}
          </button>
        </>
      }
    >
      <div className="hs-fields">
        <label>
          视图名称
          <input
            className="cdx-input"
            autoFocus
            disabled={!!initial.view}
            value={name}
            placeholder="例如 sales_summary"
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          SQL 查询
          <textarea
            className="cdx-textarea"
            spellCheck={false}
            rows={9}
            value={sql}
            onChange={(e) => setSQL(e.target.value)}
          />
        </label>
        <small>当前看板可用的数据集：{model.relations.map((r) => r.name).join('、') || '暂无'}</small>
        {error && (
          <div className="bih-error-box" role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}
export function DataPanel({ pid, board, openBoards, files, explore, onQuery, onUpdated }: DataProps) {
  const [model, show] = useState<Model>(),
    [error, setError] = useState(''),
    [counter, reload] = useState(0);
  const [view, edit] = useState<ViewSpec>();
  const [external, manage] = useState(false);
  const root = path(pid, board?.document_id);
  const revision = board?.revision;
  useEffect(() => {
    if (!revision) return;
    const ctrl = new AbortController();
    setError('');
    request<Model>(root + '/model', 'GET', undefined, ctrl.signal)
      .then((d) => {
        if (!ctrl.signal.aborted) show(d);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(String(e));
      });
    return () => ctrl.abort();
  }, [root, revision, counter]);
  if (!board)
    return (
      <div className="hs-blank">
        <IconTable size={26} />
        <h3>数据跟随看板</h3>
        <p>选择看板查看数据集与 SQL 视图，或导入数据，自动创建一张草稿。</p>
        <div>
          <button className="cdx-btn" onClick={openBoards}>
            选择看板
          </button>
          <button className="cdx-btn cdx-btn-dark" onClick={files}>
            从文件导入
          </button>
        </div>
      </div>
    );
  const emptyView = {
    view: '',
    sql_text: model?.relations.length ? `SELECT * FROM "${model.relations[0].name}"` : 'SELECT 1 AS value',
    dependencies: [],
  };
  return (
    <section className="hs-resources" aria-label="数据与视图">
      <div className="hs-section-head">
        <b title={board.title}>{board.title}</b>
        <button className="hs-icon" title="刷新数据结构" onClick={() => reload(counter + 1)}>
          <IconRefresh />
        </button>
      </div>
      <div className="hs-data-actions">
        <button className="cdx-btn" onClick={files}>
          从文件导入
        </button>
        <button className="cdx-btn" onClick={explore}>
          数据探查
        </button>
      </div>
      <button className="cdx-btn" onClick={() => manage(true)}>
        管理外部数据
        {board.missing?.length ? ` · ${board.missing.length} 张待重连` : ''}
      </button>
      {external && (
        <ExternalDataDialog
          key={board.document_id}
          pid={pid}
          board={board}
          close={() => manage(false)}
          onUpdated={() => {
            reload((v) => v + 1);
            onUpdated();
          }}
        />
      )}
      {error ? (
        <div className="bih-error-box" role="alert">
          {error}
        </div>
      ) : !model ? (
        <p className="hs-help">正在读取看板…</p>
      ) : (
        <>
          <div className="hs-section-head">
            <b>数据集 · {model.relations.length}</b>
          </div>
          {model.relations.length === 0 && (
            <p className="hs-help">在「管理外部数据」中选择数据库、Excel 或其他文件，引用其中的表。</p>
          )}
          {model.relations.map((r) => (
            <details className="hs-relation" key={r.name}>
              <summary>
                <IconTable />
                <span>{r.name}</span>
                <small>
                  {model.frozen?.includes(r.name) ? '冻结快照' : r.kind.toLowerCase() === 'view' ? '视图' : '表'}
                  {model.missing?.includes(r.name) ? ' · 待重连' : ''}
                </small>
              </summary>
              {r.columns.map((c) => (
                <div key={c.name}>
                  <code>{c.name}</code>
                  <small>{c.type}</small>
                </div>
              ))}
              <button
                className="cdx-btn"
                onClick={() => onQuery(`SELECT * FROM "${r.name.replaceAll('"', '""')}" LIMIT 100;`, `${r.name}.sql`)}
              >
                在 SQL 编辑器中查询
              </button>
            </details>
          ))}
          <div className="hs-section-head">
            <b>SQL 视图 · {model.views.length}</b>
            <button title="新建 SQL 视图" className="hs-icon" onClick={() => edit(emptyView)}>
              <IconPlus />
            </button>
          </div>
          {model.views.map((v) => (
            <button key={v.view} className="hs-row-main hs-view" onClick={() => edit(v)} title="编辑 SQL 视图">
              <IconCode />
              <span>
                {v.view}
                <small>{v.dependencies.length ? '依赖 ' + v.dependencies.join('、') : '无上游依赖'}</small>
              </span>
            </button>
          ))}
          <p className="hs-help">建模只作用于当前看板。打包范围可在「管理外部数据」中调整。</p>
          {view && (
            <ViewEditor
              root={root}
              model={model}
              initial={view}
              close={() => edit(undefined)}
              saved={(m) => {
                show(m);
                edit(undefined);
                onUpdated();
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
