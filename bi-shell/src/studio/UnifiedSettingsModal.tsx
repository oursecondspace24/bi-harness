import { useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch } from '../platform/bridge';
import type { LLMModelOption, PublicLLMStatus, UIStateConfig } from '../types';
import { ModelCenter, UpdatePanel } from './Harness';
import { NativeDialog } from './NativeDialog';

interface SkillInfo {
  name: string;
  scope?: string;
  title: string;
  description?: string;
  has_macros?: boolean;
}

interface McpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  source?: string;
}

interface UnifiedSettingsModalProps {
  open: boolean;
  initialSection?: 'llm' | 'general' | 'skills_mcp';
  llmStatus: PublicLLMStatus | null;
  onClose: () => void;
  onLlmSaved: (next: PublicLLMStatus) => void;
  layout: UIStateConfig;
  updateLayout: (patch: Partial<UIStateConfig>) => void;
  onGlobalSaved?: () => void;
}

export function UnifiedSettingsModal({
  open,
  initialSection = 'llm',
  llmStatus,
  onClose,
  onLlmSaved,
  onGlobalSaved,
  layout,
  updateLayout,
}: UnifiedSettingsModalProps) {
  const [section, setSection] = useState<'llm' | 'general' | 'skills_mcp' | 'layout'>(initialSection);

  // LLM state
  const [mode, setMode] = useState<'claude_code' | 'manual'>('claude_code');
  const [protocol, setProtocol] = useState<'anthropic' | 'openai'>('anthropic');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [customModelInput, setCustomModelInput] = useState('');
  const [modelSearch, setModelSearch] = useState('');
  const [remoteModels, setRemoteModels] = useState<LLMModelOption[]>([]);
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null);
  const [fetchMsg, setFetchMsg] = useState('');

  // Global / Skills / MCP state
  const [sharedDir, setSharedDir] = useState('');
  const [extra, setExtra] = useState({ mcp_client: false, mcp_server: false, swarm_concurrency: 3, swarm_limit: 8 });
  const [defaultPerm, setDefaultPerm] = useState<'strict' | 'auto_write' | 'full'>('strict');
  const [defaultEditor, setDefaultEditor] = useState<'code' | 'cursor' | 'system'>('code');
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<Record<string, McpServerEntry>>({});
  const [mcpTools, setMcpTools] = useState<Record<string, Array<{ name: string; description: string }>>>({});
  const [newName, setNewName] = useState('');
  const [newCmd, setNewCmd] = useState('');
  const [newArgs, setNewArgs] = useState('');

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const statusRef = useRef(llmStatus);
  statusRef.current = llmStatus;
  useEffect(() => {
    if (!open) return;
    const llmStatus = statusRef.current;
    setSection(initialSection);
    setMsg(null);
    setTestResult(null);
    setFetchMsg('');
    setRemoteModels([]);
    setCustomModelInput('');
    setModelSearch('');

    if (llmStatus) {
      setMode(llmStatus.mode);
      setProtocol(llmStatus.mode === 'claude_code' ? llmStatus.protocol : llmStatus.manual.protocol || 'openai');
      setBaseUrl(llmStatus.manual.base_url || '');
      setApiKey('');
      setModel(llmStatus.model || llmStatus.claude_code.default_model || 'gpt-4o-mini');
    }

    void (async () => {
      try {
        const [rSet, rMcp] = await Promise.all([apiFetch('/api/settings/global'), apiFetch('/api/mcp/servers')]);
        if (rSet.ok) {
          const d = await rSet.json();
          setExtra({
            mcp_client: d.settings.mcp_client,
            mcp_server: d.settings.mcp_server,
            swarm_concurrency: d.settings.swarm_concurrency,
            swarm_limit: d.settings.swarm_limit,
          });
          setSharedDir(d.settings?.shared_knowledge_dir || '');
          setDefaultPerm(d.settings?.default_permission_mode || 'strict');
          setDefaultEditor(d.settings?.default_editor || 'code');
          setSkills(d.skills || []);
        }
        if (rMcp.ok) {
          const d = await rMcp.json();
          setMcpServers(d.servers || {});
          setMcpTools(d.cached_tools || {});
        }
      } catch {
        // ignore
      }
    })();
  }, [open, initialSection]);

  const modelCatalog = useMemo(() => {
    const seen = new Set<string>();
    const list: LLMModelOption[] = [];
    const add = (m: LLMModelOption) => {
      if (!m.id || seen.has(m.id)) return;
      seen.add(m.id);
      list.push(m);
    };
    for (const m of remoteModels) add(m);
    if (mode === 'claude_code') {
      for (const m of llmStatus?.claude_code.models || []) add(m);
    } else {
      for (const cm of llmStatus?.manual.custom_models || []) add({ id: cm, label: cm, description: '自定义模型' });
    }
    if (model && !seen.has(model)) add({ id: model, label: model, description: '当前选中' });
    const q = modelSearch.trim().toLowerCase();
    return q ? list.filter((m) => `${m.id} ${m.label} ${m.description || ''}`.toLowerCase().includes(q)) : list;
  }, [remoteModels, llmStatus, mode, model, modelSearch]);

  const buildLlmPayload = () => ({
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

  const handleSaveLlm = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const payload = buildLlmPayload();
      const customList = Array.from(
        new Set([
          ...(llmStatus?.manual.custom_models || []),
          ...(customModelInput.trim() ? [customModelInput.trim()] : []),
        ]),
      );
      const r = await apiFetch('/api/llm/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, custom_models: customList }),
      });
      if (r.ok) {
        const next: PublicLLMStatus = await r.json();
        setCustomModelInput('');
        setApiKey('');
        onLlmSaved(next);
        setMsg('模型与 API 配置已保存');
      } else {
        const error = await r.json();
        setMsg(`保存失败：${error.message || error.detail || r.status}`);
      }
    } catch (e) {
      setMsg(`保存失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleFetchModels = async () => {
    setBusy(true);
    setFetchMsg('');
    try {
      const r = await apiFetch('/api/llm/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildLlmPayload()),
      });
      const data = await r.json();
      if (data.ok && Array.isArray(data.models)) {
        setRemoteModels(data.models);
        if (!model && data.models.length) setModel(data.models[0].id);
        setFetchMsg(`已从 ${data.url} 拉取 ${data.count} 个可用模型`);
      } else {
        setFetchMsg(`拉取失败：${data.error || '未知错误'}`);
      }
    } catch (e) {
      setFetchMsg(`拉取失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleTestLlm = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      const r = await apiFetch('/api/llm/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildLlmPayload()),
      });
      setTestResult(await r.json());
    } catch (e) {
      setMsg(`测试失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGeneral = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch('/api/settings/global', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...extra,
          shared_knowledge_dir: sharedDir,
          default_permission_mode: defaultPerm,
          default_editor: defaultEditor,
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      setSkills(d.skills || []);
      setMsg('已保存至 ~/.bi-harness/settings.json');
      onGlobalSaved?.();
    } catch (e) {
      setMsg(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleImportLocalMcp = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch('/api/mcp/import-local', { method: 'POST' });
      const d = await r.json();
      setMcpServers(d.servers || {});
      setMsg(
        d.imported?.length
          ? `已从 Claude Code / Codex 导入 ${d.imported.length} 个 MCP Server：${d.imported.join(', ')}`
          : '未发现新的可导入 stdio MCP Server。',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleAddMcp = async () => {
    if (!newName.trim() || !newCmd.trim()) return;
    const next: Record<string, McpServerEntry> = {
      ...mcpServers,
      [newName.trim()]: {
        command: newCmd.trim(),
        args: newArgs.trim() ? newArgs.trim().split(/\s+/) : [],
        env: {},
        enabled: true,
        source: 'manual',
      },
    };
    const r = await apiFetch('/api/mcp/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ servers: next }),
    });
    if (r.ok) {
      setMcpServers((await r.json()).servers || {});
      setNewName('');
      setNewCmd('');
      setNewArgs('');
      setMsg('已保存至 ~/.bi-harness/mcp.json');
    }
  };

  const handleDiscoverMcp = async (name: string) => {
    setBusy(true);
    setMsg(`正在探测 ${name} 的 MCP 工具...`);
    try {
      const r = await apiFetch(`/api/mcp/servers/${encodeURIComponent(name)}/discover`, { method: 'POST' });
      const d = await r.json();
      if (d.ok) {
        setMcpTools((prev) => ({ ...prev, [name]: d.tools || [] }));
        setMsg(`已加载 ${name} 的 ${d.count} 个工具`);
      } else {
        setMsg(`探测失败：${d.error || '未知错误'}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMcp = async (name: string) => {
    const cur = mcpServers[name];
    if (!cur) return;
    const next = { ...mcpServers, [name]: { ...cur, enabled: !cur.enabled } };
    const r = await apiFetch('/api/mcp/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ servers: next }),
    });
    if (r.ok) setMcpServers((await r.json()).servers || {});
  };

  const handleDeleteMcp = async (name: string) => {
    const next = { ...mcpServers };
    delete next[name];
    const r = await apiFetch('/api/mcp/servers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ servers: next }),
    });
    if (r.ok) setMcpServers((await r.json()).servers || {});
  };

  return (
    <NativeDialog
      open={open}
      title="BI Harness 设置"
      onClose={onClose}
      footer={
        <>
          {section === 'llm' && (
            <button type="button" className="cdx-btn" disabled={busy} onClick={() => void handleTestLlm()}>
              测试连通
            </button>
          )}
          <button type="button" className="cdx-btn" onClick={onClose}>
            关闭
          </button>
          {section === 'llm' && (
            <button type="button" className="cdx-btn cdx-btn-dark" disabled={busy} onClick={() => void handleSaveLlm()}>
              {busy ? '保存中...' : '保存模型配置'}
            </button>
          )}
          {section === 'general' && (
            <button
              type="button"
              className="cdx-btn cdx-btn-dark"
              disabled={busy}
              onClick={() => void handleSaveGeneral()}
            >
              {busy ? '保存中...' : '保存全局设置'}
            </button>
          )}
        </>
      }
    >
      <div className="cdx-settings-shell">
        <nav className="cdx-settings-nav" aria-label="设置分类">
          <button
            type="button"
            className={`cdx-settings-nav-item ${section === 'llm' ? 'active' : ''}`}
            onClick={() => {
              setSection('llm');
              setMsg(null);
            }}
          >
            模型与本地 API
          </button>
          <button
            type="button"
            className={`cdx-settings-nav-item ${section === 'general' ? 'active' : ''}`}
            onClick={() => {
              setSection('general');
              setMsg(null);
            }}
          >
            全局知识与权限
          </button>
          <button
            type="button"
            className={`cdx-settings-nav-item ${section === 'skills_mcp' ? 'active' : ''}`}
            onClick={() => {
              setSection('skills_mcp');
              setMsg(null);
            }}
          >
            Skills 与 MCP
          </button>
          <button
            className={`cdx-settings-nav-item ${section === 'layout' ? 'active' : ''}`}
            onClick={() => {
              setSection('layout');
              setMsg(null);
            }}
          >
            外观与布局
          </button>
        </nav>

        <div className="cdx-settings-pane">
          {msg && (
            <div className="cdx-notice" role="status">
              {msg}
            </div>
          )}
          {section === 'layout' && (
            <div>
              <strong>项目布局</strong>
              <p>更改即时生效并自动保存。窄窗口会优先保留画布空间。</p>
              <label className="prop">
                展开左侧资源
                <input
                  type="checkbox"
                  checked={layout.left_open}
                  onChange={(e) => updateLayout({ left_open: e.target.checked })}
                />
              </label>
              <label className="prop">
                展开右侧面板
                <input
                  type="checkbox"
                  checked={layout.right_open}
                  onChange={(e) => updateLayout({ right_open: e.target.checked })}
                />
              </label>
              <label className="prop">
                会话与属性面板宽度
                <div className="layout-width">
                  <input
                    type="range"
                    min={320}
                    max={600}
                    value={layout.right_width}
                    onChange={(e) => updateLayout({ right_width: Number(e.target.value) })}
                  />
                  {layout.right_width} px
                </div>
              </label>
              <button
                className="cdx-btn"
                onClick={() =>
                  updateLayout({
                    left_width: 268,
                    left_open: false,
                    right_width: 420,
                    right_open: true,
                    right_panel: 'agent',
                  })
                }
              >
                恢复默认布局
              </button>
            </div>
          )}

          {section === 'llm' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {open && <ModelCenter />}
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  className={`cdx-btn ${mode === 'claude_code' ? 'cdx-btn-dark' : ''}`}
                  onClick={() => {
                    setMode('claude_code');
                    setProtocol('anthropic');
                    if (mode !== 'claude_code') {
                      setRemoteModels([]);
                      setCustomModelInput('');
                      setModelSearch('');
                      setModel(llmStatus?.claude_code.default_model || '');
                    }
                  }}
                >
                  Claude Code 本地 API
                </button>
                <button
                  type="button"
                  className={`cdx-btn ${mode === 'manual' ? 'cdx-btn-dark' : ''}`}
                  onClick={() => {
                    if (mode !== 'manual') {
                      setMode('manual');
                      setProtocol(llmStatus?.manual.protocol || 'openai');
                      setRemoteModels([]);
                      setCustomModelInput('');
                      setModelSearch('');
                      setModel(llmStatus?.manual.model || '');
                    }
                  }}
                >
                  手动配置 API
                </button>
              </div>

              {mode === 'claude_code' ? (
                <div className="cdx-muted-box">
                  <div>
                    <strong>本地代理状态：</strong>
                    {llmStatus?.claude_code.available ? (
                      <span style={{ color: '#15803d', fontWeight: 600 }}>已读取 ~/.claude/settings.json</span>
                    ) : (
                      <span style={{ color: '#b45309' }}>未检测到本地代理配置，可切至「手动配置 API」</span>
                    )}
                  </div>
                  {llmStatus?.claude_code.available && (
                    <div style={{ marginTop: '4px', fontSize: '11.5px', color: '#6b7280' }}>
                      地址：<code>{llmStatus.claude_code.base_url}</code> · 凭证：
                      <code>{llmStatus.claude_code.key_hint}</code>
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <label className="cdx-field">
                    <span>Base URL</span>
                    <input
                      type="url"
                      className="cdx-input"
                      placeholder="http://127.0.0.1:8522 或 https://api.openai.com/v1"
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                    />
                  </label>
                  <label className="cdx-field">
                    <span>API Key / Auth Token（仅存本地 gitignored .bih_llm.json）</span>
                    <input
                      type="password"
                      className="cdx-input"
                      placeholder={
                        llmStatus?.manual.has_api_key ? `已保存 (${llmStatus.manual.key_hint})，留空不变` : 'sk-...'
                      }
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                  </label>
                </div>
              )}

              <label className="cdx-field">
                <span>接口协议</span>
                <select
                  className="cdx-select"
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value as 'anthropic' | 'openai')}
                >
                  <option value="anthropic">Anthropic Messages (/v1/messages · Claude Code 默认)</option>
                  <option value="openai">OpenAI Chat Completions (/v1/chat/completions)</option>
                </select>
              </label>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12px', fontWeight: 600 }}>选择模型（共 {modelCatalog.length} 个）</span>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-sm"
                    disabled={busy}
                    onClick={() => void handleFetchModels()}
                  >
                    拉取 /v1/models
                  </button>
                </div>
                <input
                  type="search"
                  className="cdx-input"
                  placeholder="搜索模型名称（Opus / Sonnet / GPT / DeepSeek）..."
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                />
                <select
                  className="cdx-select"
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
                  className="cdx-input"
                  placeholder="或手动输入自定义模型 ID（留空则使用上方选中项）"
                  value={customModelInput}
                  onChange={(e) => setCustomModelInput(e.target.value)}
                />
                {fetchMsg && <div style={{ fontSize: '11.5px', color: '#4b5563' }}>{fetchMsg}</div>}
              </div>

              {testResult && (
                <div
                  className="cdx-muted-box"
                  style={{
                    borderColor: testResult.ok ? '#86efac' : '#fca5a5',
                    background: testResult.ok ? '#f0fdf4' : '#fef2f2',
                  }}
                >
                  {testResult.ok ? (
                    <div style={{ color: '#15803d', fontSize: '12px' }}>
                      <strong>连通成功</strong>（{String(testResult.protocol)} · {String(testResult.model)} ·{' '}
                      {String(testResult.latency_ms)}ms）
                      <div style={{ marginTop: '3px', color: '#374151' }}>
                        回复预览：{String(testResult.reply_preview || 'OK')}
                      </div>
                    </div>
                  ) : (
                    <div style={{ color: '#b91c1c', fontSize: '12px' }}>
                      <strong>连通失败：</strong> {String(testResult.error || '未知错误')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {section === 'general' && <UpdatePanel />}
          {section === 'general' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <label className="cdx-field">
                <span>团队共享知识库路径（含 shared/ 与 skills/）</span>
                <input
                  type="text"
                  className="cdx-input"
                  style={{ fontFamily: 'var(--bih-font-mono)' }}
                  value={sharedDir}
                  onChange={(e) => setSharedDir(e.target.value)}
                  placeholder="留空默认使用 ~/.bi-harness/shared 与 ~/.bi-harness/skills"
                />
              </label>

              <label className="cdx-field">
                <span>Harness 默认权限</span>
                <select
                  className="cdx-select"
                  value={defaultPerm}
                  onChange={(e) => setDefaultPerm(e.target.value as 'strict' | 'auto_write' | 'full')}
                >
                  <option value="strict">Request · 谨慎审批（写文件与运行脚本/MCP 均确认）</option>
                  <option value="auto_write">Auto · 项目内编辑免确认，运行命令、删除与写库先确认</option>
                  <option value="full">Full · 当前系统用户能访问的文件和命令均免审批</option>
                </select>
              </label>

              <label className="cdx-field">
                <span>蜂群最大并发数</span>
                <input
                  type="number"
                  className="cdx-input"
                  min={1}
                  max={32}
                  value={extra.swarm_concurrency}
                  onChange={(e) => setExtra({ ...extra, swarm_concurrency: Number(e.target.value) })}
                />
              </label>
              <label className="cdx-field">
                <span>蜂群任务总量上限</span>
                <input
                  className="cdx-input"
                  type="number"
                  min={1}
                  max={32}
                  value={extra.swarm_limit}
                  onChange={(e) => setExtra({ ...extra, swarm_limit: Number(e.target.value) })}
                />
              </label>
              <label className="cdx-field">
                <span>外部代码编辑器</span>
                <select
                  className="cdx-select"
                  value={defaultEditor}
                  onChange={(e) => setDefaultEditor(e.target.value as 'code' | 'cursor' | 'system')}
                >
                  <option value="code">VS Code (`code`)</option>
                  <option value="cursor">Cursor (`cursor`)</option>
                  <option value="system">系统默认</option>
                </select>
              </label>

              <div className="cdx-muted-box" style={{ fontSize: '12px', color: '#6b7280' }}>
                <div>
                  全局目录：<code>~/.bi-harness/</code>
                </div>
                <div style={{ marginTop: '4px' }}>
                  自动上下文压缩阈值：<strong>75%</strong>（可在对话输入框右下角圆环一键手动触发 <code>/compact</code>
                  ，归档保存在 <code>.bih/chat_archive.jsonl</code>）。
                </div>
              </div>
            </div>
          )}

          {section === 'skills_mcp' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <label>
                <input
                  type="checkbox"
                  checked={extra.mcp_client}
                  onChange={(e) => setExtra({ ...extra, mcp_client: e.target.checked })}
                />{' '}
                MCP Client · 允许 Harness 调用外部工具
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={extra.mcp_server}
                  onChange={(e) => setExtra({ ...extra, mcp_server: e.target.checked })}
                />{' '}
                MCP Server · 允许其他客户端操作项目
              </label>
              <button className="cdx-btn" onClick={() => void handleSaveGeneral()}>
                保存 MCP 开关
              </button>
              <div>
                <div style={{ fontSize: '12.5px', fontWeight: 700, marginBottom: '6px' }}>
                  已发现领域 Skills ({skills.length})
                </div>
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    maxHeight: '150px',
                    overflowY: 'auto',
                  }}
                >
                  {skills.map((s) => (
                    <div key={`${s.scope}_${s.name}`} className="cdx-muted-box" style={{ padding: '7px 10px' }}>
                      <div
                        style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', fontWeight: 600 }}
                      >
                        <span>{s.title || s.name}</span>
                        <span style={{ color: '#6b7280', fontWeight: 400 }}>{s.scope || 'builtin'}</span>
                      </div>
                      {s.description && (
                        <div style={{ fontSize: '11.5px', color: '#6b7280', marginTop: '2px' }}>{s.description}</div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '6px',
                  }}
                >
                  <span style={{ fontSize: '12.5px', fontWeight: 700 }}>
                    外部 MCP Servers ({Object.keys(mcpServers).length})
                  </span>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-sm"
                    disabled={busy}
                    onClick={() => void handleImportLocalMcp()}
                  >
                    从 Claude / Codex 导入
                  </button>
                </div>

                {Object.entries(mcpServers).map(([name, srv]) => (
                  <div key={name} className="cdx-muted-box" style={{ padding: '8px 10px', marginBottom: '6px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <div>
                        <strong style={{ fontSize: '12px' }}>{name}</strong>{' '}
                        <code style={{ fontSize: '11px', color: '#6b7280' }}>
                          {srv.command} {(srv.args || []).join(' ')}
                        </code>
                      </div>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          type="button"
                          className="cdx-btn cdx-btn-sm"
                          onClick={() => void handleDiscoverMcp(name)}
                        >
                          探测
                        </button>
                        <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => void handleToggleMcp(name)}>
                          {srv.enabled ? '禁用' : '启用'}
                        </button>
                        <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => void handleDeleteMcp(name)}>
                          删除
                        </button>
                      </div>
                    </div>
                    {mcpTools[name]?.length ? (
                      <div style={{ fontSize: '11px', color: '#15803d', marginTop: '4px' }}>
                        已发现 {mcpTools[name].length} 个工具：
                        {mcpTools[name]
                          .slice(0, 5)
                          .map((t) => t.name)
                          .join(', ')}
                      </div>
                    ) : null}
                  </div>
                ))}

                <div
                  style={{ display: 'grid', gridTemplateColumns: '110px 110px 1fr auto', gap: '6px', marginTop: '8px' }}
                >
                  <input
                    className="cdx-input"
                    placeholder="名称"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  <input
                    className="cdx-input"
                    placeholder="命令 (npx/uvx)"
                    value={newCmd}
                    onChange={(e) => setNewCmd(e.target.value)}
                  />
                  <input
                    className="cdx-input"
                    placeholder="参数 (空格分隔)"
                    value={newArgs}
                    onChange={(e) => setNewArgs(e.target.value)}
                  />
                  <button type="button" className="cdx-btn cdx-btn-dark cdx-btn-sm" onClick={() => void handleAddMcp()}>
                    添加
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </NativeDialog>
  );
}
