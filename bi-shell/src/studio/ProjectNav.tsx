import { Button } from '@crackrammer/prism-design-react';
import { useEffect, useRef, useState } from 'react';
import type { AgentJobSummary } from '../types';
import {
  IconClose,
  IconDatabase,
  IconFolder,
  IconFolderPlus,
  IconLayoutGrid,
  IconMore,
  IconPanelLeft,
  IconPlus,
  IconSettings,
} from '../components/Icons';
import { Dropdown, Dialog } from '../components/ui';
import { path, request } from './canvasStore';
import type { Board, Session } from './Harness';

export interface NavProject {
  id: string;
  title: string;
  folder?: string;
}
interface NavActions {
  projects: NavProject[];
  current: string;
  onNewProject: () => void;
  onOpenFolder: () => void;
  onManage: () => void;
  onRemoveProject?: (project: NavProject) => void;
  select: (pid: string, session?: string, document?: string) => void;
}
interface NavProps extends NavActions {
  sessions: Session[];
  sid: string;
  jobs: AgentJobSummary[];
  edit: (pid: string, id: string, patch: Partial<Session>) => Promise<void>;
  onSettings: () => void;
  onPanel: (key: 'files' | 'data') => void;
  activePanel?: string;
  visible: boolean;
  onClose: () => void;
  onError: (message: string) => void;
}

export function Glyph({
  name,
}: {
  name: 'search' | 'compose' | 'pin' | 'laptop' | 'detach' | 'expand' | 'restore' | 'save' | 'down' | 'archive';
}) {
  const shapes = {
    search: 'M21 21l-5-5m2-6a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
    compose: 'M12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6M9 15l1-4L19 2l3 3-9 9Z',
    pin: 'M15 3l6 6-3 1-4 5v4l-9-9h4l5-4zM9 15l-6 6',
    laptop: 'M4 17V6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v11M2 17h20l-1 2H3Z',
    detach: 'M10 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-5M14 3h7v7M21 3 10 14',
    expand: 'M4 9V4h5M15 4h5v5M4 15v5h5m6 0h5v-5',
    restore: 'M9 4v5H4m16 0h-5V4M4 15h5v5m6 0v-5h5',
    save: 'M20 8l-5-5H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2ZM7 4v5h8V4M7 20v-7h9v7',
    down: 'M6 9l6 6 6-6',
    archive: 'M3 4h18v4H3zM5 9v11h14V9m-9 4h4',
  };
  return (
    <svg
      viewBox="0 0 24 24"
      width="17"
      height="17"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={shapes[name]} />
    </svg>
  );
}

function ProjectActions({ onOpenFolder, onNewProject }: Pick<NavActions, 'onOpenFolder' | 'onNewProject'>) {
  return (
    <>
      <button onClick={onNewProject}>
        <IconFolderPlus />
        新建项目
      </button>
      <button onClick={onOpenFolder}>
        <IconFolder />
        打开已有文件夹
      </button>
    </>
  );
}

function elapsed(iso?: string) {
  if (!iso) return '';
  const hours = (Date.now() - Date.parse(iso)) / 3600000;
  if (!Number.isFinite(hours)) return '';
  if (hours < 1 / 60) return '刚刚';
  if (hours < 1) return Math.floor(hours * 60) + ' 分';
  if (hours < 24) return Math.floor(hours) + ' 时';
  if (hours < 7 * 24) return Math.floor(hours / 24) + ' 天';
  return new Date(iso).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function ProjectGroup({
  project,
  nav,
  archived,
  query,
  rename,
}: {
  project: NavProject;
  nav: NavProps;
  archived: boolean;
  query: string;
  rename: (s: Session) => void;
}) {
  const { current, sid, select, onError } = nav;
  const active = current === project.id;
  const [opened, setOpen] = useState(active),
    [more, setMore] = useState(false);
  const [recent, setRecent] = useState<Session[]>(),
    [failed, setFailed] = useState(false);
  const expand = opened || !!query || archived;
  const running = nav.jobs.filter((j) => j.project_id === project.id);
  const runningKey = running.map((j) => `${j.job_id}:${j.session_id || ''}:${j.status}`).join('|');
  useEffect(() => {
    if (active) setOpen(true);
  }, [active, sid]);
  useEffect(() => {
    if (active || !expand) return;
    const ctrl = new AbortController();
    setFailed(false);
    void request<{ sessions: Session[] }>(path(project.id) + '/sessions', 'GET', undefined, ctrl.signal)
      .then(({ sessions }) => {
        if (!ctrl.signal.aborted) setRecent(sessions);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailed(true);
      });
    return () => ctrl.abort();
  }, [project.id, active, expand, runningKey]);
  const sessions = active ? nav.sessions : recent;
  const match = project.title.toLowerCase().includes(query);
  const list =
    sessions?.filter(
      (s) => s.session_id !== 'new' && !!s.archived === archived && (match || s.title.toLowerCase().includes(query)),
    ) || [];
  if (sessions && !list.length && (!match || archived)) return null;
  const rows =
    more || query || archived ? list : list.filter((s, i) => i < 7 || s.pinned || (active && s.session_id === sid));
  async function edit(s: Session, patch: Partial<Session>) {
    try {
      await nav.edit(project.id, s.session_id, patch);
      if (!active) setRecent((prev) => prev?.map((r) => (r.session_id === s.session_id ? { ...r, ...patch } : r)));
    } catch (e) {
      onError(String(e));
    }
  }
  return (
    <section className="hs-project" aria-label={project.title}>
      <div className="hs-line hs-project-row" data-current={active}>
        <button
          className="hs-row-main"
          title={project.folder || project.title}
          aria-expanded={expand}
          onClick={() => {
            setOpen(!opened);
            if (!active && !opened && !query && !archived) select(project.id);
          }}
        >
          <span className="hs-folder" data-open={expand}>
            <IconFolder size={17} />
            <Glyph name="down" />
          </span>
          <span>{project.title}</span>
          {!expand && running.length > 0 && <span role="status" className="hs-running" aria-label="运行中" />}
        </button>
        {active && (
          <button className="hs-icon hs-row-hover" title="管理项目目录" onClick={nav.onManage}>
            <IconSettings size={15} />
          </button>
        )}
        <button
          className="hs-icon hs-row-hover"
          title={`在 ${project.title} 中新建聊天`}
          onClick={() => select(project.id, 'new')}
        >
          <Glyph name="compose" />
        </button>
        {nav.onRemoveProject && (
          <button
            className="hs-icon hs-row-hover hs-project-remove"
            title={`从侧边栏移除「${project.title}」（不删除本地文件）`}
            aria-label={`移除项目 ${project.title}`}
            onClick={(e) => {
              e.stopPropagation();
              nav.onRemoveProject?.(project);
            }}
          >
            <IconClose size={14} />
          </button>
        )}
      </div>
      {expand && (
        <div className="hs-session-rows">
          {failed && !active ? (
            <small>无法载入会话</small>
          ) : !sessions ? (
            <small>正在载入…</small>
          ) : !rows.length && !query ? (
            <small>暂无聊天</small>
          ) : null}
          {rows.map((s) => {
            const id = s.session_id;
            const task = running.find((j) => (j.session_id || 'default') === id);
            return (
              <div key={id} className="hs-line hs-session" data-selected={active && id === sid}>
                <button
                  className="hs-row-main"
                  onClick={() => select(project.id, id)}
                  title={s.title}
                  aria-current={active && id === sid ? 'page' : undefined}
                >
                  {task ? (
                    <span
                      className="hs-running"
                      role="status"
                      aria-label={task.status === 'running' ? '运行中' : '等待确认'}
                      data-waiting={task.status !== 'running'}
                    />
                  ) : s.pinned ? (
                    <Glyph name="pin" />
                  ) : null}
                  <span>{s.title}</span>
                  {task && task.status !== 'running' ? (
                    <small className="hs-pending-action">{task.status === 'waiting_approval' ? '待授权' : '待回答'}</small>
                  ) : (
                    <time dateTime={s.updated_at}>{elapsed(s.updated_at)}</time>
                  )}
                </button>
                <Dropdown label={<IconMore />} title={`${s.title} 的操作`} className="hs-icon hs-row-hover">
                  <button onClick={() => void edit(s, { pinned: !s.pinned })}>
                    <Glyph name="pin" />
                    {s.pinned ? '取消置顶' : '置顶'}
                  </button>
                  <button onClick={() => rename(s)}>
                    <Glyph name="compose" />
                    重命名
                  </button>
                  <button onClick={() => void edit(s, { archived: !s.archived })}>
                    <Glyph name="archive" />
                    {s.archived ? '恢复聊天' : '归档'}
                  </button>
                </Dropdown>
              </div>
            );
          })}
          {list.length > 7 && !query && !archived && (more || list.length > rows.length) && (
            <button className="hs-show-more" onClick={() => setMore(!more)}>
              {more ? '收起' : `显示更多 (${list.length - rows.length})`}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export function ProjectNav(props: NavProps) {
  const { projects, current, select } = props;
  const [archived, setArchived] = useState(false),
    [query, search] = useState(''),
    [showSearch, toggle] = useState(false);
  const [visible, setVisible] = useState(true);
  const [editing, rename] = useState<{ pid: string; id: string; title: string }>();
  const [savingRename, setSavingRename] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const { visible: navVisible, onClose: toggleNav } = props;
  useEffect(() => {
    if (showSearch && navVisible) input.current?.focus();
  }, [showSearch, navVisible]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'k') return;
      if (event.defaultPrevented || event.isComposing || document.querySelector('.settings-page, dialog[open], [role="dialog"], .st-focus')) return;
      if ((event.target as HTMLElement)?.closest?.('.ide-cm-host')) return;
      event.preventDefault();
      if (!navVisible) toggleNav();
      setVisible(true);
      toggle(true);
      input.current?.select();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [navVisible, toggleNav]);
  async function submit() {
    if (!editing?.title.trim() || savingRename) return;
    setSavingRename(true);
    setError('');
    try {
      await props.edit(editing.pid, editing.id, { title: editing.title.trim() });
      rename(undefined);
    } catch (e) {
      setError(String(e));
    } finally {
      setSavingRename(false);
    }
  }
  function reset() {
    setArchived(false);
    search('');
    toggle(false);
    setVisible(true);
  }
  return (
    <nav className="hs-nav" aria-label="项目和会话">
      <header className="hs-pane-head">
        <div className="hs-brand">
          <svg width="30" height="30" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
            <rect width="32" height="32" rx="9" />
            <g fill="white" transform="skewX(-10)">
              <rect x="10" y="15" width="4.6" height="9" rx="2.3" opacity=".72" />
              <rect x="16.5" y="7" width="4.6" height="17" rx="2.3" />
              <rect x="23" y="11" width="4.6" height="13" rx="2.3" opacity=".88" />
            </g>
          </svg>
          BI Harness
        </div>
        <button className="hs-icon" title="收起项目栏" onClick={props.onClose}>
          <IconPanelLeft size={18} />
        </button>
      </header>
      <div className="hs-nav-actions">
        <Button
          preset="primary"
          className="hs-create-chat"
          onClick={() => {
            reset();
            select(current, 'new');
          }}
        >
          <IconPlus size={18} />
          新聊天
        </Button>
        <button
          className="hs-nav-button"
          ref={searchButton}
          title="搜索项目与聊天"
          aria-expanded={showSearch}
          aria-keyshortcuts="Control+K Meta+K"
          onClick={() => {
            toggle(!showSearch);
            search('');
            setVisible(true);
          }}
        >
          <Glyph name="search" />
          搜索
          <kbd aria-hidden="true">{navigator.platform.includes('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>
        </button>
        {showSearch && (
          <input
            className="hs-search"
            ref={input}
            value={query}
            aria-label="搜索项目与聊天"
            placeholder="搜索项目与聊天"
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                e.stopPropagation();
                reset();
                searchButton.current?.focus();
              }
            }}
          />
        )}
        {current && (
          <>
            <button className="hs-nav-button" aria-pressed={props.activePanel === 'files'} onClick={() => props.onPanel('files')}>
              <IconFolder size={17} />项目文件
            </button>
            <button className="hs-nav-button" aria-pressed={props.activePanel === 'data'} onClick={() => props.onPanel('data')}>
              <IconDatabase size={17} />数据与视图
            </button>
          </>
        )}
      </div>
      <div className="hs-project-label">
        <button className="hs-nav-button" aria-expanded={visible} onClick={() => setVisible(!visible)}>
          {archived ? '已归档的聊天' : '项目'}
          <Glyph name="down" />
        </button>
        <Dropdown className="hs-icon" title="添加项目" label={<IconPlus size={18} />}>
          <ProjectActions {...props} />
        </Dropdown>
      </div>
      {visible && (
        <div className="hs-projects">
          {projects.map((project) => (
            <ProjectGroup
              key={project.id}
              nav={props}
              project={project}
              archived={archived}
              query={query.trim().toLowerCase()}
              rename={(s) => {
                setError('');
                rename({ pid: project.id, id: s.session_id, title: s.title });
              }}
            />
          ))}
          <div className="hs-no-projects">
            {archived ? '暂无已归档的聊天' : query ? '没有符合条件的结果' : '添加项目开始工作'}
          </div>
        </div>
      )}
      <div className="hs-nav-foot">
        <button
          className="hs-nav-button"
          title={archived ? '返回聊天' : '已归档的聊天'}
          aria-pressed={archived}
          onClick={() => {
            setArchived(!archived);
            setVisible(true);
          }}
        >
          <Glyph name="archive" />
          {archived ? '返回聊天' : '已归档的聊天'}
        </button>
        <Button variant="text" className="hs-nav-button" onClick={props.onSettings}>
          <IconSettings size={17} />
          设置
        </Button>
      </div>
      {editing && (
        <Dialog
          open
          busy={savingRename}
          title="重命名聊天"
          onClose={() => {
            if (!savingRename) rename(undefined);
          }}
          footer={
            <>
              <Button preset="secondary" disabled={savingRename} onClick={() => rename(undefined)}>
                取消
              </Button>
              <Button
                preset="primary"
                disabled={savingRename || !editing.title.trim()}
                onClick={() => void submit()}
              >
                {savingRename ? '保存中…' : '保存'}
              </Button>
            </>
          }
        >
          <input
            autoFocus
            className="cdx-input"
            value={editing.title}
            disabled={savingRename}
            maxLength={100}
            aria-label="聊天名称"
            onChange={(e) => rename({ ...editing, title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void submit();
            }}
          />
          {error && <div role="alert">{error}</div>}
        </Dialog>
      )}
    </nav>
  );
}

export function ContextBar(
  props: NavActions & {
    fixed: boolean;
    extra: string[];
    board?: Board;
    documents: Board[];
    changeBoard: (id: string) => void;
    newBoard: () => void;
    openBoard: () => void;
  },
) {
  const { current, projects, board, extra } = props;
  const active = projects.find((p) => p.id === current);
  return (
    <div className="hs-context">
      <span className="hs-machine">
        <Glyph name="laptop" />
        <span>本地</span>
      </span>
      <Dropdown
        label={
          <>
            <IconFolder size={16} />
            <span>{active?.title || current}</span>
            <Glyph name="down" />
          </>
        }
        title={props.fixed ? '项目目录' : '切换项目'}
        className="hs-context-button"
        align="start"
      >
        {props.fixed ? (
          <small>当前会话已固定项目 · 新聊天可切换</small>
        ) : (
          <>
            {projects.map((p) => (
              <button
                key={p.id}
                title={p.folder}
                onClick={() => {
                  if (p.id !== current) props.select(p.id);
                }}
              >
                <IconFolder />
                {p.title}
                {p.id === current ? ' ✓' : ''}
              </button>
            ))}
            <ProjectActions {...props} />
          </>
        )}
        <button onClick={props.onManage}>
          <IconSettings />
          管理目录
        </button>
      </Dropdown>
      {extra.length > 0 && (
        <button className="hs-context-button" title={extra.join('\n')} onClick={props.onManage}>
          +{extra.length}
        </button>
      )}
      {board && (
        <div className="hs-doc-chip">
          <Dropdown
            label={
              <>
                <IconLayoutGrid />
                <span>
                  {board.title}
                  {board.dirty ? ' •' : ''}
                </span>
                <Glyph name="down" />
              </>
            }
            className="hs-context-button"
            title="切换绑定看板"
          >
            {props.documents.map((d) => (
              <button key={d.document_id} title={d.path} onClick={() => props.changeBoard(d.document_id)}>
                {d.title}
                {board.document_id === d.document_id ? ' ✓' : ''}
              </button>
            ))}
            <button onClick={props.newBoard}>
              <IconPlus />
              新建看板
            </button>
            <button onClick={props.openBoard}>
              <IconFolder />
              打开看板…
            </button>
          </Dropdown>
          <button className="hs-icon" onClick={() => props.changeBoard('')} title="解除看板绑定">
            <IconClose size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
