import { Select, Checkbox, Tooltip } from '../components/ui';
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
  planner: string;
  document_id?: string;
  effort?: string;
  updated_at?: string;
};
export type Board = {
  document_id: string;
  format_version?: number;
  missing?: string[];
  title: string;
  datasets: string[];
  selected_datasets?: string[];
  frozen?: string[];
  path: string;
  dirty: boolean;
  revision: string;
  can_refresh: boolean;
  bytes?: number;
};
export type Provider = {
  id: string;
  name: string;
  models: string[];
  protocol?: 'openai' | 'anthropic';
  efforts?: Record<string, string[]>;
  effort_overrides?: Record<string, string[]>;
  context_windows?: Record<string, number>;
  context_window_overrides?: Record<string, number>;
  display_names?: Record<string, string>;
};
export type HarnessOverview = {
  sessions: Session[];
  session: Session;
  queued: Array<{ id: string; message: string; paused?: boolean }>;
  default_send_mode?: 'steer' | 'queue';
  permission: Mode;
  permission_source: string;
  document_id: string;
  documents: Board[];
};
export const modes = [
  ['strict', '请求审批'],
  ['auto_write', '自动'],
  ['full', '完全访问'],
];
export const models = (providers: Provider[]) =>
  providers.flatMap((p) =>
    p.models.filter(Boolean).map((m) => ({
      id: p.id + '::' + m,
      label: `${p.name} / ${p.display_names?.[m] || m}`,
      efforts: p.efforts?.[m] || [],
      contextWindow: p.context_windows?.[m] ?? 128_000,
      contextWindowConfigured: p.context_window_overrides?.[m] !== undefined,
    })),
  );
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
  const [tables, setTables] = useState<string[]>(board?.datasets ?? []);
  const [selected, setSelected] = useState<string[]>(board?.selected_datasets ?? board?.datasets ?? []);
  const [copy, setCopy] = useState(false);
  useEffect(() => {
    if (action !== 'create') return;
    setTables([]);
    setSelected([]);
    setError('');
    if (!copy) return;
    const ctrl = new AbortController();
    void request<{ relations: { name: string }[] }>(path(project) + '/legacy/relations', 'GET', undefined, ctrl.signal)
      .then((x) => {
        if (!ctrl.signal.aborted) setTables(x.relations.map((r) => r.name));
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(String(e));
      });
    return () => ctrl.abort();
  }, [action, project, copy]);
  async function apply() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const root = path(project) + '/documents';
      const result =
        action === 'create'
          ? await request<Board>(root, 'POST', {
              title: name.trim() || '未命名看板',
              datasets: selected,
              legacy: copy,
            })
          : await request<Board>(`${root}/${board!.document_id}/save`, 'POST', {
              path: name.trim(),
              revision: board!.revision,
              ...(board?.format_version === 3 ? {} : { datasets: selected }),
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
              const file = await save({
                defaultPath: name,
                filters: [{ name: 'BI Harness', extensions: ['bihx'] }],
              });
              if (file) setName(file);
            }}
          >
            选择位置…
          </button>
        )}
        {action === 'create' && legacy && (
          <label>
            <Checkbox checked={copy} onChange={(e) => setCopy(e.target.checked)} /> 从原 page.json 复制（保留原文件）
          </label>
        )}
        {action === 'save' && board?.format_version === 3 && (
          <p>按「管理外部数据」中的选择保存。仅引用的数据不会写入文件，接收方需要重新连接。</p>
        )}
        {((action === 'save' && board?.format_version !== 3) || copy) && (
          <>
            <b>
              选择数据集 · {selected.length} / {tables.length}
            </b>
            <div className="ui-board-tables">
              {tables.length === 0 && <small>当前没有可选数据集</small>}
              {tables.map((t) => (
                <label key={t}>
                  <Checkbox
                    disabled={busy}
                    checked={selected.includes(t)}
                    onChange={(e) => setSelected(e.target.checked ? [...selected, t] : selected.filter((n) => n !== t))}
                  />{' '}
                  {t}
                </label>
              ))}
            </div>
            {action === 'save' && board && (
              <p>
                已选视图缺少上游依赖时只保存视图结果；组件直接引用的数据集必须选中。
                {board.frozen?.length ? `已冻结：${board.frozen.join('、')}。` : ''}
                本地数据库 {((board.bytes || 0) / 1048576).toFixed(1)} MB（非压缩后大小）。
              </p>
            )}
            <small>选中的数据集包含全部字段，请在分享前确认。仅分享展示结果可导出快照 HTML。</small>
          </>
        )}
        {error && <span role="alert">{error}</span>}
        <button className="cdx-btn cdx-btn-dark" disabled={busy || (action === 'save' && !name.trim())}>
          {busy ? '处理中…' : action === 'create' ? '打开草稿' : '保存文件'}
        </button>
      </form>
    </NativeDialog>
  );
}

const levels = [
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
  ['xhigh', '极高'],
  ['max', '最高'],
];
type EffortDraft = { ref: string; label: string; levels: string[]; auto: boolean };
type ContextWindowDraft = {
  ref: string;
  label: string;
  tokens: string;
  effectiveTokens: number;
  configured: boolean;
};
export function ModelCenter({
  onProvidersChanged,
  onProvidersLoaded,
  revision,
}: {
  onProvidersChanged?: () => Promise<void>;
  onProvidersLoaded?: (providers: Provider[]) => void;
  revision?: number;
}) {
  const [editing, edit] = useState<EffortDraft>();
  const [effortError, fail] = useState('');
  const [saving, save] = useState(false);
  const [windowEditing, editWindow] = useState<ContextWindowDraft>();
  const [windowError, failWindow] = useState('');
  const [windowSaving, saveWindow] = useState(false);
  const [providers, set] = useState<Provider[]>([]),
    [q, search] = useState(''),
    [chosen, choose] = useState<string[]>([]),
    [results, report] = useState<Record<string, string>>({}),
    [busy, toggle] = useState(false),
    [notice, say] = useState('');
  const [fav, star] = useState<string[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem('bih:favorites') || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  });
  const ctrl = useRef<AbortController | null>(null);
  const loadId = useRef(0);
  const load = async () => {
    const current = ++loadId.current;
    const { providers } = await request<{ providers: Provider[] }>('/api/llm/providers');
    if (current !== loadId.current) return;
    set(providers);
    onProvidersLoaded?.(providers);
    const ids = new Set(models(providers).map((m) => m.id));
    choose((prev) => prev.filter((id) => ids.has(id)));
  };
  useEffect(() => {
    void load().catch((e) => say(String(e)));
  }, [revision]);
  useEffect(() => () => ctrl.current?.abort(), []);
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
    <div className="provider-center">
      <h3>服务商与可用模型 · {models(providers).length} 个模型</h3>
      <small>在此添加其他 API 服务商、刷新模型、配置思考强度并测速。</small>
      <div className="hs-stack">
        <details>
          <summary>添加服务商</summary>
          <form
            className="hs-stack provider-add"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = e.currentTarget;
              try {
                await request('/api/llm/providers', 'POST', Object.fromEntries(new FormData(form)));
                form.reset();
                await Promise.all([load(), onProvidersChanged?.()]);
                say('服务商已添加');
              } catch (err) {
                say(String(err));
              }
            }}
          >
            <input name="name" placeholder="服务商名称" required />
            <input type="url" name="base_url" placeholder="API Base URL" required />
            <Select name="protocol" aria-label="接口协议">
              <option value="openai">OpenAI 兼容</option>
              <option value="anthropic">Anthropic</option>
            </Select>
            <input type="password" name="api_key" autoComplete="off" placeholder="API Key" required />
            <input name="model" placeholder="默认模型 ID" required />
            <button className="cdx-btn">保存服务商</button>
          </form>
        </details>
        {providers.map((p) => (
          <div key={p.id} className="hs-row">
            <b style={{ flex: 1 }}>
              {p.name} · {p.models.length}
            </b>
            <button
              className="cdx-btn"
              disabled={busy}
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
                disabled={busy}
                onClick={async () => {
                  try {
                    if (!(await confirmAction(`移除服务商「${p.name}」？使用该服务商的会话需重新选择模型。`))) return;
                    await request('/api/llm/providers', 'POST', { id: p.id, remove: true });
                    await Promise.all([load(), onProvidersChanged?.()]);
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
        {notice && <small role="status">{notice}</small>}
        <input
          type="search"
          value={q}
          onChange={(e) => search(e.target.value)}
          placeholder="搜索模型或服务商"
          aria-label="搜索模型或服务商"
        />
        <div className="provider-models">
          {filtered.map((m) => (
            <div key={m.id} className="provider-row">
              <Tooltip text={fav.includes(m.id) ? '取消收藏' : '收藏模型'}>
                <button
                  className="provider-star"
                  aria-label={`收藏 ${m.label}`}
                  aria-pressed={fav.includes(m.id)}
                  onClick={() => {
                    const next = fav.includes(m.id) ? fav.filter((f) => f !== m.id) : [...fav, m.id];
                    star(next);
                    try {
                      localStorage.setItem('bih:favorites', JSON.stringify(next));
                    } catch {
                      say('已更新本窗口的收藏');
                    }
                  }}
                >
                  {fav.includes(m.id) ? '★' : '☆'}
                </button>
              </Tooltip>
              <label>
                <Checkbox
                  disabled={busy}
                  checked={chosen.includes(m.id)}
                  onChange={(e) => choose(e.target.checked ? [...chosen, m.id] : chosen.filter((id) => id !== m.id))}
                />{' '}
                {m.label}
              </label>
              <button
                className="cdx-btn"
                aria-label={`设置思考强度 ${m.label}`}
                onClick={() => {
                  const [pid, ...parts] = m.id.split('::');
                  const found = providers.find((p) => p.id === pid);
                  const configured = found?.effort_overrides?.[parts.join('::')];
                  fail('');
                  edit({ ref: m.id, label: m.label, levels: configured ?? m.efforts, auto: configured === undefined });
                }}
              >
                思考强度
              </button>
              <button
                className="cdx-btn"
                aria-label={`设置上下文窗口 ${m.label}`}
                onClick={() => {
                  const [pid, ...parts] = m.id.split('::');
                  const modelId = parts.join('::');
                  const found = providers.find((p) => p.id === pid);
                  const configuredTokens = found?.context_window_overrides?.[modelId];
                  const effectiveTokens = found?.context_windows?.[modelId] || 128_000;
                  failWindow('');
                  editWindow({
                    ref: m.id,
                    label: m.label,
                    tokens: configuredTokens === undefined ? '' : String(configuredTokens),
                    effectiveTokens,
                    configured: configuredTokens !== undefined,
                  });
                }}
              >
                上下文窗口
              </button>
              <small>
                {m.contextWindowConfigured ? '窗口' : '估算'} · {m.contextWindow.toLocaleString()} tokens
              </small>
              {results[m.id] && <small>{results[m.id]}</small>}
            </div>
          ))}
          {!filtered.length && <small>暂无匹配的模型</small>}
        </div>
        <button
          className="cdx-btn"
          disabled={!chosen.length && !busy}
          onClick={() => (busy ? ctrl.current?.abort() : void run())}
        >
          {busy ? '取消测速' : `测试选中模型 (${chosen.length}) · 会产生 API 调用`}
        </button>
      </div>
      {editing && (
        <NativeDialog
          open
          title="可用思考强度"
          onClose={() => edit(undefined)}
          busy={saving}
          footer={
            <button
              className="cdx-btn cdx-btn-dark"
              disabled={saving}
              onClick={async () => {
                save(true);
                try {
                  await request('/api/llm/efforts', 'POST', {
                    ref: editing.ref,
                    levels: editing.auto ? null : editing.levels,
                  });
                  await load();
                  edit(undefined);
                  say('已更新此模型的思考强度');
                } catch (e) {
                  fail(String(e));
                } finally {
                  save(false);
                }
              }}
            >
              保存
            </button>
          }
        >
          <b>{editing.label}</b>
          <label>
            <Checkbox checked={editing.auto} onChange={(e) => edit({ ...editing, auto: e.target.checked })} />{' '}
            自动识别该模型支持的档位
          </label>
          <div className="ui-efforts">
            {levels.map(([id, title]) => (
              <label key={id}>
                <Checkbox
                  disabled={editing.auto}
                  checked={editing.levels.includes(id)}
                  onChange={(e) =>
                    edit({
                      ...editing,
                      levels: e.target.checked ? [...editing.levels, id] : editing.levels.filter((k) => k !== id),
                    })
                  }
                />
                {title} <small>{id}</small>
              </label>
            ))}
          </div>
          <small>取消自动识别后，请仅勾选服务商支持的档位。全部留空表示不发送强度参数。会话仍可使用模型默认值。</small>
          {effortError && <p role="alert">{effortError}</p>}
        </NativeDialog>
      )}
      {windowEditing && (
        <NativeDialog
          open
          title="模型上下文窗口"
          onClose={() => editWindow(undefined)}
          busy={windowSaving}
          footer={
            <button
              className="cdx-btn cdx-btn-dark"
              disabled={windowSaving}
              onClick={async () => {
                const value = windowEditing.tokens.trim();
                const tokens = value ? Number(value) : null;
                if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 1024 || tokens > 2_000_000)) {
                  failWindow('请输入 1,024 至 2,000,000 之间的整数 token 数，或留空使用估算值。');
                  return;
                }
                saveWindow(true);
                failWindow('');
                try {
                  await request('/api/llm/context-windows', 'POST', {
                    ref: windowEditing.ref,
                    tokens,
                  });
                  await load();
                  editWindow(undefined);
                  window.dispatchEvent(new Event('bih:context-window-updated'));
                  say(tokens === null ? '已恢复模型上下文窗口估算' : '已保存模型上下文窗口');
                } catch (e) {
                  failWindow(String(e));
                } finally {
                  saveWindow(false);
                }
              }}
            >
              保存窗口
            </button>
          }
        >
          <b>{windowEditing.label}</b>
          <p>
            当前用于占用比例和自动压缩的窗口：{windowEditing.effectiveTokens.toLocaleString()} tokens
            {windowEditing.configured ? ' · 已配置' : ' · 按模型名称估算'}
          </p>
          <label>
            上下文窗口容量（tokens）
            <input
              type="number"
              min={1024}
              max={2_000_000}
              step={1024}
              value={windowEditing.tokens}
              placeholder={String(windowEditing.effectiveTokens)}
              onChange={(event) => editWindow({ ...windowEditing, tokens: event.target.value })}
              aria-label="上下文窗口容量（tokens）"
            />
          </label>
          <small>窗口容量会影响占用比例和自动摘要阈值。留空后恢复按模型名称估算；当前使用量仍为估算值。</small>
          {windowError && <p role="alert">{windowError}</p>}
        </NativeDialog>
      )}
    </div>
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
