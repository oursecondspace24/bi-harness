import { useState, useEffect, useRef } from 'react';
import { NativeDialog } from './NativeDialog';
import { path, request } from './canvasStore';
import { isTauriRuntime, confirmAction } from '../platform/bridge';

export type Mode = 'strict' | 'auto_write' | 'full';
export type Session = {
  session_id: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  orchestrate: boolean;
  planner: string;
  executor: string;
};
export type Board = {
  document_id: string;
  title: string;
  datasets: string[];
  path: string;
  dirty: boolean;
  revision: string;
  can_refresh: boolean;
  bytes?: number;
};
export type Provider = { id: string; name: string; models: string[] };
export type HarnessOverview = {
  sessions: Session[];
  session: Session;
  queued: Array<{ id: string; message: string; paused?: boolean }>;
  permission: Mode;
  permission_source: string;
  document_id: string;
  documents: Board[];
};
export const modes = [
  ['strict', 'Request'],
  ['auto_write', 'Auto'],
  ['full', 'Full'],
];
export const models = (providers: Provider[]) =>
  providers.flatMap((p) => p.models.filter(Boolean).map((m) => ({ id: p.id + '::' + m, label: `${p.name} / ${m}` })));
export function SessionList({
  info,
  project,
  select,
  edit,
  openDoc,
  createBoard,
  running,
}: {
  info: HarnessOverview;
  project: string;
  select: (s: string) => void;
  edit: (sid: string, patch: Partial<Session>) => void;
  openDoc: (id: string) => void;
  createBoard: () => void;
  running: string[];
}) {
  const [q, search] = useState(''),
    [archived, toggle] = useState(false),
    [rename, setRename] = useState<Session>(),
    [creating, setCreating] = useState(false),
    [error, setError] = useState('');
  async function add() {
    setCreating(true);
    setError('');
    try {
      const s = await request<Session>(`${path(project)}/sessions`, 'POST', {});
      toggle(false);
      search('');
      select(s.session_id);
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  }
  return (
    <section className="session-list">
      <div className="hs-row">
        <button className="new-session" disabled={creating} onClick={() => void add()}>
          ＋ 新建会话
        </button>
        <button title="切换归档" onClick={() => toggle(!archived)}>
          {archived ? '返回' : '归档'}
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
      <input
        type="search"
        placeholder="搜索会话和看板"
        aria-label="搜索会话和看板"
        value={q}
        onChange={(e) => search(e.target.value)}
      />
      {info.sessions
        .filter((s) => s.archived === archived && s.title.toLowerCase().includes(q.toLowerCase()))
        .map((s) => (
          <div className="hs-row" key={s.session_id} data-active={s.session_id === info.session.session_id}>
            <button className="hs-title" onClick={() => select(s.session_id)} title={s.title}>
              {running.includes(s.session_id) ? '● ' : s.pinned ? '◆ ' : ''}
              {s.title}
            </button>
            <button title="会话选项" onClick={() => setRename({ ...s })}>
              •••
            </button>
          </div>
        ))}
      <div className="hs-row hs-label">
        看板
        <button aria-label="新建看板" onClick={createBoard}>
          ＋
        </button>
      </div>
      {info.documents
        .filter((d) => d.title.toLowerCase().includes(q.toLowerCase()))
        .map((d) => (
          <button
            key={d.document_id}
            className="hs-title hs-file"
            aria-current={d.document_id === info.document_id ? 'page' : undefined}
            title={d.path || '未保存草稿'}
            onClick={() => openDoc(d.document_id)}
          >
            ▥　{d.title}
            {d.dirty ? ' ·' : ''}
          </button>
        ))}
      {rename && (
        <NativeDialog open title="会话选项" onClose={() => setRename(undefined)}>
          <form
            className="hs-stack"
            onSubmit={(e) => {
              e.preventDefault();
              edit(rename.session_id, { title: rename.title, archived: rename.archived, pinned: rename.pinned });
              setRename(undefined);
            }}
          >
            <input
              className="cdx-input"
              aria-label="会话名称"
              value={rename.title}
              autoFocus
              onChange={(e) => setRename({ ...rename, title: e.target.value })}
            />
            <label>
              <input
                type="checkbox"
                checked={rename.pinned}
                onChange={(e) => setRename({ ...rename, pinned: e.target.checked })}
              />{' '}
              置顶
            </label>
            <label>
              <input
                type="checkbox"
                checked={rename.archived}
                onChange={(e) => setRename({ ...rename, archived: e.target.checked })}
              />{' '}
              归档
            </label>
            <button className="cdx-btn cdx-btn-dark">保存</button>
          </form>
        </NativeDialog>
      )}
    </section>
  );
}

export function BoardDialog({
  project,
  board,
  action,
  close,
  onComplete,
  legacy,
}: {
  project: string;
  board?: Board;
  action: 'create' | 'save';
  close: () => void;
  onComplete: (result: Board) => void;
  legacy: boolean;
}) {
  const [name, setName] = useState(() => {
    if (!board) return '';
    if (board.path) return board.path.replace(/\.bihx$/i, ' 副本.bihx');
    return (
      (board.title
        .trim()
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\.bihx$/i, '') || '未命名看板') + '.bihx'
    );
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tables, setTables] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [copy, setCopy] = useState(false);
  useEffect(() => {
    if (action === 'create')
      void request<{ relations: { name: string }[] }>(path(project) + '/overview')
        .then((x) => setTables(x.relations.map((r) => r.name)))
        .catch((e) => setError(String(e)));
  }, [action, project]);
  async function apply() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const root = path(project) + '/documents';
      const result =
        action === 'create'
          ? await request<Board>(root, 'POST', { title: name.trim() || '未命名看板', datasets: selected, legacy: copy })
          : await request<Board>(`${root}/${board!.document_id}/save`, 'POST', {
              path: name.trim(),
              revision: board!.revision,
            });
      onComplete(result);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <NativeDialog
      open
      title={action === 'save' ? (board?.path ? '另存为 BIHX' : '保存 BIHX') : '新建看板草稿'}
      onClose={close}
      busy={busy}
    >
      <form
        className="hs-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void apply();
        }}
      >
        <label>
          {action === 'create' ? '看板名称' : '文件路径'}
          <input
            autoFocus
            className="cdx-input"
            disabled={busy}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={action === 'create' ? '未命名看板' : '报告.bihx'}
          />
        </label>
        {action === 'save' && isTauriRuntime() && (
          <button
            type="button"
            className="cdx-btn"
            disabled={busy}
            onClick={async () => {
              const { save } = await import('@tauri-apps/plugin-dialog');
              const file = await save({ defaultPath: name, filters: [{ name: 'BI Harness', extensions: ['bihx'] }] });
              if (file) setName(file);
            }}
          >
            选择位置…
          </button>
        )}
        {action === 'create' && (
          <>
            {legacy && (
              <label>
                <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> 从原 page.json
                复制（保留原文件）
              </label>
            )}
            <b>选择数据集 · 包含全部字段</b>
            {tables.map((t) => (
              <label key={t}>
                <input
                  type="checkbox"
                  checked={selected.includes(t)}
                  onChange={(e) => setSelected(e.target.checked ? [...selected, t] : selected.filter((n) => n !== t))}
                />{' '}
                {t}
              </label>
            ))}
          </>
        )}
        {action === 'save' && board && (
          <p>
            完整快照：{board.datasets.join('、') || '无数据表'} · 本地数据库 {((board.bytes || 0) / 1048576).toFixed(1)}{' '}
            MB（不含运行时，非压缩后大小）。分享前请确认全部字段可公开。仅分享展示结果请导出 HTML。
          </p>
        )}
        {error && <span role="alert">{error}</span>}
        <button className="cdx-btn cdx-btn-dark" disabled={busy || (action === 'save' && !name.trim())}>
          {busy ? '处理中…' : action === 'create' ? '打开草稿' : '保存文件'}
        </button>
      </form>
    </NativeDialog>
  );
}

export function ModelCenter() {
  const [providers, set] = useState<Provider[]>([]),
    [q, search] = useState(''),
    [chosen, choose] = useState<string[]>([]),
    [results, report] = useState<Record<string, string>>({}),
    [busy, toggle] = useState(false),
    [notice, say] = useState('');
  const [fav, star] = useState<string[]>(() => JSON.parse(localStorage.getItem('bih:favorites') || '[]'));
  const ctrl = useRef<AbortController | null>(null);
  const load = async () => {
    const { providers } = await request<{ providers: Provider[] }>('/api/llm/providers');
    set(providers);
    const ids = new Set(models(providers).map((m) => m.id));
    choose((prev) => prev.filter((id) => ids.has(id)));
  };
  useEffect(() => {
    void load().catch((e) => say(String(e)));
    return () => ctrl.current?.abort();
  }, []);
  async function run() {
    toggle(true);
    const abort = new AbortController();
    ctrl.current = abort;
    try {
      for (const ref of chosen) {
        if (abort.signal.aborted) break;
        try {
          const d = await request<{ ttft_ms: number; latency_ms: number; tokens_per_sec: number | null; at: string }>(
            '/api/llm/benchmark',
            'POST',
            { ref },
            abort.signal,
          );
          report((r) => ({
            ...r,
            [ref]: `首字 ${d.ttft_ms} ms · 总计 ${d.latency_ms} ms · ${d.tokens_per_sec ?? '—'} tok/s · ${new Date(d.at).toLocaleTimeString()}`,
          }));
        } catch (e) {
          if (!abort.signal.aborted) report((r) => ({ ...r, [ref]: String(e) }));
        }
      }
    } finally {
      toggle(false);
    }
  }
  const filtered = models(providers)
    .filter((m) => m.label.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => Number(fav.includes(b.id)) - Number(fav.includes(a.id)));
  return (
    <details className="model-center">
      <summary>服务商与批量测速 · {models(providers).length} 个模型</summary>
      <div className="hs-stack">
        <form
          className="hs-stack"
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget;
            try {
              await request('/api/llm/providers', 'POST', Object.fromEntries(new FormData(form)));
              form.reset();
              await load();
              say('服务商已添加');
            } catch (err) {
              say(String(err));
            }
          }}
        >
          <input name="name" placeholder="服务商名称" required />
          <input name="base_url" placeholder="API Base URL" required />
          <select name="protocol">
            <option value="openai">OpenAI 兼容</option>
            <option value="anthropic">Anthropic</option>
          </select>
          <input type="password" name="api_key" autoComplete="off" placeholder="API Key" required />
          <input name="model" placeholder="默认模型 ID" required />
          <button className="cdx-btn">添加服务商</button>
        </form>
        {providers.map((p) => (
          <div key={p.id} className="hs-row">
            <b>{p.name}</b>
            <button
              className="cdx-btn"
              onClick={async () => {
                try {
                  const d = await request<{ models: { id: string }[] }>('/api/llm/models', 'POST', {
                    provider_id: p.id,
                  });
                  await load();
                  say(`已获取 ${d.models.length} 个模型`);
                } catch (e) {
                  say(String(e));
                }
              }}
            >
              刷新
            </button>
            {p.id.length === 32 && (
              <button
                className="cdx-btn"
                onClick={async () => {
                  try {
                    await request('/api/llm/providers', 'POST', { id: p.id, remove: true });
                    await load();
                  } catch (e) {
                    say(String(e));
                  }
                }}
              >
                移除
              </button>
            )}
          </div>
        ))}
        {notice}
        <input type="search" value={q} onChange={(e) => search(e.target.value)} placeholder="搜索模型" />
        <div className="model-rows">
          {filtered.map((m) => (
            <div key={m.id}>
              <button
                aria-label="收藏"
                onClick={() => {
                  const next = fav.includes(m.id) ? fav.filter((f) => f !== m.id) : [...fav, m.id];
                  star(next);
                  localStorage.setItem('bih:favorites', JSON.stringify(next));
                }}
              >
                {fav.includes(m.id) ? '★' : '☆'}
              </button>
              <label>
                <input
                  type="checkbox"
                  checked={chosen.includes(m.id)}
                  onChange={(e) => choose(e.target.checked ? [...chosen, m.id] : chosen.filter((id) => id !== m.id))}
                />{' '}
                {m.label}
              </label>
              <small>{results[m.id]}</small>
            </div>
          ))}
        </div>
        <button
          className="cdx-btn"
          disabled={!chosen.length && !busy}
          onClick={() => (busy ? ctrl.current?.abort() : void run())}
        >
          {busy ? '取消测速' : `测试选中模型 (${chosen.length}) · 会产生 API 调用`}
        </button>
      </div>
    </details>
  );
}

export function UpdatePanel() {
  const [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      if (!(await invoke<boolean>('updates_enabled'))) {
        setMessage('暂无可用版本 · 正式更新签名尚未配置');
        return;
      }
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check({ timeout: 15000 });
      if (!update) {
        setMessage('暂无可用版本');
        return;
      }
      try {
        if (
          !(await confirmAction(`发现 ${update.version}\n${update.body || ''}\n请先保存文档、结束任务。下载并安装？`))
        )
          return;
        let total = 0,
          done = 0;
        await update.downloadAndInstall((ev) => {
          if (ev.event === 'Started') total = ev.data.contentLength || 0;
          if (ev.event === 'Progress') {
            done += ev.data.chunkLength;
            setMessage(
              total ? `正在下载 ${Math.floor((done * 100) / total)}%` : `已下载 ${Math.floor(done / 1024)} KB`,
            );
          }
          if (ev.event === 'Finished') setMessage('下载完成，正在校验签名…');
        });
        setMessage('更新完成，重新启动后生效');
        if (await confirmAction('现在重新启动 BI Harness？')) await invoke('restart_updated_app');
      } finally {
        await update.close();
      }
    } catch (e) {
      setMessage(String(e).includes('404') ? '暂无可用版本' : `检查或安装失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return isTauriRuntime() ? (
    <div className="hs-stack">
      <button className="cdx-btn" disabled={busy} onClick={() => void check()}>
        检查应用更新
      </button>
      <small>{message}</small>
    </div>
  ) : null;
}
