import { useEffect, useRef, useState } from 'react';
import {
  IconBrain,
  IconCheckCircle,
  IconCode,
  IconFolder,
  IconGlobe,
  IconLayers,
  IconLayoutGrid,
  IconSettings,
  IconSparkles,
} from '../components/Icons';
import { accents, defaults, readAppearance, saveAppearance, type Appearance } from '../components/appearance';
import { Radio, Select, Slider, Switch } from '../components/ui';
import { confirmAction, isTauriRuntime, openFolderDialogNative } from '../platform/bridge';
import type { PublicLLMStatus, UIStateConfig } from '../types';
import { version } from '../../package.json';
import { modes, UpdatePanel, type Mode } from './Harness';
import { request } from './canvasStore';
import { SettingsSkills } from './SettingsSkills';
import { SettingsModels } from './SettingsModels';
import { SkillLink } from './SkillLink';
import { SettingsMcp } from './SettingsMcp';
import './settings.css';

const pages = {
  layout: ['外观与布局', IconLayoutGrid],
  llm: ['模型与服务商', IconBrain],
  general: ['权限与执行', IconCheckCircle],
  projects: ['项目与目录', IconFolder],
  skills_mcp: ['技能', IconSparkles],
  mcp: ['MCP', IconCode],
  agents: ['多 Agent', IconLayers],
  about: ['关于', IconGlobe],
} as const;
type Page = keyof typeof pages;
interface Props {
  open: boolean;
  initialSection?: Page;
  projectId?: string;
  onManageProject?: () => void;
  llmStatus: PublicLLMStatus | null;
  onClose: () => void;
  onLlmSaved: (next: PublicLLMStatus) => void;
  layout: UIStateConfig;
  updateLayout: (patch: Partial<UIStateConfig>) => void;
  onGlobalSaved?: () => void;
}
interface Settings {
  bihx_warning_mb: number;
  mcp_client: boolean;
  mcp_server: boolean;
  swarm_concurrency: number;
  swarm_limit: number;
  default_permission_mode: Mode;
  default_editor: string;
  shared_knowledge_dir: string;
}
const access = {
  strict: '修改文件、执行脚本或调用外部工具前请求确认。',
  auto_write: '自动批准项目内编辑。运行命令、删除或写入数据库前仍需确认。',
  full: '无需逐次确认即可执行命令或访问系统用户可用的文件，包括项目外目录。',
};
function Range({
  title,
  value,
  min,
  max,
  update,
}: {
  title: string;
  value: number;
  min: number;
  max: number;
  update: (n: number) => void;
}) {
  return (
    <label className="pref-range">
      <span>{title}</span>
      <Slider aria-label={title} min={min} max={max} value={value} onChange={(e) => update(+e.target.value)} />
      <output>{value} px</output>
    </label>
  );
}
function AppearancePage({ layout, updateLayout }: Pick<Props, 'layout' | 'updateLayout'>) {
  const [look, set] = useState(readAppearance);
  function change(patch: Partial<Appearance>) {
    const next = { ...look, ...patch };
    saveAppearance(next);
    set(next);
  }
  return (
    <>
      <section className="pref-card">
        <h3>主题</h3>
        <div className="pref-themes">
          {(
            [
              ['system', '跟随系统'],
              ['light', '浅色'],
              ['dark', '深色'],
            ] as const
          ).map(([id, title]) => (
            <button key={id} aria-pressed={look.theme === id} onClick={() => change({ theme: id })}>
              <span className="pref-theme-swatch" data-mode={id}>
                <i />
                <i />
                <i />
              </span>
              {title}
            </button>
          ))}
        </div>
        <div className="pref-row">
          强调色
          <div className="pref-choices">
            {(Object.keys(accents) as Appearance['accent'][]).map((id) => (
              <button
                key={id}
                type="button"
                className="pref-color"
                style={{ backgroundColor: accents[id][1] }}
                aria-label={accents[id][0]}
                aria-pressed={look.accent === id}
                onClick={() => change({ accent: id })}
              >
                {look.accent === id ? '✓' : ''}
              </button>
            ))}
          </div>
        </div>
        <label className="pref-row">
          界面密度
          <Select value={look.density} onChange={(e) => change({ density: e.target.value as Appearance['density'] })}>
            <option value="comfortable">舒适</option>
            <option value="compact">紧凑</option>
          </Select>
        </label>
        <Range title="界面字号" value={look.fontSize} min={12} max={20} update={(fontSize) => change({ fontSize })} />
        <Range title="代码字号" value={look.codeSize} min={11} max={22} update={(codeSize) => change({ codeSize })} />
        <div className="pref-row">
          <code>SELECT count(*) FROM sales</code>
          <button className="cdx-btn" onClick={() => change(defaults)}>
            重置外观
          </button>
        </div>
        <small>即时应用到当前设备。看板和导出文件沿用各自的主题。</small>
      </section>
      <section className="pref-card">
        <h3>分栏</h3>
        <label className="pref-row">
          展开左侧项目列表
          <Switch checked={layout.left_open} onChange={(e) => updateLayout({ left_open: e.target.checked })} />
        </label>
        <label className="pref-row">
          展开右侧资源栏
          <Switch checked={layout.right_open} onChange={(e) => updateLayout({ right_open: e.target.checked })} />
        </label>
        <label className="pref-row">
          展开预览
          <Switch checked={!!layout.preview_open} onChange={(e) => updateLayout({ preview_open: e.target.checked })} />
        </label>
        <Range
          title="项目栏宽度"
          min={200}
          max={460}
          value={layout.left_width}
          update={(left_width) => updateLayout({ left_width })}
        />
        <Range
          title="资源栏宽度"
          min={300}
          max={620}
          value={layout.right_width}
          update={(right_width) => updateLayout({ right_width })}
        />
        <Range
          title="预览宽度"
          min={360}
          max={2400}
          value={layout.preview_width || 668}
          update={(preview_width) => updateLayout({ preview_width })}
        />
        <div className="pref-actions">
          <button
            className="cdx-btn"
            onClick={() =>
              updateLayout({
                left_open: true,
                left_width: 254,
                right_width: 312,
                right_open: false,
                right_panel: 'files',
                preview_width: 668,
                preview_open: false,
              })
            }
          >
            重置分栏
          </button>
        </div>
      </section>
    </>
  );
}
function SettingsPage({
  initialSection = 'llm',
  projectId,
  onManageProject,
  llmStatus,
  onClose,
  onLlmSaved,
  onGlobalSaved,
  layout,
  updateLayout,
}: Props) {
  const [section, select] = useState<Page>(initialSection);
  const [settings, setSettings] = useState<Settings>();
  const [saved, setSaved] = useState<Settings>();
  const [busy, toggle] = useState(false),
    [message, report] = useState('');
  const back = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const origin = document.activeElement;
    back.current?.focus();
    let current = true;
    void request<{ settings: Settings }>('/api/settings/global')
      .then((d) => {
        if (current) {
          setSettings(d.settings);
          setSaved(d.settings);
        }
      })
      .catch((e) => {
        if (current) report(String(e));
      });
    return () => {
      current = false;
      if (origin instanceof HTMLElement) origin.focus();
    };
  }, []);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector('dialog[open], .ui-floating')
      )
        return;
      e.stopPropagation();
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [onClose]);
  const change = (patch: Partial<Settings>) => {
    if (settings) setSettings({ ...settings, ...patch });
    report('');
  };
  async function save() {
    if (!settings || busy) return;
    const {
      default_permission_mode,
      default_editor,
      swarm_concurrency,
      swarm_limit,
      bihx_warning_mb,
      mcp_client,
      mcp_server,
      shared_knowledge_dir,
    } = settings;
    if (
      section === 'general' &&
      default_permission_mode === 'full' &&
      saved?.default_permission_mode !== 'full' &&
      !(await confirmAction('将完全访问设为默认权限？继承全局设置的项目将允许助手直接执行命令与跨目录读写。'))
    )
      return;
    if (
      section === 'agents' &&
      ![swarm_concurrency, swarm_limit].every((v) => Number.isInteger(v) && v >= 1 && v <= 32)
    ) {
      report('请填写 1 至 32 之间的整数。');
      return;
    }
    if (section === 'agents' && swarm_limit < swarm_concurrency) {
      report('任务总量上限不能低于最大并发数。');
      return;
    }
    if (
      section === 'projects' &&
      (!Number.isInteger(bihx_warning_mb) || bihx_warning_mb < 1 || bihx_warning_mb > 4096)
    ) {
      report('请设置 1 到 4096 MB 之间的整数。');
      return;
    }
    const patch =
      section === 'general'
        ? { default_permission_mode, default_editor }
        : section === 'agents'
          ? { swarm_concurrency, swarm_limit }
          : section === 'mcp'
            ? { mcp_client, mcp_server }
            : { shared_knowledge_dir, bihx_warning_mb };
    toggle(true);
    report('');
    try {
      const d = await request<{ settings: Settings }>('/api/settings/global', 'POST', patch);
      setSaved(d.settings);
      report('已保存');
      onGlobalSaved?.();
    } catch (e) {
      report(`保存失败：${String(e)}`);
    } finally {
      toggle(false);
    }
  }
  const saveButton = (
    <div className="pref-actions">
      <button className="cdx-btn cdx-btn-dark" disabled={busy} onClick={() => void save()}>
        {busy ? '正在保存…' : '保存更改'}
      </button>
    </div>
  );
  return (
    <main className="settings-page" aria-label="BI Harness 设置">
      <nav className="settings-navigation" aria-label="设置分类">
        <button className="pref-back" ref={back} onClick={onClose}>
          ←　返回
        </button>
        <h2>
          <IconSettings size={17} /> 设置
        </h2>
        {(Object.keys(pages) as Page[]).map((id) => {
          const [label, Icon] = pages[id];
          return (
            <button
              key={id}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => {
                select(id);
                report('');
                if (content.current) content.current.scrollTop = 0;
              }}
            >
              <Icon size={16} />
              {label}
            </button>
          );
        })}
      </nav>
      <div className="settings-scroll" ref={content}>
        <div className="pref-content">
          <h1>{pages[section][0]}</h1>
          {message && (
            <div role="status" className="pref-notice">
              {message}
            </div>
          )}
          {section === 'layout' && <AppearancePage layout={layout} updateLayout={updateLayout} />}
          {section === 'llm' && <SettingsModels llmStatus={llmStatus} onLlmSaved={onLlmSaved} />}
          {section === 'skills_mcp' && <SettingsSkills key={projectId} projectId={projectId} onSaved={onGlobalSaved} />}
          {settings && section === 'general' && (
            <section className="pref-card">
              <h3>全局默认权限</h3>
              <small>本次会话的选择优先，其次为项目设置，最后使用全局设置。</small>
              {modes.map(([key, title]) => (
                <label key={key} className="pref-permission">
                  <Radio
                    name="access-mode"
                    checked={settings.default_permission_mode === key}
                    onChange={() => change({ default_permission_mode: key as Mode })}
                  />
                  <span>
                    {title}
                    <small>{access[key as Mode]}</small>
                  </span>
                </label>
              ))}
              <label className="pref-row">
                外部代码编辑器
                <Select value={settings.default_editor} onChange={(e) => change({ default_editor: e.target.value })}>
                  <option value="code">VS Code</option>
                  <option value="cursor">Cursor</option>
                  <option value="system">系统默认</option>
                </Select>
              </label>
              {saveButton}
            </section>
          )}
          {section === 'projects' && (
            <>
              <section className="pref-card">
                <div className="pref-row">
                  <div>
                    <b>项目与默认目录</b>
                    <small>{projectId ? `当前项目：${projectId}` : '尚未打开项目'}</small>
                  </div>
                  <button className="cdx-btn" disabled={!onManageProject} onClick={onManageProject}>
                    管理项目
                  </button>
                </div>
              </section>
              {settings && (
                <section className="pref-card">
                  <label className="pref-row">
                    <span>
                      BIHX 体积提醒（MB）<small>默认 200 MB。解压后最大 4 GiB。</small>
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={4096}
                      value={settings.bihx_warning_mb ?? 200}
                      onChange={(e) => change({ bihx_warning_mb: +e.target.value })}
                    />
                  </label>
                  <label>
                    团队共享知识库目录
                    <input
                      value={settings.shared_knowledge_dir || ''}
                      onChange={(e) => change({ shared_knowledge_dir: e.target.value })}
                      placeholder="留空使用默认目录"
                    />
                  </label>
                  <small>指定包含 shared/ 与 skills/ 的本地目录。</small>
                  {isTauriRuntime() && (
                    <button
                      className="cdx-btn"
                      onClick={async () => {
                        const folder = await openFolderDialogNative();
                        if (folder && folder !== '__WEB_PICKER__') change({ shared_knowledge_dir: folder });
                      }}
                    >
                      选择目录…
                    </button>
                  )}
                  {saveButton}
                </section>
              )}
            </>
          )}
          {settings && section === 'agents' && (
            <section className="pref-card">
              <h3>多 Agent 分工</h3>
              <small>输入 /swarm 后确认分工。子任务只读，主模型负责应用更改。模型和强度在会话中分别指定。</small>
              <label className="pref-row">
                最大并发数
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={settings.swarm_concurrency}
                  onChange={(e) => change({ swarm_concurrency: +e.target.value })}
                />
              </label>
              <label className="pref-row">
                任务总量上限
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={settings.swarm_limit}
                  onChange={(e) => change({ swarm_limit: +e.target.value })}
                />
              </label>
              <small>每项 1 至 32。并发会增加 API 调用次数与费用。</small>
              {saveButton}
            </section>
          )}
          {settings && section === 'mcp' && (
            <>
              <section className="pref-card">
                <label className="pref-row">
                  <span>
                    客户端<small>允许 Harness 调用外部工具。</small>
                  </span>
                  <Switch checked={settings.mcp_client} onChange={(e) => change({ mcp_client: e.target.checked })} />
                </label>
                <label className="pref-row">
                  <span>
                    服务端<small>允许外部客户端通过 bih mcp 操作项目。需单独启动服务。</small>
                  </span>
                  <Switch checked={settings.mcp_server} onChange={(e) => change({ mcp_server: e.target.checked })} />
                </label>
                {saveButton}
              </section>
              <SkillLink key={projectId} projectId={projectId} />
              <SettingsMcp key={String(saved?.mcp_client)} enabled={!!saved?.mcp_client} />
            </>
          )}
          {section === 'about' && (
            <section className="pref-card">
              <h3>BI Harness Studio · {version}</h3>
              <small>本地项目、独立会话与可携带的 BIHX 看板。</small>
              <div className="pref-row">
                许可证<span>Apache-2.0</span>
              </div>
              <div className="pref-row">
                运行环境<span>{isTauriRuntime() ? '桌面应用' : '浏览器'}</span>
              </div>
              <UpdatePanel />
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

/** Dedicated in-window page: the app shell stays mounted so editor drafts and jobs survive. */
export function UnifiedSettingsModal(props: Props) {
  return props.open ? <SettingsPage {...props} /> : null;
}
