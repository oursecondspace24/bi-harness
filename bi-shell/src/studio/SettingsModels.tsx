import { Button, Radio } from '@crackrammer/prism-design-react';
import { useMemo, useState } from 'react';
import type { LLMModelOption, PublicLLMStatus } from '../types';
import { Combobox, Select } from '../components/ui';
import { request } from './canvasStore';
import { isLocalEndpoint, ModelCenter, type Provider } from './Harness';

type Preset = 'manual';
type Draft = {
  protocol: PublicLLMStatus['protocol'];
  model: string;
  customModelInput: string;
  remoteModels: LLMModelOption[];
};
const presetLabels = { manual: '自定义 API' };

function savedSelection(status: PublicLLMStatus | null) {
  if (status?.active_source === 'manual') return { model: status.model, protocol: status.protocol };
  const manual = status?.manual;
  return { model: manual?.model || manual?.custom_models[0] || '', protocol: manual?.protocol || 'openai' };
}

export function SettingsModels({
  llmStatus,
  onLlmSaved,
  onProvidersLoaded,
}: {
  llmStatus: PublicLLMStatus | null;
  onLlmSaved: (next: PublicLLMStatus) => void;
  onProvidersLoaded?: (providers: Provider[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [revision, setRevision] = useState(0);
  const [providers, setProviders] = useState<Provider[]>([]);
  // The effective provider can be a named profile even when the last saved editor was manual.
  const source = llmStatus?.active_source;
  const activePreset = source === 'manual' ? source : undefined;
  const profile =
    source && !activePreset
      ? source === 'env'
        ? { id: 'default', label: '环境变量' }
        : { id: source, label: '自定义服务商' }
      : null;
  const activeLabel = activePreset
    ? presetLabels[activePreset]
    : providers.find((p) => p.id === source)?.name || profile?.label;
  const [editing, setEditing] = useState<Preset>();
  const showProfile = !editing && profile !== null;
  const mode: Preset = editing ?? activePreset ?? 'manual';
  const [drafts, setDrafts] = useState<Partial<Record<Preset, Partial<Draft>>>>({});
  const [baseOverride, setBaseOverride] = useState<string>();
  const [apiKey, setApiKey] = useState('');
  const baseUrl = baseOverride ?? llmStatus?.manual.base_url ?? '';
  const saved = savedSelection(llmStatus);
  const { protocol, model, customModelInput = '', remoteModels } = { ...saved, ...drafts[mode] };
  const selectedModel = customModelInput.trim() || model;
  const localEndpoint = isLocalEndpoint(baseUrl);
  const ready = showProfile || !!(apiKey.trim() || llmStatus?.manual.has_api_key || localEndpoint);
  const changedConnection =
    protocol !== saved.protocol ||
    !!apiKey.trim() ||
    baseUrl.trim().replace(/\/+$/, '') !== (llmStatus?.manual.base_url ?? '').trim().replace(/\/+$/, '');

  function change(next?: Preset) {
    setEditing(next);
    setMsg('');
  }
  function update(patch: Partial<Draft>) {
    setDrafts((prev) => ({ ...prev, [mode]: { ...prev[mode], ...patch } }));
    setMsg('');
  }
  const modelCatalog = useMemo(() => {
    const entries = new Map<string, LLMModelOption>();
    const add = (m: LLMModelOption) => {
      if (m.id && !entries.has(m.id)) entries.set(m.id, m);
    };
    const manual = !changedConnection && providers.find((p) => p.id === 'manual');
    if (manual) {
      for (const id of manual.models) add({ id, label: manual.display_names?.[id] || id });
    } else {
      for (const m of remoteModels || []) add(m);
    }
    for (const id of llmStatus?.manual.custom_models || []) add({ id, label: id });
    add({ id: model, label: model });
    return Array.from(entries.values());
  }, [remoteModels, llmStatus, changedConnection, providers, model]);

  function formPayload() {
    return {
      mode,
      protocol,
      model: selectedModel,
      base_url: baseUrl.trim(),
      ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
    };
  }
  function probePayload() {
    if (showProfile) return { provider_id: profile.id, model: llmStatus?.model };
    // A saved provider ignores connection overrides. Only send form fields for a changed connection.
    if (changedConnection) return formPayload();
    return { provider_id: 'manual', model: selectedModel };
  }
  async function perform(action: string, run: () => Promise<string>) {
    setBusy(true);
    setMsg('');
    try {
      setMsg(await run());
    } catch (error) {
      setMsg(`${action}失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    const next = await request<PublicLLMStatus>('/api/llm/config', 'POST', {
      ...formPayload(),
      ...(changedConnection && localEndpoint && !apiKey.trim() && llmStatus?.manual.has_api_key
        ? { clear_api_key: true }
        : {}),
      // The first refresh is a preview: only persist its exact result on explicit save.
      ...(changedConnection && remoteModels ? { discovered_models: remoteModels } : {}),
      ...(customModelInput.trim()
        ? { custom_models: Array.from(new Set([...(llmStatus?.manual.custom_models || []), selectedModel])) }
        : {}),
    });
    setBaseOverride(undefined);
    setApiKey('');
    setDrafts({});
    setEditing(undefined);
    onLlmSaved(next);
    setRevision((n) => n + 1);
    window.dispatchEvent(new Event('bih:context-window-updated'));
    return '模型与 API 配置已保存';
  }
  async function refresh() {
    const payload = probePayload();
    const { models } = await request<{ models: LLMModelOption[] }>('/api/llm/models', 'POST', payload);
    if ('provider_id' in payload) {
      setRevision((n) => n + 1);
      window.dispatchEvent(new Event('bih:context-window-updated'));
    }
    // A replacement endpoint may not serve the previous default. An explicit
    // custom ID still takes priority over this selection on save and test.
    const replaceDefault = changedConnection && models.length > 0 && !models.some((m) => m.id === model);
    update({ remoteModels: models, model: replaceDefault || !model ? models[0]?.id || '' : model });
    return `已获取 ${models.length} 个可用模型`;
  }
  async function test() {
    const result = await request<{ protocol: string; model: string; latency_ms: number; reply_preview?: string }>(
      '/api/llm/test',
      'POST',
      probePayload(),
    );
    return `连通成功 · ${result.protocol} · ${result.model} · ${result.latency_ms} ms · ${result.reply_preview || 'OK'}`;
  }
  async function reloadStatus() {
    const next = await request<PublicLLMStatus>('/api/llm/config');
    if (next.active_source !== source) change();
    onLlmSaved(next);
  }
  return (
    <>
      <section className="pref-card">
        <h3>默认接口与模型</h3>
        <div className="pref-notice">
          {source
            ? `当前默认：${activeLabel} · ${llmStatus?.model} · ${llmStatus?.protocol}`
            : '尚未配置默认接口。可在此填写 API，或在下方添加服务商。'}
        </div>
        <div className="pref-choices">
          {profile && (
            <label>
              <Radio wrapLabel={false} name="model-source" checked={showProfile} disabled={busy} onChange={() => change()} />{' '}
              {profile.label}
            </label>
          )}
          <label>
            <Radio
              wrapLabel={false}
              name="model-source"
              checked={!showProfile}
              disabled={busy}
              onChange={() => change('manual')}
            />{' '}
            {presetLabels.manual}
          </label>
        </div>
        {showProfile ? (
          <small>当前接口已可用，无需填写 API 地址。在下方「服务商与可用模型」中刷新模型或批量测速。</small>
        ) : (
          <>
            {profile && <small>保存后，此接口将成为默认接口。{source !== 'env' && '原服务商仍可在会话中选择。'}</small>}
            <div className="pref-stack">
              <label>
                Base URL
                <input
                  type="url"
                  value={baseUrl}
                  disabled={busy}
                  onChange={(e) => {
                    setBaseOverride(e.target.value);
                    update({ remoteModels: undefined });
                  }}
                  placeholder="https://api.example.org/v1"
                />
              </label>
              <label>
                API Key / Auth Token
                <input
                  type="password"
                  value={apiKey}
                  disabled={busy}
                  autoComplete="off"
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    update({ remoteModels: undefined });
                  }}
                  placeholder={
                    llmStatus?.manual.has_api_key
                      ? '本地已有凭证，留空不修改'
                      : localEndpoint
                        ? '本地模型可留空'
                        : '仅保存到本机'
                  }
                />
              </label>
            </div>
            <label className="pref-row">
              接口协议
              <Select
                disabled={busy}
                value={protocol}
                onChange={(e) => update({ protocol: e.target.value as typeof protocol, remoteModels: undefined })}
              >
                <option value="anthropic">Anthropic Messages</option>
                <option value="openai">OpenAI Chat Completions</option>
              </Select>
            </label>
            <div className="pref-row">
              <label>
                模型 · {modelCatalog.length}
                <Combobox
                  aria-label="默认模型"
                  disabled={busy}
                  value={model}
                  onChange={(e) => update({ model: e.target.value, customModelInput: '' })}
                >
                  {modelCatalog.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label === m.id ? m.id : `${m.label} (${m.id})`}
                    </option>
                  ))}
                </Combobox>
              </label>
              <Button preset="secondary" disabled={busy || !ready} onClick={() => void perform('拉取', refresh)}>
                刷新模型
              </Button>
            </div>
            <label>
              自定义模型 ID
              <input
                disabled={busy}
                value={customModelInput}
                onChange={(e) => update({ customModelInput: e.target.value })}
                placeholder="可选；留空使用上方选择"
              />
            </label>
          </>
        )}
        <div className="pref-actions">
          <Button
            preset="secondary"
            disabled={busy || !ready || (!showProfile && !selectedModel)}
            onClick={() => void perform('连通', test)}
          >
            测试连通
          </Button>
          {!showProfile && (
            <Button
              preset="primary"
              disabled={busy || !ready || !selectedModel}
              onClick={() => void perform('保存', save)}
            >
              保存模型配置
            </Button>
          )}
        </div>
        {msg && <small role="status">{msg}</small>}
        <div className="llm-section-divider" />
        <ModelCenter
          revision={revision}
          activeProvider={source === 'env' ? 'default' : source ?? undefined}
          onProvidersChanged={reloadStatus}
          onProvidersLoaded={(items) => {
            setProviders(items);
            onProvidersLoaded?.(items);
          }}
        />
      </section>
    </>
  );
}
