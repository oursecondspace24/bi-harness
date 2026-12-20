import { Button, Switch } from '@crackrammer/prism-design-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog, Select } from '../components/ui';
import { confirmAction, isTauriRuntime, openFolderDialogNative } from '../platform/bridge';
import { request } from './canvasStore';

type Scope = 'user' | 'project';
type Skill = {
  id: string;
  name: string;
  title: string;
  description: string;
  version?: string;
  path?: string;
  scope: Scope | 'builtin' | 'shared';
  source?: string;
  ref?: string;
  subdir?: string;
  enabled: boolean;
  configured?: boolean;
  removable: boolean;
  shadowed: boolean;
};
type Preview = Pick<Skill, 'name' | 'title' | 'description' | 'source' | 'version'> & {
  token: string;
  revision?: string;
  overwrite: boolean;
  scripts: string[];
  scope: Scope;
};
const scopeNames = { builtin: '内置', shared: '共享', project: '当前项目', user: '全局' };
export function SettingsSkills({ projectId, onSaved }: { projectId?: string; onSaved?: () => void }) {
  const [external, allowExternal] = useState(true);
  const [skills, setSkills] = useState<Skill[]>([]),
    [scope, setScope] = useState<Scope>('user');
  const [source, setSource] = useState(''),
    [ref, setRef] = useState(''),
    [subdir, setSubdir] = useState('');
  const [filter, setFilter] = useState(''),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState('');
  const [preview, setPreview] = useState<Preview>(),
    [previewError, setPreviewError] = useState('');
  const pending = useRef('');
  const alive = useRef(false);
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    // A project override must not make the global switch display or edit a different value.
    const query = projectId && scope === 'project' ? `?project_id=${encodeURIComponent(projectId)}` : '';
    const d = await request<{ skills: Skill[] }>('/api/skills/manage' + query);
    if (alive.current && seq === loadSeq.current) setSkills(d.skills);
  }, [projectId, scope]);
  function discard(token: string) {
    if (token) void request('/api/skills/discard', 'POST', { token }).catch(() => {});
    pending.current = '';
    setPreview(undefined);
  }
  useEffect(() => {
    alive.current = true;
    setSkills([]);
    void request<{ settings: { external_skills?: boolean } }>('/api/settings/global')
      .then(({ settings }) => {
        if (alive.current) allowExternal(settings.external_skills !== false);
      })
      .catch((e) => setStatus(String(e)));
    void load().catch((e) => setStatus(String(e)));
    return () => {
      alive.current = false;
      if (pending.current) discard(pending.current);
    };
  }, [load]);
  async function prepare(item?: Skill) {
    if (busy) return;
    setBusy(true);
    setStatus('正在读取技能清单…');
    setPreviewError('');
    try {
      const target = item ? (item.scope === 'project' ? 'project' : 'user') : scope;
      const d = await request<Preview>('/api/skills/preview', 'POST', {
        project_id: projectId,
        scope: target,
        source: item ? item.source : source.trim(),
        ref: item ? item.ref : ref.trim() || undefined,
        subdir: item ? item.subdir : subdir.trim() || undefined,
      });
      if (!alive.current) {
        discard(d.token);
        return;
      }
      pending.current = d.token;
      setStatus('');
      setPreview(d);
    } catch (e) {
      setStatus(`无法预览：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }
  async function install() {
    if (!preview || busy) return;
    setBusy(true);
    setPreviewError('');
    try {
      await request('/api/skills/install', 'POST', { token: preview.token });
      pending.current = '';
      setPreview(undefined);
      setStatus(`已安装 /${preview.name}`);
      setSource('');
      setRef('');
      setSubdir('');
      onSaved?.();
      await load().catch((e) => setStatus(`已安装，但刷新失败：${String(e)}`));
    } catch (e) {
      setPreviewError(`安装失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  }
  async function change(skill: Skill, action: 'enable' | 'disable' | 'remove') {
    if (busy) return;
    if (action === 'remove' && !(await confirmAction(`从${scopeNames[skill.scope]}移除技能 /${skill.name}？`))) return;
    setBusy(true);
    try {
      const target = action === 'remove' ? skill.scope : scope;
      await request('/api/skills/change', 'POST', {
        project_id: target === 'project' ? projectId : undefined,
        id: skill.id,
        action,
        scope: target,
      });
      setStatus('技能列表已更新');
      onSaved?.();
      await load();
    } catch (e) {
      setStatus(String(e));
    } finally {
      setBusy(false);
    }
  }
  const shown = skills.filter((s) =>
    `${s.name} ${s.title} ${s.description}`.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  return (
    <>
      <section className="pref-card">
        <label className="pref-row">
          <span>
            启用外部技能<small>关闭时仅使用内置技能，保留全局、共享和项目技能的设置。</small>
          </span>
          <Switch
            wrapLabel={false}
            aria-label="启用外部技能"
            checked={external}
            disabled={busy}
            onChange={async (e) => {
              const enabled = e.target.checked;
              setBusy(true);
              try {
                await request('/api/settings/global', 'POST', { external_skills: enabled });
                allowExternal(enabled);
                onSaved?.();
                await load();
                setStatus(enabled ? '外部技能已启用' : '外部技能已暂停');
              } catch (e) {
                setStatus(String(e));
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
        <div className="pref-row">
          <div>
            <b>安装与启停范围</b>
            <small>默认对所有项目生效。项目内安装的技能仅在该项目可见。</small>
          </div>
          <Select
            aria-label="安装与启停范围"
            value={scope}
            onChange={(e) => setScope(e.target.value as Scope)}
            disabled={busy}
          >
            <option value="user">全局</option>
            <option value="project" disabled={!projectId}>
              当前项目
            </option>
          </Select>
        </div>
        <form
          className="pref-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void prepare();
          }}
        >
          <label>
            安装来源
            <input
              type="text"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="本地目录、本机技能链接、HTTPS ZIP、SKILL.md 或 Git 仓库 URL"
              required
            />
          </label>
          <div className="pref-row">
            <label>
              Git 分支或版本
              <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="可选" />
            </label>
            <label>
              技能子目录
              <input value={subdir} onChange={(e) => setSubdir(e.target.value)} placeholder="可选，例如 skills/trend" />
            </label>
          </div>
          <div className="pref-actions">
            {isTauriRuntime() && (
              <Button
                preset="secondary"
                type="button"
                disabled={busy}
                onClick={async () => {
                  const folder = await openFolderDialogNative();
                  if (folder && folder !== '__WEB_PICKER__') setSource(folder);
                }}
              >
                选择目录…
              </Button>
            )}
            <Button type="submit" preset="primary" disabled={!source.trim() || busy}>
              预览安装
            </Button>
          </div>
        </form>
        {status && <small role="status">{status}</small>}
      </section>
      <section className="pref-card">
        <h3>已发现技能 · {skills.length}</h3>
        <input
          type="search"
          aria-label="搜索技能"
          placeholder="搜索名称或描述"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {shown.map((skill) => (
          <div key={skill.id} className="pref-row pref-skill">
            <div>
              <b>/{skill.name}</b> <span className="pref-tag">{scopeNames[skill.scope]}</span>
              {skill.version && <small>{skill.version}</small>}
              <small>
                {skill.title} {skill.description}
              </small>
              {skill.shadowed && <small>存在更高优先级的同名技能</small>}
            </div>
            <div className="pref-actions">
              {skill.removable && skill.source && skill.scope === scope && (
                <Button preset="secondary" disabled={busy} onClick={() => void prepare(skill)}>
                  更新
                </Button>
              )}
              {skill.removable && skill.scope === scope && (
                <Button preset="secondary" disabled={busy} onClick={() => void change(skill, 'remove')}>
                  移除
                </Button>
              )}
              <Switch
                wrapLabel={false}
                aria-label={`启用 ${skill.name}`}
                checked={skill.configured ?? skill.enabled}
                disabled={busy || (!external && skill.scope !== 'builtin')}
                onChange={(e) => void change(skill, e.target.checked ? 'enable' : 'disable')}
              />
            </div>
          </div>
        ))}
        {!shown.length && <small>没有匹配的技能</small>}
      </section>
      {preview && (
        <Dialog
          open
          title="确认安装技能"
          busy={busy}
          onClose={() => discard(preview.token)}
          footer={
            <>
              <Button preset="secondary" disabled={busy} onClick={() => discard(preview.token)}>
                取消
              </Button>
              <Button preset="primary" disabled={busy} onClick={() => void install()}>
                {preview.overwrite ? '确认覆盖' : '确认安装'}
              </Button>
            </>
          }
        >
          <b>
            /{preview.name} · {preview.title} {preview.version}
          </b>
          <p>{preview.description}</p>
          <div>安装范围：{scopeNames[preview.scope]}</div>
          <div>
            来源：{preview.source} {preview.revision}
          </div>
          {preview.overwrite && <strong>此操作将覆盖现有同名技能。</strong>}
          <div>附带脚本：{preview.scripts?.join('、') || '无'}</div>
          <small>请确认来源可信。安装不会运行脚本。</small>
          {previewError && <p role="alert">{previewError}</p>}
        </Dialog>
      )}
    </>
  );
}
