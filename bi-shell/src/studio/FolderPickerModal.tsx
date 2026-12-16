import { useEffect, useState } from 'react';
import { NativeDialog } from './NativeDialog';
import { apiFetch } from '../platform/bridge';

interface DirEntry {
  name: string;
  path: string;
  is_bih: boolean;
}

interface RecentWorkspace {
  folder_id: string;
  path: string;
  name: string;
  layout: string;
  phase?: string;
  last_opened_at?: string;
  exists?: boolean;
}

interface FolderPickerModalProps {
  open: boolean;
  recent: RecentWorkspace[];
  onClose: () => void;
  onSelectPath: (path: string, initialize: boolean) => Promise<void>;
}

export function FolderPickerModal({ open, recent, onClose, onSelectPath }: FolderPickerModalProps) {
  const [curPath, setCurPath] = useState<string>('');
  const [manualInput, setManualInput] = useState<string>('');
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [dirs, setDirs] = useState<DirEntry[]>([]);
  const [dataCount, setDataCount] = useState<number>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = async (targetPath = '') => {
    setLoading(true);
    setError(null);
    try {
      const r = await apiFetch('/api/workspaces/browse-dirs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
      if (!r.ok) throw new Error(await r.text());
      const d = await r.json();
      setCurPath(d.current || '');
      setManualInput(d.current || '');
      setParentPath(d.parent || null);
      setDirs(d.dirs || []);
      setDataCount(Number(d.data_file_count || 0));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void browse('');
  }, [open]);

  const handleConfirm = async (pathToOpen: string) => {
    if (!pathToOpen.trim()) return;
    setLoading(true);
    setError(null);
    try {
      await onSelectPath(pathToOpen.trim(), false);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <NativeDialog
      open={open}
      title="打开本地分析目录"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="bih-btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="bih-btn bih-btn-primary"
            disabled={loading || !manualInput.trim()}
            onClick={() => void handleConfirm(manualInput)}
          >
            打开此目录
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', width: 'min(520px,calc(100vw - 92px))' }}>
        <div style={{ fontSize: '12.5px', color: 'var(--bih-text-muted)' }}>
          打开任意文件夹：原有 CSV/Excel/Parquet 与 SQL/Python 代码原位保留，仅运行态收纳于 <code>.bih/</code>
          （只读浏览时不写入任何文件）。
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          <input
            type="text"
            className="bih-input"
            style={{ flex: 1, minWidth: 0, fontFamily: 'var(--bih-font-mono)', fontSize: '12.5px' }}
            value={manualInput}
            onChange={(e) => setManualInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) void browse(manualInput);
            }}
            placeholder="/Users/.../你的分析目录"
          />
          <button type="button" className="bih-btn" onClick={() => void browse(manualInput)}>
            定位
          </button>
          {parentPath && (
            <button type="button" className="bih-btn" onClick={() => void browse(parentPath)}>
              ↑ 上级
            </button>
          )}
        </div>

        {error && <div className="bih-error-box">{error}</div>}

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'var(--bih-text-muted)',
            padding: '4px 2px',
          }}
        >
          <span>当前目录：{curPath}</span>
          {dataCount > 0 && (
            <span style={{ color: 'var(--bih-accent)', fontWeight: 600 }}>含 {dataCount} 个数据文件</span>
          )}
        </div>

        <div
          style={{
            maxHeight: '240px',
            overflowY: 'auto',
            border: '1px solid var(--bih-border)',
            borderRadius: '10px',
            background: 'var(--bih-surface-muted)',
          }}
        >
          {loading ? (
            <div style={{ padding: '16px', fontSize: '12.5px', color: 'var(--bih-text-muted)' }}>读取目录中...</div>
          ) : dirs.length === 0 ? (
            <div style={{ padding: '16px', fontSize: '12.5px', color: 'var(--bih-text-muted)' }}>
              当前目录无子文件夹，可直接点击「打开此目录」。
            </div>
          ) : (
            dirs.map((d) => (
              <div
                key={d.path}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '8px 12px',
                  borderBottom: '1px solid var(--bih-border)',
                  cursor: 'pointer',
                }}
                onDoubleClick={() => void browse(d.path)}
              >
                <button
                  type="button"
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--bih-text)',
                    fontSize: '13px',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    textAlign: 'left',
                  }}
                  onClick={() => void browse(d.path)}
                >
                  <span>📁</span>
                  <span>{d.name}</span>
                  {d.is_bih && (
                    <span className="bih-pill bih-pill-phase2" style={{ fontSize: '10px', padding: '1px 6px' }}>
                      BIH
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="bih-btn"
                  style={{ fontSize: '11.5px', padding: '3px 9px' }}
                  onClick={() => void handleConfirm(d.path)}
                >
                  打开
                </button>
              </div>
            ))
          )}
        </div>

        {recent.length > 0 && (
          <div>
            <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '6px', color: 'var(--bih-text-muted)' }}>
              最近打开的分析目录
            </div>
            <div
              style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '120px', overflowY: 'auto' }}
            >
              {recent
                .filter((r) => r.exists !== false)
                .slice(0, 6)
                .map((r) => (
                  <button
                    key={r.path}
                    type="button"
                    className="bih-btn"
                    style={{ justifyContent: 'space-between', textAlign: 'left', width: '100%', fontSize: '12px' }}
                    onClick={() => void handleConfirm(r.path)}
                  >
                    <span style={{ fontWeight: 600 }}>{r.name}</span>
                    <span
                      style={{
                        color: 'var(--bih-text-muted)',
                        fontFamily: 'var(--bih-font-mono)',
                        fontSize: '11px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        maxWidth: '300px',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {r.path}
                    </span>
                  </button>
                ))}
            </div>
          </div>
        )}
      </div>
    </NativeDialog>
  );
}
