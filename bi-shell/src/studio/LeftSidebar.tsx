import { useState } from 'react';
import { apiFetch, apiUrl, openFolderDialogNative } from '../platform/bridge';
import type { AgentJobSummary, ProjectSummary } from '../types';
import {
  IconBrain,
  IconCode,
  IconDatabase,
  IconFile,
  IconFilePlus,
  IconFolder,
  IconFolderPlus,
  IconGlobe,
  IconImage,
  IconLayers,
  IconRefresh,
  IconSettings,
  IconTable,
} from '../components/Icons';

export interface FileTreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'data' | 'sql' | 'python' | 'markdown' | 'json' | 'image' | 'db' | 'html' | 'other';
  ext?: string;
  size?: number;
  children?: FileTreeNode[];
}

export interface FileRootTree {
  alias: string;
  name: string;
  path: string;
  is_primary: boolean;
  nodes: FileTreeNode[];
}

export interface RelationEntry {
  name: string;
  kind: string;
  row_count?: number;
  columns?: Array<{ name: string; type: string }>;
}

export interface DataDocSummary {
  doc_id: string;
  table_name: string;
  full_table_name?: string;
  title: string;
  subtitle?: string;
  version?: string;
  data_status?: string;
  total_fields?: number;
  updated_at?: string;
}

export interface RecentWorkspaceEntry {
  folder_id: string;
  path: string;
  name: string;
  layout: string;
  phase?: string;
  last_opened_at?: string;
  exists?: boolean;
}

interface LeftSidebarProps {
  sessions?: React.ReactNode;
  projectId: string;
  folderPath?: string;
  extraDirs?: string[];
  layout?: string;
  initialized?: boolean;
  inheritGlobalCalibers: boolean;
  activePanel: 'files' | 'tables' | 'workspaces' | 'skills';
  open: boolean;
  width: number;
  fileRoots: FileRootTree[];
  fileTree: FileTreeNode[];
  relations: RelationEntry[];
  views: Array<{ view_name: string; sql_path?: string }>;
  dataDocs?: DataDocSummary[];
  skills: Array<{ name: string; scope?: string; title?: string; has_macros?: boolean }>;
  projects: ProjectSummary[];
  recentWorkspaces: RecentWorkspaceEntry[];
  allJobs: AgentJobSummary[];
  openJob: (job: AgentJobSummary) => void;
  activeFilePath: string | null;
  onChangePanel: (panel: 'files' | 'tables' | 'workspaces' | 'skills') => void;
  onRefreshTree: () => void;
  onOpenFile: (node: FileTreeNode) => void;
  onCreateNewFile: (relPath: string) => Promise<void> | void;
  onCreateNewFolder: (relPath: string) => Promise<void> | void;
  onAddExtraDir: (dirPath: string) => Promise<void> | void;
  onQueryRelation: (relName: string) => void;
  onToggleInheritGlobal: (next: boolean) => void;
  onSwitchProject: (projectId: string) => void;
  onOpenFolderPath: (folderPath: string) => void;
  onOpenNewWorkspaceModal: () => void;
  onOpenUnifiedSettings: (section?: 'llm' | 'general' | 'skills_mcp') => void;
  onOpenMemoryTab: () => void;
}

function renderFileIcon(kind: string) {
  switch (kind) {
    case 'dir':
      return <IconFolder size={14} />;
    case 'data':
      return <IconTable size={14} />;
    case 'sql':
    case 'python':
    case 'json':
      return <IconCode size={14} />;
    case 'db':
      return <IconDatabase size={14} />;
    case 'html':
      return <IconGlobe size={14} />;
    case 'image':
      return <IconImage size={14} />;
    default:
      return <IconFile size={14} />;
  }
}

function formatBytes(n?: number): string {
  if (!n) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / (1024 * 1024)).toFixed(1)}M`;
}

export function LeftSidebar({
  sessions,
  projectId,
  folderPath,
  extraDirs = [],
  layout,
  initialized,
  inheritGlobalCalibers,
  activePanel,
  open,
  width,
  fileRoots,
  fileTree,
  relations,
  views,
  dataDocs = [],
  skills,
  projects,
  recentWorkspaces,
  allJobs,
  openJob,
  activeFilePath,
  onChangePanel,
  onRefreshTree,
  onOpenFile,
  onCreateNewFile,
  onCreateNewFolder,
  onAddExtraDir,
  onQueryRelation,
  onToggleInheritGlobal,
  onSwitchProject,
  onOpenFolderPath,
  onOpenNewWorkspaceModal,
  onOpenUnifiedSettings,
  onOpenMemoryTab,
}: LeftSidebarProps) {
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [uploading, setUploading] = useState(false);
  const [creatingMode, setCreatingMode] = useState<null | 'file' | 'folder' | 'mount'>(null);
  const [createInput, setCreateInput] = useState('');
  const [docExportMsg, setDocExportMsg] = useState<string | null>(null);

  const handleExportSingleDoc = async (docId: string) => {
    setDocExportMsg(`导出 ${docId}...`);
    try {
      const r = await apiFetch(
        `/api/projects/${encodeURIComponent(projectId)}/docs/${encodeURIComponent(docId)}/export`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      );
      const d = await r.json();
      if (!r.ok || d.error) {
        setDocExportMsg(`导出失败: ${d.message || d.detail || '未知错误'}`);
      } else {
        setDocExportMsg(`已导出 ${docId}.html (${d.file_size_kb} KB)`);
        const dl = document.createElement('a');
        dl.href = apiUrl(
          `/api/projects/${encodeURIComponent(projectId)}/exports/${encodeURIComponent(`${docId}.html`)}`,
        );
        dl.download = `${docId}.html`;
        dl.click();
      }
    } catch (e) {
      setDocExportMsg(`导出异常: ${String(e)}`);
    }
  };

  const handleExportAllDocs = async () => {
    setDocExportMsg('批量导出全部数据文档...');
    try {
      const r = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/docs/export-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const d = await r.json();
      if (!r.ok || d.error) {
        setDocExportMsg(`导出失败: ${d.message || d.detail || '未知错误'}`);
      } else {
        setDocExportMsg(`已导出 ${d.count} 个 HTML 文档到 exports/`);
        onRefreshTree();
      }
    } catch (e) {
      setDocExportMsg(`导出异常: ${String(e)}`);
    }
  };

  const activeJobs = allJobs.filter(
    (j) => j.status === 'running' || j.status === 'waiting_approval' || j.status === 'waiting_user',
  );
  const activeJobCount = activeJobs.length;
  const jobByProject = new Map(activeJobs.map((job) => [job.project_id, job]));

  const toggleDir = (p: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [p]: !prev[p] }));
  };

  const handleReveal = async (relPath: string, target: 'finder' | 'vscode') => {
    await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files/reveal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relPath, target }),
    });
  };

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      for (const f of Array.from(files)) {
        const fd = new FormData();
        fd.append('file', f);
        await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files/upload`, {
          method: 'POST',
          body: fd,
        });
      }
      onRefreshTree();
    } finally {
      setUploading(false);
    }
  };

  const handleSubmitCreate = async () => {
    const val = createInput.trim();
    if (!val) {
      setCreatingMode(null);
      return;
    }
    const mode = creatingMode;
    setCreatingMode(null);
    setCreateInput('');
    if (mode === 'file') {
      await onCreateNewFile(val);
    } else if (mode === 'folder') {
      await onCreateNewFolder(val);
    } else if (mode === 'mount') {
      await onAddExtraDir(val);
    }
  };

  const handlePickExtraDir = async () => {
    const picked = await openFolderDialogNative();
    if (picked === '__WEB_PICKER__') {
      setCreatingMode('mount');
      setCreateInput('');
    } else if (typeof picked === 'string' && picked.trim()) {
      await onAddExtraDir(picked);
    }
  };

  const renderNode = (node: FileTreeNode, depth = 0) => {
    if (node.kind === 'dir') {
      const closed = Boolean(collapsedDirs[node.path]);
      return (
        <div key={node.path}>
          <button
            type="button"
            className="cdx-tree-row"
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            onClick={() => toggleDir(node.path)}
          >
            <span className="cdx-tree-caret">{closed ? '▸' : '▾'}</span>
            <span className="cdx-tree-icon">{renderFileIcon('dir')}</span>
            <span className="cdx-tree-name">{node.name}</span>
          </button>
          {!closed && (node.children || []).map((c) => renderNode(c, depth + 1))}
        </div>
      );
    }
    const isActive = activeFilePath === node.path;
    return (
      <button
        key={node.path}
        type="button"
        className={`cdx-tree-row ${isActive ? 'active' : ''}`}
        style={{ paddingLeft: `${20 + depth * 14}px` }}
        title={node.path}
        onClick={() => onOpenFile(node)}
      >
        <span className="cdx-tree-icon">{renderFileIcon(node.kind)}</span>
        <span className="cdx-tree-name">{node.name}</span>
        <span className="cdx-tree-size tabular">{formatBytes(node.size)}</span>
      </button>
    );
  };

  const effectiveRoots: FileRootTree[] =
    fileRoots.length > 0
      ? fileRoots
      : [
          {
            alias: 'primary',
            name: folderPath ? folderPath.split('/').pop() || projectId : projectId,
            path: folderPath || '',
            is_primary: true,
            nodes: fileTree,
          },
        ];

  return (
    <aside className="cdx-left-shell" style={{ width: open ? `${width}px` : '48px' }} aria-label="项目侧边栏">
      {/* Left Fixed Icon Rail + Bottom Settings Button */}
      <div className="cdx-rail cdx-rail-left">
        <div className="cdx-rail-group">
          <button
            type="button"
            className={`cdx-rail-btn ${open && activePanel === 'files' ? 'active' : ''}`}
            title="文件树"
            onClick={() => onChangePanel('files')}
          >
            <IconFolder size={17} />
            <span>文件</span>
          </button>
          <button
            type="button"
            className={`cdx-rail-btn ${open && activePanel === 'tables' ? 'active' : ''}`}
            title="DuckDB 表与视图"
            onClick={() => onChangePanel('tables')}
          >
            <IconDatabase size={17} />
            <span>数据</span>
          </button>
          <button
            type="button"
            className={`cdx-rail-btn ${open && activePanel === 'workspaces' ? 'active' : ''}`}
            title="项目与后台任务"
            onClick={() => onChangePanel('workspaces')}
          >
            <span style={{ position: 'relative', display: 'inline-flex' }}>
              <IconLayers size={17} />
              {activeJobCount > 0 && <span className="cdx-rail-dot" title={`${activeJobCount} 个后台任务运行中`} />}
            </span>
            <span>项目</span>
          </button>
          <button
            type="button"
            className={`cdx-rail-btn ${open && activePanel === 'skills' ? 'active' : ''}`}
            title="口径记忆与领域 Skills"
            onClick={() => onChangePanel('skills')}
          >
            <IconBrain size={17} />
            <span>技能</span>
          </button>
        </div>

        {/* Bottom-Left Pinned Settings Button */}
        <div className="cdx-rail-bottom">
          <button
            type="button"
            id="btn-bottom-left-settings"
            className="cdx-rail-btn"
            title="统一设置（模型 API / 全局知识库 / Skills / MCP）"
            onClick={() => onOpenUnifiedSettings('llm')}
          >
            <IconSettings size={17} />
            <span>设置</span>
          </button>
        </div>
      </div>

      {/* Expandable Sidecar Content Body (Non-scrolling outer shell; inner list scrolls) */}
      {open && (
        <div className="cdx-side-body">
          {activePanel === 'files' && (
            <>
              {sessions}
              <div className="cdx-side-hd">
                <div style={{ minWidth: 0 }}>
                  <div className="cdx-side-title" title={folderPath}>
                    {folderPath ? folderPath.split('/').pop() : projectId}
                  </div>
                  <div className="cdx-side-sub">
                    {extraDirs.length > 0
                      ? `主目录 + ${extraDirs.length} 附加目录`
                      : layout === 'folder'
                        ? initialized
                          ? '.bih 已就绪'
                          : '目录浏览中'
                        : '项目文件'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '2px', flexShrink: 0 }}>
                  <button
                    type="button"
                    className="cdx-icon-ghost"
                    title="新建文件"
                    aria-label="新建文件"
                    onClick={() => {
                      setCreatingMode('file');
                      setCreateInput('');
                    }}
                  >
                    <IconFilePlus size={15} />
                  </button>
                  <button
                    type="button"
                    className="cdx-icon-ghost"
                    title="新建文件夹"
                    aria-label="新建文件夹"
                    onClick={() => {
                      setCreatingMode('folder');
                      setCreateInput('');
                    }}
                  >
                    <IconFolderPlus size={15} />
                  </button>
                  <button
                    type="button"
                    className="cdx-icon-ghost"
                    title="刷新文件树"
                    aria-label="刷新文件树"
                    onClick={onRefreshTree}
                  >
                    <IconRefresh size={14} />
                  </button>
                </div>
              </div>

              {creatingMode && (
                <div className="cdx-inline-create">
                  <input
                    type="text"
                    className="cdx-input"
                    style={{ fontSize: '12px', padding: '5px 8px' }}
                    autoFocus
                    placeholder={
                      creatingMode === 'file'
                        ? '输入文件名（如 scripts/check.sql）'
                        : creatingMode === 'folder'
                          ? '输入文件夹名（如 analysis）'
                          : '输入附加挂载目录绝对路径'
                    }
                    value={createInput}
                    onChange={(e) => setCreateInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleSubmitCreate();
                      } else if (e.key === 'Escape') {
                        setCreatingMode(null);
                      }
                    }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px', marginTop: '5px' }}>
                    <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => setCreatingMode(null)}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="cdx-btn cdx-btn-dark cdx-btn-sm"
                      onClick={() => void handleSubmitCreate()}
                    >
                      确定
                    </button>
                  </div>
                </div>
              )}

              <div className="cdx-side-actions">
                <label className="cdx-mini-btn" style={{ cursor: 'pointer' }}>
                  {uploading ? '上传中...' : '上传'}
                  <input
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    onChange={(e) => void handleUploadFiles(e.target.files)}
                  />
                </label>
                <button
                  type="button"
                  className="cdx-mini-btn"
                  onClick={() => void handlePickExtraDir()}
                  title="为当前项目额外挂载一个本地目录"
                >
                  + 挂载目录
                </button>
                <button type="button" className="cdx-mini-btn" onClick={() => void handleReveal('', 'finder')}>
                  Finder
                </button>
              </div>

              <div
                className="cdx-tree-scroll"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (e.dataTransfer.files?.length) void handleUploadFiles(e.dataTransfer.files);
                }}
              >
                {effectiveRoots.map((rt) => (
                  <div key={rt.alias} style={{ marginBottom: effectiveRoots.length > 1 ? '8px' : 0 }}>
                    {effectiveRoots.length > 1 && (
                      <div className="cdx-root-hdr" title={rt.path}>
                        <span>{rt.name}</span>
                        <span className="cdx-cat-badge">{rt.is_primary ? '主目录' : `@${rt.alias}`}</span>
                      </div>
                    )}
                    {rt.nodes.length === 0 ? (
                      <div className="cdx-empty-note">目录为空，点击右上角「新建文件」或拖入 CSV / Excel。</div>
                    ) : (
                      rt.nodes.map((n) => renderNode(n, 0))
                    )}
                  </div>
                ))}
              </div>
            </>
          )}

          {activePanel === 'tables' && (
            <>
              <div className="cdx-side-hd">
                <div className="cdx-side-title">DuckDB 表与视图 ({relations.length})</div>
                <button type="button" className="cdx-icon-ghost" onClick={onRefreshTree} title="刷新">
                  <IconRefresh size={14} />
                </button>
              </div>
              <div className="cdx-tree-scroll">
                {relations.length === 0 ? (
                  <div className="cdx-empty-note">
                    尚未物化 DuckDB 表。点击左侧 CSV/Excel 文件即可零拷贝预览并一键建表。
                  </div>
                ) : (
                  relations.map((r) => (
                    <button
                      key={r.name}
                      type="button"
                      className="cdx-tree-row"
                      style={{ paddingLeft: '12px' }}
                      onClick={() => onQueryRelation(r.name)}
                      title="点击在 SQL 编辑器查询前 100 行"
                    >
                      <span className="cdx-tree-icon">
                        {r.kind === 'VIEW' ? <IconCode size={13} /> : <IconTable size={13} />}
                      </span>
                      <span className="cdx-tree-name">{r.name}</span>
                      <span className="cdx-tree-size">{r.kind === 'VIEW' ? 'VIEW' : 'TBL'}</span>
                    </button>
                  ))
                )}
                {views.length > 0 && (
                  <div className="cdx-root-hdr" style={{ marginTop: '8px' }}>
                    SQL 视图定义 ({views.length})
                  </div>
                )}
                {views.map((v) => (
                  <button
                    key={v.view_name}
                    type="button"
                    className="cdx-tree-row"
                    style={{ paddingLeft: '14px' }}
                    onClick={() =>
                      onOpenFile({
                        name: `${v.view_name}.sql`,
                        path: `views/${v.view_name}.sql`,
                        kind: 'sql',
                        ext: '.sql',
                      })
                    }
                  >
                    <span className="cdx-tree-icon">
                      <IconFile size={13} />
                    </span>
                    <span className="cdx-tree-name">{v.view_name}.sql</span>
                  </button>
                ))}

                <div
                  className="cdx-root-hdr"
                  style={{
                    marginTop: '10px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    paddingRight: '8px',
                  }}
                >
                  <span>数据集文档 ({dataDocs.length})</span>
                  {dataDocs.length > 0 && (
                    <button
                      type="button"
                      className="cdx-btn cdx-btn-sm"
                      style={{ fontSize: '11px', padding: '1px 6px' }}
                      onClick={() => void handleExportAllDocs()}
                      title="导出当前项目全部数据集文档 HTML"
                    >
                      全部导出
                    </button>
                  )}
                </div>
                {docExportMsg && (
                  <div style={{ padding: '4px 12px', fontSize: '11px', color: '#1d4ed8' }}>{docExportMsg}</div>
                )}
                {dataDocs.length === 0 ? (
                  <div className="cdx-empty-note" style={{ paddingTop: '6px' }}>
                    暂无数据集文档。可通过 <code>bih doc upsert</code> 或让助手生成。
                  </div>
                ) : (
                  dataDocs.map((doc) => (
                    <div
                      key={doc.doc_id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '3px 8px 3px 12px',
                        fontSize: '12px',
                      }}
                    >
                      <button
                        type="button"
                        className="cdx-tree-row"
                        style={{ flex: 1, minWidth: 0, padding: '4px 4px' }}
                        title={`${doc.title} (${doc.total_fields ?? 0} 列)`}
                        onClick={() =>
                          onOpenFile({
                            name: `${doc.doc_id}.json`,
                            path: `docs/${doc.doc_id}.json`,
                            kind: 'json',
                            ext: '.json',
                          })
                        }
                      >
                        <span className="cdx-tree-icon">
                          <IconGlobe size={13} />
                        </span>
                        <span className="cdx-tree-name">{doc.table_name}</span>
                        {doc.total_fields ? <span className="cdx-tree-size">{doc.total_fields}列</span> : null}
                      </button>
                      <a
                        href={apiUrl(
                          `/api/projects/${encodeURIComponent(projectId)}/docs/${encodeURIComponent(doc.doc_id)}/preview`,
                        )}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="cdx-icon-ghost"
                        style={{ fontSize: '11px', textDecoration: 'none', padding: '2px 4px' }}
                        title="在新标签页预览渲染后的 HTML 数据文档"
                      >
                        预览
                      </a>
                      <button
                        type="button"
                        className="cdx-icon-ghost"
                        style={{ fontSize: '11px', padding: '2px 4px' }}
                        onClick={() => void handleExportSingleDoc(doc.doc_id)}
                        title="导出为单文件 HTML"
                      >
                        导出
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {activePanel === 'workspaces' && (
            <>
              <div className="cdx-side-hd">
                <div className="cdx-side-title">项目与后台任务</div>
                <button type="button" className="cdx-btn cdx-btn-sm" onClick={onOpenNewWorkspaceModal}>
                  + 新建
                </button>
              </div>
              <div
                className="cdx-tree-scroll"
                style={{ padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: '4px' }}
              >
                {activeJobCount > 0 && <div className="cdx-cat-group-label">后台任务 ({activeJobCount})</div>}
                {activeJobs.map((job) => (
                  <button
                    key={job.job_id}
                    type="button"
                    className="cdx-ws-item"
                    onClick={() => openJob(job)}
                    title={job.user_message}
                  >
                    <div className="cdx-tree-name">
                      {job.project_title} · {job.status === 'running' ? '运行中' : '等待确认'}
                    </div>
                    <div className="cdx-ws-sub">{job.user_message}</div>
                  </button>
                ))}
                <div className="cdx-cat-group-label" style={{ padding: '4px 4px 2px' }}>
                  项目 ({projects.length})
                </div>
                {projects.map((p) => {
                  const job = jobByProject.get(p.project_id);
                  const isRunning =
                    job &&
                    (job.status === 'running' || job.status === 'waiting_approval' || job.status === 'waiting_user');
                  const isCurrent = p.project_id === projectId;
                  return (
                    <button
                      key={p.project_id}
                      type="button"
                      className={`cdx-ws-item ${isCurrent ? 'active' : ''}`}
                      onClick={() => onSwitchProject(p.project_id)}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                        {isRunning ? (
                          <span
                            className={`cdx-pulse-dot ${job.status === 'running' ? 'green' : 'amber'}`}
                            title={job.status === 'running' ? '后台任务运行中' : '等待用户确认'}
                          />
                        ) : (
                          <span className="cdx-idle-dot" />
                        )}
                        <span className="cdx-tree-name" style={{ fontWeight: isCurrent ? 600 : 500 }}>
                          {p.title || p.project_id}
                        </span>
                      </div>
                      <div className="cdx-ws-sub">
                        {isRunning
                          ? job.status === 'running'
                            ? `后台运行中 · 第 ${job.step_index || 1} 步`
                            : job.status === 'waiting_approval'
                              ? '待审批工具操作'
                              : '待回复交互卡片'
                          : `视图 ${p.view_count} · 板块 ${p.widget_count}`}
                      </div>
                    </button>
                  );
                })}

                {recentWorkspaces.filter((r) => r.exists !== false).length > 0 && (
                  <>
                    <div className="cdx-cat-group-label" style={{ padding: '10px 4px 2px' }}>
                      本地目录项目 ({recentWorkspaces.filter((r) => r.exists !== false).length})
                    </div>
                    {recentWorkspaces
                      .filter((r) => r.exists !== false)
                      .slice(0, 10)
                      .map((r) => {
                        const job = jobByProject.get(r.folder_id);
                        const isRunning =
                          job &&
                          (job.status === 'running' ||
                            job.status === 'waiting_approval' ||
                            job.status === 'waiting_user');
                        const isCurrent = r.folder_id === projectId || r.path === folderPath;
                        return (
                          <button
                            key={r.path}
                            type="button"
                            className={`cdx-ws-item ${isCurrent ? 'active' : ''}`}
                            onClick={() => onOpenFolderPath(r.path)}
                            title={r.path}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                              {isRunning ? (
                                <span className={`cdx-pulse-dot ${job.status === 'running' ? 'green' : 'amber'}`} />
                              ) : (
                                <IconFolder size={13} />
                              )}
                              <span className="cdx-tree-name">{r.name}</span>
                            </div>
                            <div className="cdx-ws-sub" style={{ fontFamily: 'var(--bih-font-mono)' }}>
                              {isRunning ? `后台运行中 · 第 ${job.step_index || 1} 步` : r.path}
                            </div>
                          </button>
                        );
                      })}
                  </>
                )}
              </div>
            </>
          )}

          {activePanel === 'skills' && (
            <>
              <div className="cdx-side-hd">
                <div className="cdx-side-title">记忆与领域 Skills</div>
                <button
                  type="button"
                  className="cdx-btn cdx-btn-sm"
                  onClick={() => onOpenUnifiedSettings('skills_mcp')}
                >
                  管理
                </button>
              </div>
              <div
                className="cdx-tree-scroll"
                style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '10px' }}
              >
                <label
                  style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '12px', cursor: 'pointer' }}
                >
                  <input
                    type="checkbox"
                    checked={inheritGlobalCalibers}
                    onChange={(e) => onToggleInheritGlobal(e.target.checked)}
                  />
                  <span>
                    <strong>继承全局业务口径</strong>
                    <div style={{ color: '#6b7280', fontSize: '11px', marginTop: '2px' }}>
                      自动读取 <code>~/.bi-harness/shared/INDEX.md</code>
                    </div>
                  </span>
                </label>

                <button type="button" className="cdx-btn" style={{ width: '100%' }} onClick={onOpenMemoryTab}>
                  打开项目口径与 MEMORY.md →
                </button>

                <div className="cdx-cat-group-label" style={{ marginTop: '4px' }}>
                  已发现 Skills ({skills.length})
                </div>
                {skills.map((s) => (
                  <div key={`${s.scope}_${s.name}`} className="cdx-cat-card" style={{ padding: '8px 10px' }}>
                    <div style={{ fontWeight: 600, fontSize: '12px' }}>{s.title || s.name}</div>
                    <div style={{ fontSize: '11px', color: '#6b7280', marginTop: '2px' }}>
                      来源：{s.scope || 'builtin'} {s.has_macros ? '· 含 SQL 宏' : ''}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
