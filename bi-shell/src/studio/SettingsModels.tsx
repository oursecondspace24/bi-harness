import { useMemo, useState } from 'react';
import type { LLMModelOption, PublicLLMStatus } from '../types';
import { Combobox, Select, Radio } from '../components/ui';
import { request } from './canvasStore';
import { ModelCenter, type Provider } from './Harness';

type Preset = PublicLLMStatus['mode'];
type Draft = {
  protocol: PublicLLMStatus['protocol'];
  model: string;
  customModelInput: string;
  remoteModels: LLMModelOption[];
};
const presetLabels = { claude_code: 'Claude Code 本地 API', manual: '手动配置 API' };

function savedSelection(status: PublicLLMStatus | null, mode: Preset) {
  if (status?.active_source === mode) return { model: status.model, protocol: status.protocol };
  const local = status?.claude_code;
  if (mode === 'claude_code')
    return {
      model: local?.selected_model || local?.default_model || '',
      protocol: local?.selected_protocol || 'anthropic',
    };
  const manual = status?.manual;
  return { model: manual?.model || manual?.custom_models[0] || '', protocol: manual?.protocol || 'openai' };
}

export function SettingsModels({
  llmStatus,
  onLlmSaved,
}: {
  llmStatus: PublicLLMStatus | null;
  onLlmSaved: (next: PublicLLMStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [revision, setRevision] = useState(0);
  const [providers, setProviders] = useState<Provider[]>([]);
  // The effective provider can be a named profile even when the last saved editor was manual.
  const source = llmStatus?.active_source;
  const activePreset = source === 'manual' || source === 'claude_code' ? source : undefined;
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
  const mode = editing ?? activePreset ?? llmStatus?.mode ?? 'manual';
  const [drafts, setDrafts] = useState<Partial<Record<Preset, Partial<Draft>>>>({});
  const [baseOverride, setBaseOverride] = useState<string>();
  const [apiKey, setApiKey] = useState('');
  const baseUrl = baseOverride ?? llmStatus?.manual.base_url ?? '';
  const saved = savedSelection(llmStatus, mode);
  const { protocol, model, customModelInput = '', remoteModels } = { ...saved, ...drafts[mode] };
  const selectedModel = customModelInput.trim() || model;
  const ready =
    showProfile ||
    (mode === 'claude_code' ? llmStatus?.claude_code.available : !!(apiKey.trim() || llmStatus?.manual.has_api_key));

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
    for (const m of remoteModels || []) add(m);
    if (mode === 'claude_code') {
      for (const m of llmStatus?.claude_code.models || []) add(m);
    } else {
      for (const id of llmStatus?.manual.custom_models || []) add({ id, label: id });
    }
    add({ id: model, label: model });
    return Array.from(entries.values());
  }, [remoteModels, llmStatus, mode, model]);

  function formPayload() {
    return {
      mode,
      protocol,
      model: selectedModel,
      ...(mode === 'manual' ? { base_url: baseUrl.trim(), ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}) } : {}),
    };
  }
  function probePayload() {
    if (showProfile) return { provider_id: profile.id, model: llmStatus?.model };
    // A saved provider ignores connection overrides. Only send form fields for a changed connection.
    if (
      protocol !== saved.protocol ||
      (mode === 'manual' && (apiKey.trim() || baseUrl.trim() !== llmStatus?.manual.base_url))
    )
      return formPayload();
    return { provider_id: mode === 'claude_code' ? 'claude' : 'manual', model: selectedModel };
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
      ...(mode === 'manual' && customModelInput.trim()
        ? { custom_models: Array.from(new Set([...(llmStatus?.manual.custom_models || []), selectedModel])) }
        : {}),
    });
    if (mode === 'manual') {
      setBaseOverride(undefined);
      setApiKey('');
    }
    setDrafts((prev) => ({ ...prev, [mode]: { remoteModels } }));
    setEditing(undefined);
    onLlmSaved(next);
    setRevision((n) => n + 1);
    return '模型与 API 配置已保存';
  }
  async function refresh() {
    const payload = probePayload();
    const { models } = await request<{ models: LLMModelOption[] }>('/api/llm/models', 'POST', payload);
    if ('provider_id' in payload) setRevision((n) => n + 1);
    update({ remoteModels: models, model: model || models[0]?.id || '' });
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
        <h3>默认模型</h3>
        <div className="pref-notice">
          {source
            ? `当前默认：${activeLabel} · ${llmStatus?.model} · ${llmStatus?.protocol}`
            : '尚未配置默认模型。可在此设置接口，或在下方添加服务商。'}
        </div>
        <div className="pref-choices">
          {profile && (
            <label>
              <Radio name="model-source" checked={showProfile} disabled={busy} onChange={() => change()} />{' '}
              {profile.label}
            </label>
          )}
          {(['claude_code', 'manual'] as const).map((id) => (
            <label key={id}>
              <Radio
                name="model-source"
                checked={!showProfile && mode === id}
                disabled={busy}
                onChange={() => change(id)}
              />{' '}
              {presetLabels[id]}
            </label>
          ))}
        </div>
        {showProfile ? (
          <small>当前接口已可用，无需填写手动配置。在下方「模型管理」中刷新模型或批量测速。</small>
        ) : (
          <>
            {profile && <small>保存后，此接口将成为默认接口。{source !== 'env' && '原服务商仍可在会话中选择。'}</small>}
            {mode === 'claude_code' ? (
              <small>
                {llmStatus?.claude_code.available
                  ? `已读取本地接口 · ${llmStatus.claude_code.base_url}`
                  : '未检测到 Claude Code 本地接口，可切换至手动配置。'}
              </small>
            ) : (
              <div className="pref-stack">
                <label>
                  Base URL
                  <input
                    type="url"
                    value={baseUrl}
                    disabled={busy}
                    onChange={(e) => {
                      setBaseOverride(e.target.value);
                      update({ remoteModels: [] });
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
                      update({ remoteModels: [] });
                    }}
                    placeholder={llmStatus?.manual.has_api_key ? '本地已有凭证，留空不修改' : '仅保存到本机'}
                  />
                </label>
              </div>
            )}
            <label className="pref-row">
              接口协议
              <Select
                disabled={busy}
                value={protocol}
                onChange={(e) => update({ protocol: e.target.value as typeof protocol, remoteModels: [] })}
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
              <button className="cdx-btn" disabled={busy || !ready} onClick={() => void perform('拉取', refresh)}>
                刷新模型
              </button>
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
          <button
            className="cdx-btn"
            disabled={busy || !ready || (!showProfile && !selectedModel)}
            onClick={() => void perform('连通', test)}
          >
            测试连通
          </button>
          {!showProfile && (
            <button
              className="cdx-btn cdx-btn-dark"
              disabled={busy || !ready || !selectedModel}
              onClick={() => void perform('保存', save)}
            >
              保存模型配置
            </button>
          )}
        </div>
        {msg && <small role="status">{msg}</small>}
      </section>
      <section className="pref-card">
        <ModelCenter revision={revision} onProvidersChanged={reloadStatus} onProvidersLoaded={setProviders} />
      </section>
    </>
  );
}
