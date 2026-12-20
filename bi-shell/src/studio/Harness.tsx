import { Button, Checkbox } from '@crackrammer/prism-design-react';
import { Combobox, Select, Tooltip } from '../components/ui';
import { useState, useEffect, useRef } from 'react';
import type { LLMModelOption } from '../types';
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
  permission_mode?: Mode;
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
  model?: string;
  base_url?: string;
  protocol?: 'openai' | 'anthropic';
  efforts?: Record<string, string[]>;
  effort_overrides?: Record<string, string[]>;
  effort_options?: Record<string, { automatic: string[]; unverified: boolean; default: string }>;
  context_windows?: Record<string, number>;
  advertised_windows?: Record<string, number>;
  context_window_overrides?: Record<string, number>;
  display_names?: Record<string, string>;
};
export type HarnessOverview = {
  sessions: Session[];
  session: Session;
  queued: Array<{ id: string; message: string; paused?: boolean }>;
  default_send_mode?: 'steer' | 'queue';
  default_planner?: string;
  default_effort?: string;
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
      modelId: m,
      label: `${p.name} / ${p.display_names?.[m] || m}`,
      efforts: p.effort_overrides?.[m] ?? p.effort_options?.[m]?.automatic ?? p.efforts?.[m] ?? [],
      effortUnverified: !!p.effort_options?.[m]?.unverified && !p.effort_overrides?.[m],
      defaultEffort: p.effort_options?.[m]?.default ?? 'default',
      contextWindow: p.context_windows?.[m] ?? 128_000,
      contextWindowConfigured: p.context_window_overrides?.[m] !== undefined,
      contextWindowAdvertised: p.advertised_windows?.[m] !== undefined,
    })),
  );
export function BoardDialog({
  project,
  board,
  action,
  close,
  onSaving,
  onComplete,
  legacy,
}: {
  project: string;
  board?: Board;
  action: 'create' | 'save';
  close: () => void;
  onSaving?: (name: string, task: Promise<unknown>) => void;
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
      const rawName = name.trim() || '未命名看板';
      const safeFile = rawName.replace(/[\\/:*?"<>|]/g, '_').replace(/\.bihx$/i, '') + '.bihx';
      const task =
        action === 'create'
          ? request<Board>(root, 'POST', {
              title: rawName.replace(/\.bihx$/i, ''),
              path: safeFile,
              datasets: selected,
              legacy: copy,
            })
          : request<Board>(`${root}/${board!.document_id}/save`, 'POST', {
              path: name.trim(),
              revision: board!.revision,
              ...(board?.format_version === 3 ? {} : { datasets: selected }),
            });
      onSaving?.(name.trim() || '未命名看板', task);
      onComplete(await task);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <NativeDialog
      open
      title={action === 'save' ? (board?.path ? '另存为 BIHX' : '保存 BIHX') : '新建看板 (.bihx)'}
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
          <Button
            type="button"
            preset="secondary"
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
          </Button>
        )}
        {action === 'create' && legacy && (
          <label>
            <Checkbox wrapLabel={false} checked={copy} onChange={(e) => setCopy(e.target.checked)} /> 从原 page.json 复制（保留原文件）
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
                    wrapLabel={false}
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
        <Button type="submit" preset="primary" disabled={busy || (action === 'save' && !name.trim())}>
          {busy ? '处理中…' : action === 'create' ? '创建并打开' : '保存文件'}
        </Button>
      </form>
    </NativeDialog>
  );
}

export function isLocalEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) return true;
    const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const levels = [
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
  ['xhigh', '极高'],
  ['max', '最高'],
];
function ProviderEditor({
  provider,
  close,
  saved,
}: {
  provider?: Provider;
  close: () => void;
  saved: () => void;
}) {
  const [name, setName] = useState(provider?.name || '');
  const [baseUrl, setBaseUrl] = useState(provider?.base_url || '');
  const [protocol, setProtocol] = useState(provider?.protocol || 'openai');
  const [key, setKey] = useState('');
  const [model, setModel] = useState(provider?.model || provider?.models[0] || '');
  const [discovered, setDiscovered] = useState<LLMModelOption[]>();
  const [busy, setBusy] = useState<'refresh' | 'save'>();
  const [error, setError] = useState('');
  // Preserve an existing endpoint verbatim: changing it invalidates the provider's cached models.
  const url = baseUrl.trim();
  const localEndpoint = isLocalEndpoint(url);
  const sameConnection = provider && !key.trim() && protocol === provider.protocol && url === provider.base_url;
  const connection = { base_url: url, protocol, ...(key.trim() ? { api_key: key.trim() } : {}) };
  const choices =
    discovered ?? (sameConnection ? provider.models.map((id) => ({ id, label: provider.display_names?.[id] || id })) : []);

  function invalidateDiscovery() {
    setDiscovered(undefined);
    setError('');
  }
  async function refresh() {
    if (busy || (!sameConnection && !key.trim() && !localEndpoint)) return;
    setBusy('refresh');
    setError('');
    try {
      // A new profile must never fall back to the global API. An unchanged,
      // saved connection can use its own credentials without reading them here.
      const result = await request<{ models: LLMModelOption[] }>(
        '/api/llm/models',
        'POST',
        sameConnection ? { provider_id: provider.id } : connection,
      );
      setDiscovered(result.models);
      const replaceDefault =
        !sameConnection && model === provider?.model && result.models.length > 0 && !result.models.some((m) => m.id === model);
      if (!model.trim() || replaceDefault) setModel(result.models[0]?.id || '');
    } catch (e) {
      setError(`刷新失败：${String(e)}`);
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <NativeDialog open title={provider ? '编辑服务商' : '添加服务商'} onClose={close} busy={!!busy}>
      <form
        className="hs-stack provider-add"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy('save');
          setError('');
          try {
            await request('/api/llm/providers', 'POST', {
              ...(provider ? { id: provider.id } : {}),
              ...connection,
              name: name.trim(),
              model: model.trim(),
              ...(discovered ? { discovered_models: discovered } : {}),
            });
            saved();
          } catch (e) {
            setError(`保存失败：${String(e)}`);
            setBusy(undefined);
          }
        }}
      >
        <label>
          服务商名称
          <input name="name" required disabled={!!busy} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          API Base URL
          <input
            name="base_url"
            type="url"
            placeholder="https://api.example.org/v1"
            required
            disabled={!!busy}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              invalidateDiscovery();
            }}
          />
        </label>
        <label className="pref-row">
          接口协议
          <Select
            name="protocol"
            aria-label="服务商接口协议"
            disabled={!!busy}
            value={protocol}
            onChange={(e) => {
              setProtocol(e.target.value as typeof protocol);
              invalidateDiscovery();
            }}
          >
            <option value="openai">OpenAI 兼容</option>
            <option value="anthropic">Anthropic</option>
          </Select>
        </label>
        <label>
          API Key
          <input
            type="password"
            name="api_key"
            autoComplete="off"
            required={!provider && !localEndpoint}
            placeholder={provider ? '留空则保留已保存的密钥' : localEndpoint ? '本地模型可留空' : '仅保存到本机'}
            disabled={!!busy}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              invalidateDiscovery();
            }}
          />
        </label>
        {provider && !sameConnection && !key.trim() && !localEndpoint && (
          <small>地址或协议已变更，刷新前请重新输入密钥。</small>
        )}
        <div className="pref-row">
          {choices.length > 0 && (
            <Combobox
              aria-label="服务商默认模型"
              disabled={!!busy}
              value={model}
              onChange={(e) => setModel(e.target.value)}
            >
              <option value="">手动填写模型 ID</option>
              {choices.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label === item.id ? item.id : `${item.label} (${item.id})`}
                </option>
              ))}
            </Combobox>
          )}
          <Button
            type="button"
            preset="secondary"
            disabled={!!busy || !/^https?:\/\/\S+$/.test(url) || (!sameConnection && !key.trim() && !localEndpoint)}
            onClick={() => void refresh()}
          >
            {busy === 'refresh' ? '正在刷新…' : '刷新模型'}
          </Button>
        </div>
        {discovered && <small role="status">已获取 {discovered.length} 个模型，可选择或手动填写默认模型 ID。</small>}
        <label>
          默认模型 ID
          <input name="model" required disabled={!!busy} value={model} onChange={(e) => setModel(e.target.value)} />
        </label>
        {error && <small role="alert">{error}</small>}
        <div className="pref-actions">
          <Button type="button" preset="secondary" disabled={!!busy} onClick={close}>
            取消
          </Button>
          <Button type="submit" preset="primary" disabled={!!busy}>
            {busy === 'save' ? '保存中…' : '保存服务商'}
          </Button>
        </div>
      </form>
    </NativeDialog>
  );
}

type EffortDraft = {
  ref: string;
  label: string;
  levels: string[];
  automatic: string[];
  unverified: boolean;
  auto: boolean;
  preferred: string;
  initial: string;
};
type ContextWindowDraft = {
  ref: string;
  label: string;
  tokens: string;
  effectiveTokens: number;
  configured: boolean;
  advertised?: number;
};
export function ModelCenter({
  activeProvider,
  onProvidersChanged,
  onProvidersLoaded,
  revision,
}: {
  activeProvider?: string;
  onProvidersChanged?: () => Promise<void>;
  onProvidersLoaded?: (providers: Provider[]) => void;
  revision?: number;
}) {
  const [providerEditor, editProvider] = useState<Provider | 'new'>();
  const [changingProvider, setChangingProvider] = useState(false);
  const [editing, edit] = useState<EffortDraft>();
  const [effortError, fail] = useState('');
  const available = editing ? (editing.auto ? editing.automatic : editing.levels) : [];
  const preferred = editing && available.includes(editing.preferred) ? editing.preferred : 'default';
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
  useEffect(() => () => {
    loadId.current++;
    ctrl.current?.abort();
  }, []);
  async function reloadProviders(message: string) {
    setChangingProvider(true);
    try {
      await Promise.all([load(), onProvidersChanged?.()]);
      window.dispatchEvent(new Event('bih:context-window-updated'));
      say(message);
    } catch (e) {
      say(`${message}，但重新加载失败：${String(e)}`);
    } finally {
      setChangingProvider(false);
    }
  }
  async function setDefault(provider: Provider) {
    setChangingProvider(true);
    try {
      await request('/api/llm/config', 'POST', { preferred_provider: provider.id });
      await reloadProviders(`已将「${provider.name}」设为默认服务商`);
    } catch (e) {
      setChangingProvider(false);
      say(`设置默认服务商失败：${String(e)}`);
    }
  }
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
  const query = q.trim().toLowerCase();
  const filtered = models(providers)
    .filter((m) => m.label.toLowerCase().includes(query) || m.modelId.toLowerCase().includes(query))
    .sort((a, b) => Number(fav.includes(b.id)) - Number(fav.includes(a.id)));
  return (
    <div className="provider-center">
      <h3>服务商与可用模型 · {models(providers).length} 个模型</h3>
      <small>在此添加其他 API 服务商、刷新模型、配置思考强度并测速。</small>
      <div className="hs-stack">
        <Button type="button" preset="secondary" disabled={busy || changingProvider} onClick={() => editProvider('new')}>
          添加服务商
        </Button>
        {providerEditor && (
          <ProviderEditor
            provider={providerEditor === 'new' ? undefined : providerEditor}
            close={() => editProvider(undefined)}
            saved={() => {
              editProvider(undefined);
              void reloadProviders(providerEditor === 'new' ? '服务商已添加' : '服务商已更新');
            }}
          />
        )}
        {providers.map((p) => (
          <div key={p.id} className="hs-row" style={{ flexWrap: 'wrap' }}>
            <b style={{ flex: 1 }}>
              {p.name} · {p.models.length}
            </b>
            {p.id !== activeProvider && (p.id === 'manual' || p.id.length === 32) && (
              <Button
                type="button"
                preset="secondary"
                disabled={busy || changingProvider}
                onClick={() => void setDefault(p)}
              >
                设为默认
              </Button>
            )}
            {p.id.length === 32 && (
              <Button
                type="button"
                preset="secondary"
                disabled={busy || changingProvider}
                onClick={() => editProvider(p)}
              >
                编辑
              </Button>
            )}
            <Button
              preset="secondary"
              disabled={busy || changingProvider}
              onClick={async () => {
                try {
                  const d = await request<{ models: { id: string }[] }>('/api/llm/models', 'POST', {
                    provider_id: p.id,
                  });
                  await load();
                  window.dispatchEvent(new Event('bih:context-window-updated'));
                  say(`已获取 ${d.models.length} 个模型`);
                } catch (e) {
                  say(String(e));
                }
              }}
            >
              刷新
            </Button>
            {p.id.length === 32 && (
              <Button
                preset="secondary"
                disabled={busy || changingProvider}
                onClick={async () => {
                  try {
                    if (!(await confirmAction(`移除服务商「${p.name}」？使用该服务商的会话需重新选择模型。`))) return;
                    await request('/api/llm/providers', 'POST', { id: p.id, remove: true });
                    await reloadProviders('服务商已移除');
                  } catch (e) {
                    say(String(e));
                  }
                }}
              >
                移除
              </Button>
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
              <label title={m.modelId}>
                <Checkbox
                  wrapLabel={false}
                  disabled={busy}
                  checked={chosen.includes(m.id)}
                  onChange={(e) => choose(e.target.checked ? [...chosen, m.id] : chosen.filter((id) => id !== m.id))}
                />{' '}
                {m.label}
              </label>
              <Button
                preset="secondary"
                aria-label={`设置思考强度 ${m.label}`}
                onClick={() => {
                  const [pid, ...parts] = m.id.split('::');
                  const found = providers.find((p) => p.id === pid);
                  const configured = found?.effort_overrides?.[parts.join('::')];
                  const info = found?.effort_options?.[m.modelId];
                  fail('');
                  edit({
                    ref: m.id, label: m.label, levels: configured ?? m.efforts, auto: configured === undefined,
                    automatic: info?.automatic ?? m.efforts, unverified: !!info?.unverified,
                    preferred: m.defaultEffort, initial: m.defaultEffort,
                  });
                }}
              >
                思考强度{m.defaultEffort !== 'default' && ` · ${levels.find(([id]) => id === m.defaultEffort)?.[1]}`}
              </Button>
              <Button
                preset="secondary"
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
                    advertised: found?.advertised_windows?.[modelId],
                  });
                }}
              >
                上下文窗口
              </Button>
              <small>
                {m.contextWindowConfigured ? '窗口' : m.contextWindowAdvertised ? '服务商' : '估算'} · {m.contextWindow.toLocaleString()} tokens
              </small>
              {results[m.id] && <small>{results[m.id]}</small>}
            </div>
          ))}
          {!filtered.length && <small>暂无匹配的模型</small>}
        </div>
        <Button
          preset="secondary"
          disabled={!chosen.length && !busy}
          onClick={() => (busy ? ctrl.current?.abort() : void run())}
        >
          {busy ? '取消测速' : `测试选中模型 (${chosen.length}) · 会产生 API 调用`}
        </Button>
      </div>
      {editing && (
        <NativeDialog
          open
          title="模型思考强度"
          onClose={() => edit(undefined)}
          busy={saving}
          footer={
            <Button
              preset="primary"
              disabled={saving}
              onClick={async () => {
                save(true);
                try {
                  await request('/api/llm/efforts', 'POST', {
                    ref: editing.ref,
                    levels: editing.auto ? null : editing.levels,
                    ...(editing.initial !== preferred ? { default_effort: preferred } : {}),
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
            </Button>
          }
        >
          <b>{editing.label}</b>
          <label className="pref-row">
            默认思考强度
            <Select
              aria-label="默认思考强度"
              disabled={saving || !available.length}
              value={preferred}
              onChange={(e) => edit({ ...editing, preferred: e.target.value })}
            >
              <option value="default">模型默认</option>
              {levels.filter(([id]) => available.includes(id)).map(([id, title]) => (
                <option key={id} value={id}>{`${title} (${id})`}</option>
              ))}
            </Select>
          </label>
          <small>跟随默认值的会话从下一条消息起生效。单独设置过强度的会话保留原选择。</small>
          <label>
            <Checkbox wrapLabel={false} checked={editing.auto} onChange={(e) => edit({ ...editing, auto: e.target.checked })} />{' '}
            自动识别该模型支持的档位
          </label>
          {editing.auto && editing.unverified && (
            <small>服务商未声明支持的档位，可以手动试选。保持模型默认时不发送强度参数。</small>
          )}
          {editing.auto && !available.length && <small>服务商未提供可用档位。</small>}
          <div className="ui-efforts">
            {levels.map(([id, title]) => (
              <label key={id}>
                <Checkbox
                  wrapLabel={false}
                  disabled={editing.auto}
                  checked={available.includes(id)}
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
          <small>取消自动识别后，请仅勾选服务商支持的档位。全部留空将停用思考强度参数。</small>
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
            <Button
              preset="primary"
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
                  say(tokens === null ? '已恢复自动识别上下文窗口' : '已保存模型上下文窗口');
                } catch (e) {
                  failWindow(String(e));
                } finally {
                  saveWindow(false);
                }
              }}
            >
              保存窗口
            </Button>
          }
        >
          <b>{windowEditing.label}</b>
          <p>
            当前用于占用比例和自动压缩的窗口：{windowEditing.effectiveTokens.toLocaleString()} tokens
            {windowEditing.configured ? ' · 已配置' : windowEditing.advertised ? ' · 服务商提供' : ' · 按模型名称估算'}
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
          <small>
            留空后恢复{windowEditing.advertised ? `服务商提供的 ${windowEditing.advertised.toLocaleString()} tokens` : '按模型名称估算'}；
            当前使用量仍为估算值。
          </small>
          {windowError && <p role="alert">{windowError}</p>}
        </NativeDialog>
      )}
    </div>
  );
}

export { UpdatePanel } from './UpdatePanel';
