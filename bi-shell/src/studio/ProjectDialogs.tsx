import { Button, Switch } from '@crackrammer/prism-design-react';
import { useState } from 'react';
import { IconClose, IconFolder } from '../components/Icons';
import { Dialog, Select } from '../components/ui';
import { openFolderDialogNative } from '../platform/bridge';
import { request, path } from './canvasStore';
import { modes, type Mode } from './Harness';
import { FolderPickerModal } from './FolderPickerModal';
import type { RecentWorkspaceEntry } from './FilePanel';

export type ProjectAction = 'create' | 'manage' | 'open-board';
const titles = {
  create: '新建项目',
  manage: '项目与目录',
  'open-board': '打开 .bihx 看板',
};

interface Props {
  action: ProjectAction;
  recent: RecentWorkspaceEntry[];
  defaultRoot: string;
  project?: {
    project_id: string;
    folder_path?: string;
    extra_dirs?: string[];
    state: { inherit_global_calibers?: boolean; permission_mode?: Mode | 'inherit' };
  };
  close: () => void;
  created: (pid: string) => void;
  updated: (defaultRoot: string) => void;
  opened: (file: string, inProject: boolean) => void;
  onRemoveProject?: () => void;
}

function FolderField({
  title,
  value,
  onChange,
  recent,
  placeholder,
}: {
  title: string;
  value: string;
  onChange: (p: string) => void;
  recent: RecentWorkspaceEntry[];
  placeholder?: string;
}) {
  const [picker, show] = useState(false);
  async function browse() {
    const root = await openFolderDialogNative();
    if (root === '__WEB_PICKER__') show(true);
    else if (root) onChange(root);
  }
  return (
    <div className="hs-folder-field">
      <input
        aria-label={title}
        className="cdx-input"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <Button preset="secondary" onClick={() => void browse()} title={`浏览${title}`}>
        <IconFolder />
        选择
      </Button>
      {picker && (
        <FolderPickerModal open recent={recent} onClose={() => show(false)} onSelectPath={async (p) => onChange(p)} />
      )}
    </div>
  );
}

export function ProjectDialogs({
  action,
  defaultRoot,
  project,
  recent,
  close,
  updated,
  created,
  opened,
  onRemoveProject,
}: Props) {
  const [name, setName] = useState('');
  const [location, change] = useState(action === 'manage' ? defaultRoot : defaultRoot.replace(/[/\\][^/\\]+$/, ''));
  const [other, setOther] = useState('');
  const [extra, setExtra] = useState(project?.extra_dirs || []);
  const [inherit, setInherit] = useState(project?.state.inherit_global_calibers !== false);
  const [permission, setPermission] = useState<Mode | 'inherit'>(project?.state.permission_mode || 'inherit');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const create = action === 'create',
    manage = action === 'manage';
  async function submit() {
    if (busy || (!manage && !name.trim())) return;
    setBusy(true);
    setError('');
    try {
      if (create) {
        const { project_id } = await request<{ project_id: string }>('/api/studio/projects', 'POST', {
          name: name.trim(),
          parent: location.trim(),
        });
        created(project_id);
      } else if (manage) {
        const dirs = Array.from(new Set([...extra, other.trim()].filter(Boolean)));
        if (project) {
          const base = path(project.project_id);
          if (JSON.stringify(dirs) !== JSON.stringify(project.extra_dirs || []))
            await request(base + '/dirs', 'POST', { extra_dirs: dirs });
          if (
            inherit !== (project.state.inherit_global_calibers !== false) ||
            permission !== (project.state.permission_mode || 'inherit')
          ) {
            await request(base + '/settings', 'POST', {
              permission_mode: permission,
              inherit_global_calibers: inherit,
            });
          }
        }
        const root =
          location.trim() === defaultRoot
            ? defaultRoot
            : (
                await request<{ default_root: string }>('/api/studio/default-project', 'POST', {
                  path: location.trim(),
                })
              ).default_root;
        updated(root);
      } else opened(name.trim(), action === 'open-board');
      close();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      title={titles[action]}
      onClose={close}
      busy={busy}
      footer={
        <>
          <Button preset="secondary" onClick={close} disabled={busy}>
            取消
          </Button>
          <Button
            preset="primary"
            onClick={() => void submit()}
            disabled={busy || (!manage && !name.trim())}
          >
            {busy ? '正在处理…' : manage ? '保存' : create ? '创建并打开' : '打开'}
          </Button>
        </>
      }
    >
      <div className="hs-fields">
        {!manage && (
          <label>
            {create ? '项目名称' : '本地 .bihx 文件路径'}
            <input
              autoFocus
              className="cdx-input"
              value={name}
              placeholder={create ? '输入名称，新建同名文件夹' : '例如 sales.bihx'}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
              }}
            />
          </label>
        )}
        {create && (
          <>
            保存位置
            <FolderField title="保存位置" recent={recent} value={location} onChange={change} />
          </>
        )}
        {manage && (
          <>
            {project && (
              <>
                <div>
                  <strong>主目录</strong>
                  <div className="hs-path">{project.folder_path}</div>
                </div>
                <div>
                  <strong>附加目录</strong>
                  <small>可读写。移除目录不会删除本地文件。</small>
                </div>
                {extra.map((p) => (
                  <div className="hs-folder-field" key={p}>
                    <span className="hs-path">{p}</span>
                    <button title="移除目录" className="hs-icon" onClick={() => setExtra(extra.filter((x) => x !== p))}>
                      <IconClose />
                    </button>
                  </div>
                ))}
                <FolderField
                  title="附加目录"
                  recent={recent}
                  value={other}
                  placeholder="选择或输入附加目录路径"
                  onChange={setOther}
                />
                <Button
                  preset="secondary"
                  disabled={!other.trim()}
                  onClick={() => {
                    setExtra([...new Set([...extra, other.trim()])]);
                    setOther('');
                  }}
                >
                  ＋ 继续添加
                </Button>
                <label className="hs-setting-row">
                  沿用全局指标口径
                  <Switch wrapLabel={false} checked={inherit} onChange={(e) => setInherit(e.target.checked)} />
                </label>
                <label className="hs-setting-row">
                  项目权限
                  <Select value={permission} onChange={(e) => setPermission(e.target.value as Mode | 'inherit')}>
                    <option value="inherit">跟随全局</option>
                    {modes.map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </label>
              </>
            )}
            <div className="hs-setting-row">
              <strong>默认项目目录</strong>
              <Button preset="secondary" onClick={() => change('')}>
                恢复默认
              </Button>
            </div>
            <FolderField
              title="默认项目目录"
              recent={recent}
              value={location}
              placeholder="系统文档 / BI Harness"
              onChange={change}
            />
            <small>启动时优先打开上次使用的有效项目，否则使用此目录。</small>
            {project && onRemoveProject && (
              <div className="hs-danger-zone">
                <div>
                  <strong>从侧边栏移除此项目</strong>
                  <small>仅从侧边栏与最近记录中移除，不会删除您电脑上的本地文件夹与文件。</small>
                </div>
                <Button
                  type="button"
                  color="danger"
                  variant="outlined"
                  disabled={busy}
                  onClick={() => {
                    close();
                    onRemoveProject();
                  }}
                >
                  移除项目
                </Button>
              </div>
            )}
          </>
        )}
        {error && (
          <div className="bih-error-box" role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}
