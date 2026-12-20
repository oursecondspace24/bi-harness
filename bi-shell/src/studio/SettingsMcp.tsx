import { Button, Switch } from '@crackrammer/prism-design-react';
import { useEffect, useMemo, useState } from 'react';
import { Select } from '../components/ui';
import { confirmAction } from '../platform/bridge';
import { request } from './canvasStore';
import { SkillLink } from './SkillLink';

type Server = { command: string; args: string[]; env: Record<string, string>; enabled: boolean; source?: string };
type Registry = { servers: Record<string, Server>; cached_tools: Record<string, { name: string }[]> };
type Connection = { enabled: boolean; command: string; args: string[]; env: Record<string, string> };
export function SettingsMcp({ enabled, projectId }: { enabled: boolean; projectId?: string }) {
  const [servers, set] = useState<Registry['servers']>({}),
    [tools, setTools] = useState<Registry['cached_tools']>({});
  const [name, setName] = useState(''),
    [command, setCommand] = useState(''),
    [args, setArgs] = useState('');
  const [busy, toggle] = useState(false),
    [notice, report] = useState(''),
    [ready, loaded] = useState(false);
  const [connectionNotice, reportConnection] = useState('');
  const [connection, setConnection] = useState<Connection>();
  const [format, setFormat] = useState<'claude' | 'codex'>('claude');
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
  useEffect(() => {
    let current = true;
    request<Connection>('/api/mcp/connection-config')
      .then((data) => {
        if (current) setConnection(data);
      })
      .catch((e) => reportConnection(String(e)));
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
  const connectionText = useMemo(() => {
    if (!connection) return '';
    const cfg = { command: connection.command, args: connection.args, env: connection.env };
    if (format === 'claude')
      return JSON.stringify({ mcpServers: { 'bi-harness': cfg } }, null, 2);
    const quote = (value: string) => JSON.stringify(value);
    const env = Object.entries(connection.env)
      .map(([key, value]) => `${key} = ${quote(value)}`)
      .join(', ');
    return [
      '[mcp_servers.bi-harness]',
      `command = ${quote(connection.command)}`,
      `args = ${JSON.stringify(connection.args)}`,
      `env = { ${env} }`,
    ].join('\n');
  }, [connection, format]);
  return (
    <>
    <section className="pref-card">
      <h3>连接 BI Harness MCP</h3>
      <small>
        开启上方的 MCP 服务端并保存更改，再将配置复制到其他 Agent 的 MCP 配置中。配置只含本机路径，不含模型密钥。
      </small>
      <label className="pref-row">
        配置格式
        <Select aria-label="MCP 配置格式" value={format} onChange={(e) => setFormat(e.target.value as typeof format)}>
          <option value="claude">Claude Code · JSON</option>
          <option value="codex">Codex · TOML</option>
        </Select>
      </label>
      <textarea
        className="pref-skill-link"
        aria-label="BI Harness MCP 接入配置"
        readOnly
        onFocus={(e) => e.target.select()}
        value={connectionText || '正在读取本机运行配置…'}
        rows={format === 'claude' ? 10 : 7}
      />
      <div className="pref-actions">
        <Button
          preset="primary"
          disabled={!connectionText}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(connectionText);
              reportConnection('已复制 MCP 接入配置');
            } catch {
              reportConnection('请选中配置文本并手动复制。');
            }
          }}
        >
          复制接入配置
        </Button>
      </div>
      {connectionNotice && <small role="status">{connectionNotice}</small>}
    </section>
    <SkillLink key={projectId || 'user'} projectId={projectId} />
    <section className="pref-card">
      <div className="pref-row">
        <h3>本地 stdio 服务 · {Object.keys(servers).length}</h3>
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
            <Button
              preset="secondary"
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
            </Button>
            <Button
              preset="secondary"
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
            </Button>
            <Switch
              wrapLabel={false}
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
        <Button type="submit" preset="secondary" disabled={disabled || !name.trim() || !command.trim()}>
          添加服务（默认关闭）
        </Button>
      </form>
    </section>
    </>
  );
}
