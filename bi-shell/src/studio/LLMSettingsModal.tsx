import { useEffect, useMemo, useState } from 'react';
import type { LLMModelOption, PublicLLMStatus } from '../types';
import { NativeDialog } from './NativeDialog';

interface LLMSettingsModalProps {
  open: boolean;
  status: PublicLLMStatus | null;
  onClose: () => void;
  onSaved: (next: PublicLLMStatus) => void;
}

export function LLMSettingsModal({ open, status, onClose, onSaved }: LLMSettingsModalProps) {
  const [mode, setMode] = useState<'claude_code' | 'manual'>('claude_code');
  const [protocol, setProtocol] = useState<'anthropic' | 'openai'>('anthropic');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [customModelInput, setCustomModelInput] = useState('');
  const [modelSearch, setModelSearch] = useState('');
  const [remoteModels, setRemoteModels] = useState<LLMModelOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null);
  const [fetchMsg, setFetchMsg] = useState<string>('');

  useEffect(() => {
    if (!open || !status) return;
    setMode(status.mode);
    setProtocol(status.mode === 'claude_code' ? status.protocol : status.manual.protocol || 'openai');
    setBaseUrl(status.manual.base_url || '');
    setApiKey('');
    setModel(status.model || status.claude_code.default_model || 'gpt-4o-mini');
    setTestResult(null);
    setFetchMsg('');
  }, [open, status]);

  const modelCatalog = useMemo(() => {
    const seen = new Set<string>();
    const list: LLMModelOption[] = [];
    const add = (m: LLMModelOption) => {
      if (!m.id || seen.has(m.id)) return;
      seen.add(m.id);
      list.push(m);
    };
    for (const m of remoteModels) add(m);
    for (const m of status?.claude_code.models || []) add(m);
    for (const cm of status?.manual.custom_models || []) add({ id: cm, label: cm, description: '自定义模型' });
    if (model && !seen.has(model)) add({ id: model, label: model, description: '当前选中' });
    const q = modelSearch.trim().toLowerCase();
    return q ? list.filter((m) => `${m.id} ${m.label} ${m.description || ''}`.toLowerCase().includes(q)) : list;
  }, [remoteModels, status, model, modelSearch]);

  const buildPayload = () => ({
    mode,
    protocol,
    model: customModelInput.trim() || model,
    ...(mode === 'manual'
      ? {
          base_url: baseUrl.trim(),
          ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
        }
      : {}),
  });

  const handleSave = async () => {
    setBusy(true);
    try {
      const payload = buildPayload();
      const customList = Array.from(
        new Set([...(status?.manual.custom_models || []), ...(customModelInput.trim() ? [customModelInput.trim()] : [])]),
      );
      const r = await fetch('/api/llm/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, custom_models: customList }),
      });
      if (r.ok) {
        const next: PublicLLMStatus = await r.json();
        setCustomModelInput('');
        setApiKey('');
        onSaved(next);
        onClose();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleFetchModels = async () => {
    setBusy(true);
    setFetchMsg('');
    try {
      const r = await fetch('/api/llm/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload()),
      });
      const data = await r.json();
      if (data.ok && Array.isArray(data.models)) {
        setRemoteModels(data.models);
        setFetchMsg(`已从 ${data.url} 拉取 ${data.count} 个可用模型`);
      } else {
        setFetchMsg(`拉取失败：${data.error || '未知错误'}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      const r = await fetch('/api/llm/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload()),
      });
      setTestResult(await r.json());
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      title="模型与本地 API 接入配置"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="bih-btn" disabled={busy} onClick={() => void handleTest()}>
            测试连通
          </button>
          <button type="button" className="bih-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="bih-btn bih-btn-primary" disabled={busy} onClick={() => void handleSave()}>
            {busy ? '保存中...' : '保存配置'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <button
          type="button"
          className={`bih-btn ${mode === 'claude_code' ? 'bih-btn-primary' : ''}`}
          onClick={() => {
            setMode('claude_code');
            setProtocol('anthropic');
            if (!model && status?.claude_code.default_model) setModel(status.claude_code.default_model);
          }}
        >
          Claude Code / Codex 本地 API
        </button>
        <button
          type="button"
          className={`bih-btn ${mode === 'manual' ? 'bih-btn-primary' : ''}`}
          onClick={() => {
            setMode('manual');
            if (!protocol) setProtocol('openai');
          }}
        >
          手动配置 API
        </button>
      </div>

      {mode === 'claude_code' ? (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: '10px',
            background: 'var(--bih-surface-muted)',
            border: '1px solid var(--bih-border)',
            fontSize: '12.5px',
          }}
        >
          <div>
            <strong>状态：</strong>
            {status?.claude_code.available ? (
              <span style={{ color: 'var(--bih-positive)', fontWeight: 700 }}>
                已自动读取 ~/.claude/settings.json &amp; ~/.codex/config.toml
              </span>
            ) : (
              <span style={{ color: 'var(--bih-warning)' }}>未检测到本地代理配置，请切到「手动配置 API」</span>
            )}
          </div>
          {status?.claude_code.available && (
            <div style={{ marginTop: '4px', color: 'var(--bih-text-muted)' }}>
              地址：<code>{status.claude_code.base_url}</code> · 凭证：<code>{status.claude_code.key_hint}</code>（仅后端本地读取）
            </div>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
            Base URL：
            <input
              type="url"
              className="bih-input"
              style={{ width: '100%', marginTop: '4px' }}
              placeholder="http://127.0.0.1:8522 或 https://api.openai.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
          <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
            API Key / Auth Token（本地持久化到 gitignored <code>.bih_llm.json</code>）：
            <input
              type="password"
              className="bih-input"
              style={{ width: '100%', marginTop: '4px' }}
              placeholder={status?.manual.has_api_key ? `已保存 (${status.manual.key_hint})，留空保持不变` : 'sk-...'}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        </div>
      )}

      <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
        接口协议：
        <select
          className="bih-select"
          style={{ width: '100%', marginTop: '4px' }}
          value={protocol}
          onChange={(e) => setProtocol(e.target.value as 'anthropic' | 'openai')}
        >
          <option value="anthropic">Anthropic Messages (/v1/messages · Claude Code 默认)</option>
          <option value="openai">OpenAI Chat Completions (/v1/chat/completions)</option>
        </select>
      </label>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '12.5px', fontWeight: 600 }}>选择模型（共 {modelCatalog.length} 个）：</span>
          <button type="button" className="bih-btn" style={{ padding: '3px 10px', fontSize: '12px' }} disabled={busy} onClick={() => void handleFetchModels()}>
            拉取远程 /v1/models
          </button>
        </div>
        <input
          type="search"
          className="bih-input"
          placeholder="筛选模型名称（如 Sonnet / Opus / GPT / DeepSeek）..."
          value={modelSearch}
          onChange={(e) => setModelSearch(e.target.value)}
        />
        <select
          className="bih-select"
          style={{ width: '100%' }}
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            setCustomModelInput('');
          }}
        >
          {modelCatalog.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label === m.id ? m.id : `${m.label} (${m.id})`}
            </option>
          ))}
        </select>
        <input
          type="text"
          className="bih-input"
          placeholder="或手填任意自定义模型 ID（填写后优先使用）"
          value={customModelInput}
          onChange={(e) => setCustomModelInput(e.target.value)}
        />
        {fetchMsg && <div style={{ fontSize: '12px', color: 'var(--bih-text-muted)' }}>{fetchMsg}</div>}
      </div>

      {testResult && (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: '10px',
            fontSize: '12.5px',
            background: testResult.ok ? 'var(--bih-positive-bg)' : 'var(--bih-negative-bg)',
            color: testResult.ok ? 'var(--bih-positive)' : 'var(--bih-negative)',
          }}
        >
          {testResult.ok ? (
            <>
              <strong>连通成功</strong>（{String(testResult.protocol)} · {String(testResult.model)} ·{' '}
              {String(testResult.latency_ms)} ms）— 回复：{String(testResult.reply_preview || 'OK')}
            </>
          ) : (
            <>
              <strong>连通失败</strong>：{String(testResult.error)}
            </>
          )}
        </div>
      )}
    </NativeDialog>
  );
}
