import { useEffect, useState } from 'react';
import { Switch } from '../components/ui';
import { confirmAction } from '../platform/bridge';
import { request } from './canvasStore';

type Server = { command: string; args: string[]; env: Record<string, string>; enabled: boolean; source?: string };
type Registry = { servers: Record<string, Server>; cached_tools: Record<string, { name: string }[]> };
export function SettingsMcp({ enabled }: { enabled: boolean }) {
  const [servers, set] = useState<Registry['servers']>({}),
    [tools, setTools] = useState<Registry['cached_tools']>({});
  const [name, setName] = useState(''),
    [command, setCommand] = useState(''),
    [args, setArgs] = useState('');
  const [busy, toggle] = useState(false),
    [notice, report] = useState(''),
    [ready, loaded] = useState(false);
  useEffect(() => {
    let current = true;
    request<Registry>('/api/mcp/servers')
      .then((d) => {
        if (current) {
          set(d.servers);
          setTools(d.cached_tools || {});
          loaded(true);
        }
      })
      .catch((e) => report(String(e)));
    return () => {
      current = false;
    };
  }, []);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    toggle(true);
    report('');
    try {
      await action();
    } catch (e) {
      report(String(e));
    } finally {
      toggle(false);
    }
  }
  async function update(next: Registry['servers']) {
    const d = await request<Registry>('/api/mcp/servers', 'POST', { servers: next });
    set(d.servers);
    setTools(d.cached_tools || {});
    report('服务配置已保存');
  }
  const disabled = busy || !ready;
  return (
    <section className="pref-card">
      <div className="pref-row">
        <h3>本地 stdio 服务 · {Object.keys(servers).length}</h3>
        <button
          className="cdx-btn"
          disabled={disabled}
          onClick={() =>
            void run(async () => {
              if (!(await confirmAction('从 Claude Code / Codex 导入本机 MCP 服务配置？'))) return;
              const d = await request<Registry & { imported: string[] }>('/api/mcp/import-local', 'POST');
              set(d.servers);
              report(`已导入 ${d.imported.length} 个服务`);
            })
          }
        >
          从本机导入
        </button>
      </div>
      {!enabled && <small>调用与发现工具前请先打开 MCP 客户端并保存。</small>}
      {notice && <small role="status">{notice}</small>}
      {Object.entries(servers).map(([id, s]) => (
        <div key={id} className="pref-row">
          <div>
            <b>{id}</b>
            <small>{s.command}</small>
            {enabled && s.enabled && tools[id]?.length > 0 && (
              <small>
                支持 {tools[id].length} 个工具：{tools[id].map((t) => t.name).join('、')}
              </small>
            )}
          </div>
          <div className="pref-actions">
            <button
              className="cdx-btn"
              disabled={disabled || !enabled || !s.enabled}
              onClick={() =>
                void run(async () => {
                  const d = await request<{
                    tools: { name: string }[];
                    ok?: boolean;
                    error?: string;
                    message?: string;
                  }>(`/api/mcp/servers/${encodeURIComponent(id)}/discover`, 'POST');
                  if (!d.ok) throw Error(d.message || d.error || '无法发现工具');
                  setTools((prev) => ({ ...prev, [id]: d.tools }));
                  report(`已加载 ${d.tools.length} 个工具`);
                })
              }
            >
              发现工具
            </button>
            <button
              className="cdx-btn"
              disabled={disabled}
              onClick={() =>
                void run(async () => {
                  if (!(await confirmAction(`移除 MCP 服务「${id}」？`))) return;
                  const next = { ...servers };
                  delete next[id];
                  await update(next);
                })
              }
            >
              移除
            </button>
            <Switch
              aria-label={`启用服务 ${id}`}
              checked={s.enabled}
              disabled={disabled}
              onChange={() => void run(() => update({ ...servers, [id]: { ...s, enabled: !s.enabled } }))}
            />
          </div>
        </div>
      ))}
      <form
        className="pref-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            if (Object.hasOwn(servers, name.trim())) throw Error('服务名称已存在');
            const params = args.trim().startsWith('[') ? JSON.parse(args) : args.trim().split(/\s+/).filter(Boolean);
            if (!Array.isArray(params) || !params.every((v) => typeof v === 'string'))
              throw Error('参数需为字符串数组');
            await update({
              ...servers,
              [name.trim()]: { command: command.trim(), args: params, env: {}, enabled: false, source: 'manual' },
            });
            setName('');
            setCommand('');
            setArgs('');
          });
        }}
      >
        <div className="pref-row">
          <label>
            服务名称
            <input value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label>
            命令
            <input placeholder="如 npx 或 uvx" value={command} onChange={(e) => setCommand(e.target.value)} required />
          </label>
        </div>
        <label>
          命令参数
          <input
            value={args}
            placeholder="空格分隔，或 JSON 数组以保留路径中的空格"
            onChange={(e) => setArgs(e.target.value)}
          />
        </label>
        <button className="cdx-btn" disabled={disabled || !name.trim() || !command.trim()}>
          添加服务（默认关闭）
        </button>
      </form>
    </section>
  );
}
