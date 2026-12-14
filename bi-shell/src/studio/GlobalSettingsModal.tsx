import { useEffect, useState } from 'react';
import { NativeDialog } from './NativeDialog';
import { apiFetch } from '../platform/bridge';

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

interface GlobalSettingsModalProps {
  open: boolean;
  onClose: () => void;
  onSaved?: () => void;
}

export function GlobalSettingsModal({ open, onClose, onSaved }: GlobalSettingsModalProps) {
  const [tab, setTab] = useState<'general' | 'skills' | 'mcp'>('general');
  const [sharedDir, setSharedDir] = useState('');
  const [defaultPerm, setDefaultPerm] = useState<'strict' | 'auto_write' | 'auto_all'>('strict');
  const [defaultEditor, setDefaultEditor] = useState<'code' | 'cursor' | 'system'>('code');
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<Record<string, McpServerEntry>>({});
  const [mcpTools, setMcpTools] = useState<Record<string, Array<{ name: string; description: string }>>>({});
  const [newName, setNewName] = useState('');
  const [newCmd, setNewCmd] = useState('');
  const [newArgs, setNewArgs] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const loadAll = async () => {
    setBusy(true);
    try {
      const [rSet, rMcp] = await Promise.all([apiFetch('/api/settings/global'), apiFetch('/api/mcp/servers')]);
      if (rSet.ok) {
        const d = await rSet.json();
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
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (open) {
      setMsg(null);
      void loadAll();
    }
  }, [open]);

  const handleSaveGeneral = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiFetch('/api/settings/global', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shared_knowledge_dir: sharedDir,
          default_permission_mode: defaultPerm,
          default_editor: defaultEditor,
        }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      setSkills(d.skills || []);
      setMsg('已保存至 ~/.bi-harness/settings.json');
      onSaved?.();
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
          : '未发现新的可导入 stdio MCP Server（已全部在 ~/.bi-harness/mcp.json 中或未配置）。',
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
      const d = await r.json();
      setMcpServers(d.servers || {});
      setNewName('');
      setNewCmd('');
      setNewArgs('');
      setMsg('已保存至 ~/.bi-harness/mcp.json');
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

  const handleDiscoverMcp = async (name: string) => {
    setBusy(true);
    setMsg(`正在探测 ${name} 的 MCP 工具...`);
    try {
      const r = await apiFetch(`/api/mcp/servers/${encodeURIComponent(name)}/discover`, { method: 'POST' });
      const d = await r.json();
      if (d.ok) {
        setMcpTools((prev) => ({ ...prev, [name]: d.tools || [] }));
        setMsg(`已加载 ${name} 的 ${d.count} 个工具（Agent 对话中审批后即可调用）`);
      } else {
        setMsg(`探测 ${name} 失败：${d.error || '未知错误'}`);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      title="全局设置 · Skills · MCP（~/.bi-harness/）"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="bih-btn" onClick={onClose}>
            关闭
          </button>
          {tab === 'general' && (
            <button type="button" className="bih-btn bih-btn-primary" disabled={busy} onClick={() => void handleSaveGeneral()}>
              保存全局设置
            </button>
          )}
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', minWidth: '540px' }}>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button type="button" className={`bih-btn ${tab === 'general' ? 'bih-btn-primary' : ''}`} onClick={() => setTab('general')}>
            全局知识与权限
          </button>
          <button type="button" className={`bih-btn ${tab === 'skills' ? 'bih-btn-primary' : ''}`} onClick={() => setTab('skills')}>
            领域 Skills ({skills.length})
          </button>
          <button type="button" className={`bih-btn ${tab === 'mcp' ? 'bih-btn-primary' : ''}`} onClick={() => setTab('mcp')}>
            外部 MCP ({Object.keys(mcpServers).length})
          </button>
        </div>

        {msg && (
          <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--bih-accent-soft)', color: 'var(--bih-accent)', fontSize: '12px' }}>
            {msg}
          </div>
        )}

        {tab === 'general' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
              团队共享知识库路径（可选，指向团队 Git 同步目录，含 shared/ 与 skills/）：
              <input
                type="text"
                className="bih-input"
                style={{ width: '100%', marginTop: '6px', fontFamily: 'var(--bih-font-mono)', fontSize: '12px' }}
                value={sharedDir}
                onChange={(e) => setSharedDir(e.target.value)}
                placeholder="留空则默认使用 ~/.bi-harness/shared 与 ~/.bi-harness/skills"
              />
            </label>

            <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
              新目录默认 Agent 执行权限档位：
              <select
                className="bih-select"
                style={{ width: '100%', marginTop: '6px' }}
                value={defaultPerm}
                onChange={(e) => setDefaultPerm(e.target.value as 'strict' | 'auto_write' | 'auto_all')}
              >
                <option value="strict">谨慎审批（写文件与运行脚本/MCP 均弹窗确认）</option>
                <option value="auto_write">自动写仅审运行（改代码/看板放行，仅执行脚本与 MCP 审批）</option>
                <option value="auto_all">本次会话全自动（仅高危操作拦截）</option>
              </select>
            </label>

            <label style={{ fontSize: '12.5px', fontWeight: 600 }}>
              外部代码编辑器快捷跳转：
              <select
                className="bih-select"
                style={{ width: '100%', marginTop: '6px' }}
                value={defaultEditor}
                onChange={(e) => setDefaultEditor(e.target.value as 'code' | 'cursor' | 'system')}
              >
                <option value="code">VS Code (code)</option>
                <option value="cursor">Cursor (cursor)</option>
                <option value="system">系统默认</option>
              </select>
            </label>
          </div>
        )}

        {tab === 'skills' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '320px', overflowY: 'auto' }}>
            <div style={{ fontSize: '12px', color: 'var(--bih-text-muted)' }}>
              优先级：当前项目 <code>skills/</code> &gt; 团队/全局 <code>~/.bi-harness/skills/</code> &gt; 内置技能。
            </div>
            {skills.map((s) => (
              <div
                key={`${s.scope}_${s.name}`}
                style={{
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: '1px solid var(--bih-border)',
                  background: 'var(--bih-surface-muted)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>{s.title || s.name}</strong>
                  <span className="bih-pill bih-pill-neutral" style={{ fontSize: '10.5px' }}>
                    {s.scope || 'builtin'} {s.has_macros ? '· SQL 宏' : ''}
                  </span>
                </div>
                {s.description && <div style={{ fontSize: '12px', color: 'var(--bih-text-muted)', marginTop: '4px' }}>{s.description}</div>}
              </div>
            ))}
          </div>
        )}

        {tab === 'mcp' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '12px', color: 'var(--bih-text-muted)' }}>
                标准 stdio MCP 配置（<code>~/.bi-harness/mcp.json</code>），所有外部 MCP 工具均走审批体系。
              </span>
              <button type="button" className="bih-btn" disabled={busy} onClick={() => void handleImportLocalMcp()}>
                从 Claude Code / Codex 导入
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '200px', overflowY: 'auto' }}>
              {Object.keys(mcpServers).length === 0 ? (
                <div style={{ padding: '12px', fontSize: '12px', color: 'var(--bih-text-muted)', border: '1px dashed var(--bih-border)', borderRadius: '8px' }}>
                  暂未配置外部 MCP Server，可点击上方按钮一键导入或下方手动新增。
                </div>
              ) : (
                Object.entries(mcpServers).map(([name, cfg]) => (
                  <div
                    key={name}
                    style={{
                      padding: '8px 10px',
                      borderRadius: '8px',
                      border: '1px solid var(--bih-border)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', fontWeight: 700 }}>
                        <input type="checkbox" checked={cfg.enabled} onChange={() => void handleToggleMcp(name)} />
                        <span>{name}</span>
                        <span className="bih-pill bih-pill-neutral" style={{ fontSize: '10px' }}>{cfg.source || 'manual'}</span>
                      </label>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button type="button" className="bih-btn" style={{ fontSize: '11px', padding: '2px 8px' }} onClick={() => void handleDiscoverMcp(name)}>
                          探测工具 {mcpTools[name] ? `(${mcpTools[name].length})` : ''}
                        </button>
                        <button type="button" className="bih-btn bih-btn-danger" style={{ fontSize: '11px', padding: '2px 8px' }} onClick={() => void handleDeleteMcp(name)}>
                          删除
                        </button>
                      </div>
                    </div>
                    <div style={{ fontSize: '11px', fontFamily: 'var(--bih-font-mono)', color: 'var(--bih-text-muted)' }}>
                      {cfg.command} {(cfg.args || []).join(' ')}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr 1fr auto', gap: '6px', alignItems: 'center' }}>
              <input className="bih-input" style={{ fontSize: '12px' }} placeholder="名称" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <input className="bih-input" style={{ fontSize: '12px' }} placeholder="命令 (如 uvx / npx)" value={newCmd} onChange={(e) => setNewCmd(e.target.value)} />
              <input className="bih-input" style={{ fontSize: '12px' }} placeholder="参数 (空格分隔)" value={newArgs} onChange={(e) => setNewArgs(e.target.value)} />
              <button type="button" className="bih-btn bih-btn-primary" style={{ fontSize: '12px' }} onClick={() => void handleAddMcp()}>
                添加
              </button>
            </div>
          </div>
        )}
      </div>
    </NativeDialog>
  );
}
