import { useMemo, useState } from 'react';
import type { ProjectSummary, AgentJobSummary } from '../types';
import type { RecentWorkspaceEntry } from './LeftSidebar';
import { IconFolder, IconLayoutGrid, IconPlus, IconSettings, IconArrowUp } from '../components/Icons';
import { openFolderInNewWindow } from '../platform/bridge';

export function StudioHome({
  projects,
  recent,
  jobs,
  open,
  openJob,
  folder,
  create,
  openBoard,
  settings,
}: {
  projects: ProjectSummary[];
  recent: RecentWorkspaceEntry[];
  jobs: AgentJobSummary[];
  open: (id: string) => void;
  openJob: (job: AgentJobSummary) => void;
  folder: (path?: string) => void;
  create: () => void;
  openBoard: () => void;
  settings: () => void;
}) {
  const [search, set] = useState('');
  const items = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; path?: string; date?: string; phase?: string; project?: ProjectSummary }
    >();
    for (const p of projects)
      map.set(p.project_id, {
        id: p.project_id,
        name: p.title || p.project_id,
        project: p,
        date: p.updated_at,
        phase: p.phase,
      });
    for (const r of recent)
      if (r.exists !== false)
        map.set(r.folder_id, {
          ...map.get(r.folder_id),
          id: r.folder_id,
          name: r.name,
          path: r.path,
          date: r.last_opened_at,
          phase: r.phase,
        });
    return [...map.values()].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }, [projects, recent]);
  const shown = items.filter((x) => `${x.name} ${x.path || x.id}`.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <main className="st-home">
      <div>
        <div className="home-heading">
          <div>
            <h1>项目</h1>
            <p>从会话开始，或直接打开一份看板。</p>
          </div>
          <div className="st-inline">
            <button className="cdx-btn" onClick={openBoard}>
              打开 .bihx
            </button>
            <button className="cdx-btn" onClick={() => folder()}>
              <IconFolder />
              打开目录
            </button>
            <button className="cdx-btn cdx-btn-dark" onClick={create}>
              <IconPlus />
              新建项目
            </button>
          </div>
        </div>
        {jobs.length > 0 && (
          <section className="home-jobs">
            <h3>正在进行</h3>
            {jobs.map((j) => (
              <button key={j.job_id} onClick={() => openJob(j)} title={j.user_message}>
                <i />
                {j.project_title} · {j.user_message.slice(0, 28)}
                <span>{j.status === 'running' ? '分析中' : '需要你确认'}</span>
              </button>
            ))}
          </section>
        )}
        <div className="home-search">
          <h3>最近使用</h3>
          <input
            type="search"
            aria-label="搜索项目"
            placeholder="搜索名称或路径"
            value={search}
            onChange={(e) => set(e.target.value)}
          />
        </div>
        <div className="home-list">
          {shown.map((x) => (
            <div className="home-row" key={x.id}>
              <button onClick={() => (x.path ? folder(x.path) : open(x.id))}>
                <span className="home-icon">{x.path ? <IconFolder size={20} /> : <IconLayoutGrid size={20} />}</span>
                <span>
                  <b>{x.name}</b>
                  <small>{x.path || x.project?.description || x.id}</small>
                </span>
                <span>{x.project ? `${x.project.widget_count} 个组件` : ''}</span>
                <span>{x.phase === 'phase_2_modeling' ? '看板' : '探查'}</span>
                <time>{x.date ? new Date(x.date).toLocaleDateString('zh-CN') : ''}</time>
              </button>
              {x.path && (
                <button title="在新窗口打开" onClick={() => void openFolderInNewWindow(x.path!)}>
                  <IconArrowUp style={{ transform: 'rotate(45deg)' }} />
                </button>
              )}
            </div>
          ))}
          {!shown.length && (
            <div className="st-empty">{search ? '没有匹配的项目' : '选择本地文件夹或新建项目，即可开始。'}</div>
          )}
        </div>
        <button className="home-settings" onClick={settings}>
          <IconSettings />
          设置与模型
        </button>
      </div>
    </main>
  );
}
