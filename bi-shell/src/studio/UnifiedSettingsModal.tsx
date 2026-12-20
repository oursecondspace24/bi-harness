import { Button, Radio, Slider, Switch, Segmented } from '@crackrammer/prism-design-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  IconBrain,
  IconCheckCircle,
  IconCode,
  IconFolder,
  IconGlobe,
  IconLayoutGrid,
  IconSettings,
  IconSparkles,
} from '../components/Icons';
import {
  accents,
  currentAppearance,
  defaults,
  saveAppearance,
  subscribeAppearance,
  type Appearance,
} from '../components/appearance';
import { Select } from '../components/ui';
import { confirmAction, isTauriRuntime, openFolderDialogNative } from '../platform/bridge';
import type { PublicLLMStatus, UIStateConfig } from '../types';
import { version } from '../../package.json';
import { modes, UpdatePanel, type Mode, type Provider } from './Harness';
import { request } from './canvasStore';
import { SettingsSkills } from './SettingsSkills';
import { SettingsModels } from './SettingsModels';
import { SettingsMcp } from './SettingsMcp';
import './settings.css';

const pages = {
  layout: ['外观与布局', IconLayoutGrid],
  llm: ['模型与服务商', IconBrain],
  general: ['权限与执行', IconCheckCircle],
  projects: ['项目与目录', IconFolder],
  skills: ['技能管理', IconSparkles],
  mcp: ['MCP', IconCode],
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
  onProvidersLoaded?: (providers: Provider[]) => void;
  layout: UIStateConfig;
  updateLayout: (patch: Partial<UIStateConfig>) => void;
  onGlobalSaved?: () => void;
}
interface Settings {
  bihx_warning_mb: number;
  mcp_client: boolean;
  mcp_server: boolean;
  default_send_mode: 'steer' | 'queue';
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
  const { look } = useSyncExternalStore(subscribeAppearance, currentAppearance);
  function change(patch: Partial<Appearance>) {
    saveAppearance({ ...look, ...patch });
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
        <div className="pref-row">
          界面密度
          <Segmented<Appearance['density']>
            aria-label="界面密度"
            options={[{ value: 'comfortable', label: '舒适' }, { value: 'compact', label: '紧凑' }]}
            value={look.density}
            onChange={(density) => change({ density })}
          />
        </div>
        <Range title="界面字号" value={look.fontSize} min={12} max={20} update={(fontSize) => change({ fontSize })} />
        <Range title="代码字号" value={look.codeSize} min={11} max={22} update={(codeSize) => change({ codeSize })} />
        <div className="pref-row">
          <code>SELECT count(*) FROM sales</code>
          <Button preset="secondary" onClick={() => change(defaults)}>
            重置外观
          </Button>
        </div>
        <small>即时应用到当前设备。看板和导出文件沿用各自的主题。</small>
      </section>
      <section className="pref-card">
        <h3>分栏</h3>
        <label className="pref-row">
          展开左侧项目列表
          <Switch wrapLabel={false} checked={layout.left_open} onChange={(e) => updateLayout({ left_open: e.target.checked })} />
        </label>
        <label className="pref-row">
          展开右侧资源栏
          <Switch wrapLabel={false} checked={layout.right_open} onChange={(e) => updateLayout({ right_open: e.target.checked })} />
        </label>
        <label className="pref-row">
          展开预览
          <Switch wrapLabel={false} checked={!!layout.preview_open} onChange={(e) => updateLayout({ preview_open: e.target.checked })} />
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
          <Button
            preset="secondary"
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
          </Button>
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
  onProvidersLoaded,
  onGlobalSaved,
  layout,
  updateLayout,
}: Props) {
  const [section, select] = useState<Page>(initialSection);
  const [settings, setSettings] = useState<Settings>();
  const [saved, setSaved] = useState<Settings>();
  const [warningInput, setWarningInput] = useState('200');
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
          setWarningInput(String(d.settings.bihx_warning_mb ?? 200));
          const sendMode = d.settings.default_send_mode === 'queue' ? 'queue' : 'steer';
          try {
            localStorage.setItem('bih:default-send-mode', sendMode);
          } catch {
            // The server setting remains authoritative if browser storage is unavailable.
          }
          window.dispatchEvent(new CustomEvent('bih:send-mode-changed', { detail: sendMode }));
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
      default_send_mode,
      default_editor,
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
    const trimmedWarning = warningInput.trim();
    const parsedWarning = /^\d+$/.test(trimmedWarning) ? Number(trimmedWarning) : NaN;
    if (
      section === 'projects' &&
      (!Number.isInteger(parsedWarning) || parsedWarning < 1 || parsedWarning > 4096)
    ) {
      report('请设置 1 到 4096 MB 之间的整数。');
      return;
    }
    const patch =
      section === 'general'
        ? { default_permission_mode, default_editor, default_send_mode }
        : section === 'mcp'
          ? { mcp_client, mcp_server }
          : { shared_knowledge_dir, bihx_warning_mb: parsedWarning };
    toggle(true);
    report('');
    try {
      const d = await request<{ settings: Settings }>('/api/settings/global', 'POST', patch);
      setSettings(d.settings);
      setSaved(d.settings);
      setWarningInput(String(d.settings.bihx_warning_mb ?? 200));
      if (section === 'general') {
        try {
          localStorage.setItem('bih:default-send-mode', default_send_mode);
        } catch {
          // The server setting remains authoritative if browser storage is unavailable.
        }
        window.dispatchEvent(new CustomEvent('bih:send-mode-changed', { detail: default_send_mode }));
      }
      report('已保存');
      onGlobalSaved?.();
    } catch (e) {
      report(`保存失败：${String(e)}`);
    } finally {
      toggle(false);
    }
  }
  function changeSection(id: Page) {
    select(id);
    report('');
    if (content.current) content.current.scrollTop = 0;
  }

  const saveButton = (
    <div className="pref-actions">
      <Button preset="primary" disabled={busy} onClick={() => void save()}>
        {busy ? '正在保存…' : '保存更改'}
      </Button>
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
        <select
          className="pref-category"
          aria-label="切换设置分类"
          value={section}
          onChange={(e) => changeSection(e.target.value as Page)}
        >
          {(Object.keys(pages) as Page[]).map((id) => (
            <option key={id} value={id} label={pages[id][0]} />
          ))}
        </select>
        {(Object.keys(pages) as Page[]).map((id) => {
          const [label, Icon] = pages[id];
          return (
            <button
              key={id}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => changeSection(id)}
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
          {section === 'llm' && (
            <SettingsModels llmStatus={llmStatus} onLlmSaved={onLlmSaved} onProvidersLoaded={onProvidersLoaded} />
          )}
          {section === 'skills' && <SettingsSkills key={projectId} projectId={projectId} onSaved={onGlobalSaved} />}
          {settings && section === 'general' && (
            <>
            <section className="pref-card">
              <h3>全局默认权限</h3>
              <small>本次会话的选择优先，其次为项目设置，最后使用全局设置。</small>
              {modes.map(([key, title]) => (
                <label key={key} className="pref-permission">
                  <Radio
                    wrapLabel={false}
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
            </section>
            <section className="pref-card">
              <h3>助手工作时如何处理新消息</h3>
              <small>Enter 使用默认方式；Cmd/Alt+Enter 临时切换一次。</small>
              {(
                [
                  ['steer', '引导当前任务', '把补充要求交给当前任务，在下一轮模型交互中应用。'],
                  ['queue', '加入发送队列', '当前任务结束后再作为独立消息发送。'],
                ] as const
              ).map(([key, title, description]) => (
                <label key={key} className="pref-permission">
                  <Radio
                    wrapLabel={false}
                    name="default-send-mode"
                    checked={(settings.default_send_mode || 'steer') === key}
                    onChange={() => change({ default_send_mode: key })}
                  />
                  <span>
                    {title}
                    <small>{description}</small>
                  </span>
                </label>
              ))}
              {saveButton}
            </section>
            </>
          )}
          {section === 'projects' && (
            <>
              <section className="pref-card">
                <div className="pref-row">
                  <div>
                    <b>项目与默认目录</b>
                    <small>{projectId ? `当前项目：${projectId}` : '尚未打开项目'}</small>
                  </div>
                  <Button preset="secondary" disabled={!onManageProject} onClick={onManageProject}>
                    管理项目
                  </Button>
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
                      value={warningInput}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setWarningInput(raw);
                        report('');
                        if (/^\d+$/.test(raw.trim())) {
                          change({ bihx_warning_mb: Number(raw.trim()) });
                        }
                      }}
                      onBlur={() => {
                        if (!warningInput.trim() && settings) {
                          setWarningInput(String(settings.bihx_warning_mb ?? 200));
                        }
                      }}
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
                    <Button
                      preset="secondary"
                      onClick={async () => {
                        const folder = await openFolderDialogNative();
                        if (folder && folder !== '__WEB_PICKER__') change({ shared_knowledge_dir: folder });
                      }}
                    >
                      选择目录…
                    </Button>
                  )}
                  {saveButton}
                </section>
              )}
            </>
          )}
          {settings && section === 'mcp' && (
            <>
              <section className="pref-card">
                <label className="pref-row">
                  <span>
                    外部 MCP 客户端<small>允许 Harness 调用本页已添加并启用的外部 MCP 服务工具。</small>
                  </span>
                  <Switch wrapLabel={false} checked={settings.mcp_client} onChange={(e) => change({ mcp_client: e.target.checked })} />
                </label>
                <label className="pref-row">
                  <span>
                    BI Harness MCP 服务端<small>允许其他 Agent 连接本机 BI Harness 并操作项目；这是入站连接。</small>
                  </span>
                  <Switch wrapLabel={false} checked={settings.mcp_server} onChange={(e) => change({ mcp_server: e.target.checked })} />
                </label>
                {saveButton}
              </section>
              <SettingsMcp
                key={`${String(saved?.mcp_client)}:${projectId || 'user'}`}
                enabled={!!saved?.mcp_client}
                projectId={projectId}
              />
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
