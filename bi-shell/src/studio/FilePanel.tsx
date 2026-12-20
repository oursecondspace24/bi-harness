import { useRef, useState } from 'react';
import { Dropdown } from '../components/ui';
import { apiFetch, openFolderDialogNative, openPreviewInNewTab } from '../platform/bridge';

import {
  IconCode,
  IconDatabase,
  IconFile,
  IconFilePlus,
  IconFolder,
  IconFolderPlus,
  IconGlobe,
  IconImage,
  IconLayoutGrid,
  IconRefresh,
  IconMore,
  IconTable,
} from '../components/Icons';

export interface FileTreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'bihx' | 'data' | 'sql' | 'python' | 'markdown' | 'json' | 'image' | 'db' | 'html' | 'other';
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

interface FilePanelProps {
  projectId: string;
  folderPath?: string;
  extraDirs?: string[];
  layout?: string;
  initialized?: boolean;
  fileRoots: FileRootTree[];
  fileTree: FileTreeNode[];
  dataDocs?: DataDocSummary[];
  activeFilePath: string | null;
  onError: (error: string) => void;
  onRefreshTree: () => void;
  onOpenFile: (node: FileTreeNode) => void;
  onCreateNewFile: (relPath: string) => Promise<void> | void;
  onCreateNewFolder: (relPath: string) => Promise<void> | void;
  onAddExtraDir: (dirPath: string) => Promise<void> | void;
  onNewBoard?: () => void;
  onOpenBoard?: () => void;
  onReferenceFile?: (path: string) => void;
}

function renderFileIcon(kind: string, name?: string) {
  if (kind === 'bihx' || name?.toLowerCase().endsWith('.bihx')) {
    return <IconLayoutGrid size={14} />;
  }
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

export function FilePanel({
  projectId,
  folderPath,
  extraDirs = [],
  layout,
  initialized,
  fileRoots,
  fileTree,
  dataDocs = [],
  activeFilePath,
  onRefreshTree,
  onOpenFile,
  onCreateNewFile,
  onCreateNewFolder,
  onAddExtraDir,
  onNewBoard,
  onOpenBoard,
  onReferenceFile,
  onError,
}: FilePanelProps) {
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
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
        const fileRes = await apiFetch(
          `/api/projects/${encodeURIComponent(projectId)}/exports/${encodeURIComponent(`${docId}.html`)}`,
        );
        if (!fileRes.ok) {
          throw new Error(`下载导出文件失败 (${fileRes.status})`);
        }
        const blobUrl = URL.createObjectURL(await fileRes.blob());
        const dl = document.createElement('a');
        dl.href = blobUrl;
        dl.download = `${docId}.html`;
        dl.click();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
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
    if (uploading || !files?.length) return;
    setUploading(true);
    try {
      for (const f of Array.from(files)) {
        const fd = new FormData();
        fd.append('file', f);
        const r = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files/upload`, {
          method: 'POST',
          body: fd,
        });
        if (!r.ok) throw Error((await r.json()).message || `无法上传 ${f.name}`);
      }
    } catch (e) {
      onError(String(e));
    } finally {
      setUploading(false);
      onRefreshTree();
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
    const isBihx = node.kind === 'bihx' || node.name.toLowerCase().endsWith('.bihx');
    return (
      <div key={node.path} className={`cdx-tree-item ${isActive ? 'active' : ''}`}>
        <button
          type="button"
          className={`cdx-tree-row ${isActive ? 'active' : ''} ${isBihx ? 'is-bihx' : ''}`}
          style={{ paddingLeft: `${20 + depth * 14}px` }}
          title={node.path}
          onClick={() => onOpenFile(node)}
        >
          <span className="cdx-tree-icon">{renderFileIcon(node.kind, node.name)}</span>
          <span className="cdx-tree-name">{node.name}</span>
          <span className="cdx-tree-size tabular">{formatBytes(node.size)}</span>
        </button>
        {onReferenceFile && (
          <button
            type="button"
            className="cdx-tree-ref-btn"
            title={`在对话中引用 @${node.path}`}
            aria-label={`引用 ${node.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onReferenceFile(node.path);
            }}
          >
            @
          </button>
        )}
      </div>
    );
  };

  const effectiveRoots: FileRootTree[] =
    fileRoots.length > 0
      ? fileRoots
      : [
          {
            alias: 'primary',
            name: folderPath ? folderPath.split(/[/\\]/).pop() || projectId : projectId,
            path: folderPath || '',
            is_primary: true,
            nodes: fileTree,
          },
        ];

  return (
    <div className="cdx-side-body hs-files">
      <div className="cdx-side-hd">
        <div style={{ minWidth: 0 }}>
          <div className="cdx-side-title" title={folderPath}>
            {folderPath ? folderPath.split(/[/\\]/).pop() : projectId}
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
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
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
            <button type="button" className="cdx-btn cdx-btn-dark cdx-btn-sm" onClick={() => void handleSubmitCreate()}>
              确定
            </button>
          </div>
        </div>
      )}
      <div className="cdx-side-actions">
        {onNewBoard && (
          <button type="button" className="cdx-mini-btn" onClick={onNewBoard} title="新建 .bihx 看板文件">
            新建看板
          </button>
        )}
        {onOpenBoard && (
          <button type="button" className="cdx-mini-btn" onClick={onOpenBoard} title="打开已有 .bihx 看板">
            打开看板
          </button>
        )}
        <button type="button" className="cdx-mini-btn" disabled={uploading} onClick={() => fileInput.current?.click()}>
          {uploading ? '上传中…' : '上传文件'}
        </button>
        <input
          type="file"
          ref={fileInput}
          multiple
          hidden
          onChange={(e) => {
            const input = e.currentTarget;
            void handleUploadFiles(input.files).finally(() => { input.value = ''; });
          }}
        />
        <Dropdown title="目录操作" label={<IconMore />} className="hs-icon">
          <button type="button" onClick={() => void handlePickExtraDir()}>
            <IconFolderPlus /> 挂载目录
          </button>
          <button type="button" onClick={() => void handleReveal('', 'finder')}>
            <IconFolder /> 打开目录
          </button>
        </Dropdown>
      </div>
      <div
        className="cdx-tree-scroll"
        data-dragging={dragging}
        aria-busy={uploading}
        onDragOver={(e) => {
          e.preventDefault();
          if (!uploading && e.dataTransfer.types.includes('Files')) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void handleUploadFiles(e.dataTransfer.files);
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
            {!rt.nodes.length && !rt.is_primary ? (
              <div className="cdx-empty-note">目录为空</div>
            ) : !rt.nodes.length ? (
              <button
                className="hs-file-drop"
                type="button"
                disabled={uploading}
                onClick={() => fileInput.current?.click()}
              >
                <IconFolder size={26} />
                <strong>{uploading ? '正在上传…' : dragging ? '松开以上传文件' : '拖放文件到这里'}</strong>
                <span>或点击选择 CSV、Excel 等文件</span>
              </button>
            ) : (
              rt.nodes.map((n) => renderNode(n, 0))
            )}
          </div>
        ))}
      </div>
      {dataDocs.length > 0 && (
        <details className="hs-file-docs">
          <summary>项目数据文档 ({dataDocs.length})</summary>
          <div className="cdx-tree-scroll">
            {' '}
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
                  <button
                    type="button"
                    className="cdx-icon-ghost"
                    style={{ fontSize: '11px', padding: '2px 4px' }}
                    title="在新标签页预览渲染后的 HTML 数据文档"
                    onClick={() =>
                      void openPreviewInNewTab({ project_id: projectId, kind: 'doc', doc_id: doc.doc_id }).catch((e) =>
                        onError(String(e)),
                      )
                    }
                  >
                    预览
                  </button>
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
        </details>
      )}{' '}
    </div>
  );
}
