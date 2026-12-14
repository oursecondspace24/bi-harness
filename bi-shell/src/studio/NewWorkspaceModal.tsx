import { useEffect, useState } from 'react';
import { apiFetch, openMultiFoldersDialogNative } from '../platform/bridge';
import { IconFolder, IconFolderPlus, IconClose } from '../components/Icons';
import { NativeDialog } from './NativeDialog';

interface DirEntry {
  name: string;
  path: string;
  is_bih?: boolean;
}

interface NewWorkspaceModalProps {
  open: boolean;
  onClose: () => void;
  beforeCreate: () => Promise<boolean>;
  onCreated: (res: { project_id: string; path: string; extra_dirs: string[] }) => Promise<void> | void;
}

export function NewWorkspaceModal({ open, onClose, beforeCreate, onCreated }: NewWorkspaceModalProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dirs, setDirs] = useState<string[]>([]);
  const [manualPath, setManualPath] = useState('');
  const [webBrowserOpen, setWebBrowserOpen] = useState(false);
  const [browseCurrent, setBrowseCurrent] = useState('');
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseDirs, setBrowseDirs] = useState<DirEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTitle('');
      setDescription('');
      setDirs([]);
      setManualPath('');
      setWebBrowserOpen(false);
      setErrMsg(null);
    }
  }, [open]);

  const addUniqueDirs = (incoming: string[]) => {
    setDirs((prev) => {
      const next = [...prev];
      for (const raw of incoming) {
        const clean = raw.trim();
        if (clean && !next.includes(clean)) {
          next.push(clean);
        }
      }
      return next;
    });
    if (!title.trim() && incoming[0]) {
      const base = incoming[0].replace(/\/+$/, '').split('/').pop() || '';
      if (base) setTitle(base);
    }
  };

  const loadBrowse = async (targetPath: string) => {
    try {
      const r = await apiFetch('/api/workspaces/browse-dirs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
      if (!r.ok) return;
      const d = await r.json();
      setBrowseCurrent(d.current || '');
      setBrowseParent(d.parent || null);
      setBrowseDirs(d.dirs || []);
    } catch {
      // ignore
    }
  };

  const handleAddLocalDirectories = async () => {
    setErrMsg(null);
    const res = await openMultiFoldersDialogNative();
    if (res === '__WEB_PICKER__') {
      setWebBrowserOpen(true);
      await loadBrowse(browseCurrent || '');
    } else if (Array.isArray(res) && res.length > 0) {
      addUniqueDirs(res);
    }
  };

  const handleCreate = async () => {
    if (dirs.length === 0) {
      setErrMsg('请至少选择 1 个本地分析目录。');
      return;
    }
    if (!(await beforeCreate())) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const effectiveTitle = title.trim() || dirs[0].replace(/\/+$/, '').split('/').pop() || '新建分析工作台';
      const r = await apiFetch('/api/workspaces/create-multi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: effectiveTitle,
          dirs,
          description: description.trim(),
        }),
      });
      if (!r.ok) {
        const txt = await r.text();
        throw new Error(txt || `HTTP ${r.status}`);
      }
      const d = await r.json();
      await onCreated({
        project_id: d.project_id,
        path: d.path,
        extra_dirs: d.extra_dirs || [],
      });
      onClose();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const promotePrimary = (idx: number) => {
    setDirs((prev) => {
      if (idx <= 0 || idx >= prev.length) return prev;
      const item = prev[idx];
      return [item, ...prev.filter((_, i) => i !== idx)];
    });
  };

  return (
    <NativeDialog
      open={open}
      title="新建分析工作台（支持挂载多个本地目录）"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="cdx-btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="cdx-btn cdx-btn-dark"
            disabled={busy || dirs.length === 0}
            onClick={() => void handleCreate()}
          >
            {busy ? '初始化工作台...' : '创建并进入工作台'}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div className="cdx-muted-box" style={{ fontSize: '12px', color: '#4b5563' }}>
          项目 ID 将由系统自动生成，无需手动填写。第一个目录作为主目录（存放 <code>.bih/</code>
          、视图、脚本与口径记忆），其余目录将作为多根数据/代码目录协同挂载。
        </div>

        <label className="cdx-field">
          <span>工作台名称</span>
          <input
            type="text"
            className="cdx-input"
            placeholder="如：Q4 经营复盘（选目录后也可自动填入）"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />
        </label>

        <label className="cdx-field">
          <span>分析目标 / 背景说明（可选，自动写入 MEMORY.md）</span>
          <input
            type="text"
            className="cdx-input"
            placeholder="例如：结合销售明细目录与财务结算目录核对口径并构建经营看板"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '12.5px', fontWeight: 600 }}>已挂载目录 ({dirs.length})</span>
            <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => void handleAddLocalDirectories()}>
              <IconFolderPlus size={14} /> 添加本地目录
            </button>
          </div>

          {dirs.length === 0 ? (
            <div className="cdx-drop-hint">
              尚未添加目录。点击上方「添加本地目录」选择 1 个或多个本地文件夹（或在下方直接粘贴路径）。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {dirs.map((d, idx) => (
                <div key={d} className="cdx-dir-chip">
                  <IconFolder size={14} />
                  <span className="cdx-dir-path" title={d}>
                    {d}
                  </span>
                  {idx === 0 ? (
                    <span className="cdx-tag-primary">主目录</span>
                  ) : (
                    <button type="button" className="cdx-link-btn" onClick={() => promotePrimary(idx)}>
                      设为主目录
                    </button>
                  )}
                  <button
                    type="button"
                    className="cdx-icon-ghost"
                    aria-label="移除目录"
                    onClick={() => setDirs((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <IconClose size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Direct path input for fast keyboard / browser entry */}
          <div style={{ display: 'flex', gap: '6px' }}>
            <input
              type="text"
              className="cdx-input"
              style={{ flex: 1, fontFamily: 'var(--bih-font-mono)', fontSize: '12px' }}
              placeholder="也可直接输入或粘贴目录路径（如 /Users/.../sales_data）按回车添加"
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && manualPath.trim()) {
                  e.preventDefault();
                  addUniqueDirs([manualPath]);
                  setManualPath('');
                }
              }}
            />
            <button
              type="button"
              className="cdx-btn cdx-btn-sm"
              disabled={!manualPath.trim()}
              onClick={() => {
                addUniqueDirs([manualPath]);
                setManualPath('');
              }}
            >
              添加路径
            </button>
          </div>

          {webBrowserOpen && (
            <div className="cdx-web-dir-browser">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '6px',
                  marginBottom: '6px',
                }}
              >
                <code
                  style={{ fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {browseCurrent}
                </code>
                <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                  {browseParent && (
                    <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => void loadBrowse(browseParent)}>
                      上级
                    </button>
                  )}
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-dark cdx-btn-sm"
                    onClick={() => {
                      if (browseCurrent) addUniqueDirs([browseCurrent]);
                    }}
                  >
                    挂载当前目录
                  </button>
                </div>
              </div>
              <div
                style={{ maxHeight: '160px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}
              >
                {browseDirs.map((de) => (
                  <div key={de.path} className="cdx-web-dir-row">
                    <button type="button" className="cdx-web-dir-nav" onClick={() => void loadBrowse(de.path)}>
                      <IconFolder size={13} />
                      <span>{de.name}</span>
                    </button>
                    <button type="button" className="cdx-link-btn" onClick={() => addUniqueDirs([de.path])}>
                      + 挂载
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {errMsg && <div style={{ fontSize: '12px', color: '#dc2626' }}>{errMsg}</div>}
      </div>
    </NativeDialog>
  );
}
