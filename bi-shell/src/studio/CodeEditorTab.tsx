import { lazy, Suspense, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EditorView, basicSetup } from 'codemirror';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { sql as sqlLang } from '@codemirror/lang-sql';
import { python as pythonLang } from '@codemirror/lang-python';
import { CodeEditor, type CodeLanguage } from '@crackrammer/prism-design-code-editor';
import '@crackrammer/prism-design-code-editor/styles.css';
import { PreviewBoundary } from './LocalPreview';
import { SampleGrid } from './SampleGrid';
import { oneDark } from '@codemirror/theme-one-dark';
import { apiFetch, apiUrl, openExternalUrl } from '../platform/bridge';
import { path, request } from './canvasStore';

const Markdown = lazy(async () => {
  const [md] = await Promise.all([
    import('@crackrammer/prism-design-markdown'),
    import('@crackrammer/prism-design-markdown/styles.css'),
  ]);
  // Use one accessible toolbar for the CodeEditor and the read-only Markdown pane.
  return {
    default: ({ value }: { value: string }) => (
      <div
        ref={(node) => {
          const tools = node?.querySelector<HTMLElement>('[data-tools]');
          if (tools) tools.hidden = true;
        }}
      >
        <md.Markdown
          className="ide-md-preview"
          value={value}
          height="auto"
          readOnly
          onLink={(href) => void openExternalUrl(href)}
        />
      </div>
    ),
  };
});
const languages: Record<string, CodeLanguage> = {
  md: 'markdown',
  markdown: 'markdown',
  json: 'json',
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  go: 'go',
};

interface RunResult {
  kind: 'sql' | 'python';
  status: 'ok' | 'error';
  elapsed_ms?: number;
  error?: string;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  row_count?: number;
  truncated?: boolean;
  stdout?: string;
  stderr?: string;
  tables?: Array<{
    title: string;
    columns: string[];
    rows: Array<Record<string, unknown>>;
    row_count: number;
  }>;
  images?: Array<{ asset_id: string; filename: string; url: string }>;
}

interface CodeEditorTabProps {
  projectId: string;
  documentId?: string;
  filePreview?: boolean;
  filePath: string;
  initialDraftContent?: string;
  isNewUnsaved?: boolean;
  darkTheme?: boolean;
  onDirtyChange?: (path: string, isDirty: boolean) => void;
  onSaving?: (path: string, task: Promise<unknown>) => void;
  onSaved: (path: string) => void;
  onPinnedExploreCard: () => void;
  onRelationsMutated: () => void;
  onReferenceFile?: (filePath: string) => void;
}

export function CodeEditorTab({
  projectId,
  documentId = '',
  filePreview = false,
  filePath,
  initialDraftContent,
  isNewUnsaved = false,
  darkTheme,
  onDirtyChange,
  onSaving,
  onSaved,
  onPinnedExploreCard,
  onRelationsMutated,
  onReferenceFile,
}: CodeEditorTabProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [content, setContent] = useState(initialDraftContent || '');
  const [dirty, setDirty] = useState(isNewUnsaved);
  const [loading, setLoading] = useState(!isNewUnsaved);
  const [readOnly, setReadOnly] = useState(!isNewUnsaved);
  const saveBusy = useRef(false);
  const revision = useRef<string | null>(null);
  const runBusy = useRef(false);
  const runEpoch = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [pinning, setPinning] = useState(false);

  // A project file can remain open while the active dashboard changes. Invalidate
  // its output, not the editor, undo stack, dirty flag or project file revision.
  useLayoutEffect(() => {
    runEpoch.current++;
    runBusy.current = false;
    setResult(null);
    setRunning(false);
  }, [projectId, documentId, filePath]);

  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const isSql = ext === 'sql';
  const isPy = ext === 'py';
  // Saved quick queries retain the file sandbox when reopened from the tree.
  const queryFile = isSql && (filePreview || /^-- 零拷贝直查/.test(content));
  const isMarkdown = ext === 'md' || ext === 'markdown';
  const [mdView, setMdView] = useState<'preview' | 'source' | 'split'>(() =>
    isMarkdown && !isNewUnsaved ? 'preview' : 'source',
  );
  useEffect(() => {
    setMdView(isMarkdown && !isNewUnsaved ? 'preview' : 'source');
  }, [filePath, isMarkdown]);
  const [wrap, setWrap] = useState(isMarkdown);
  const previewText = useDeferredValue(content);
  const previewOnly = isMarkdown && mdView === 'preview';
  const runnable = isSql || isPy;
  const changed = (text: string) => {
    latestContentRef.current = text;
    setContent(text);
    setStatusMsg(null);
    setDirty(true);
  };
  const latestContentRef = useRef(content);
  latestContentRef.current = content;

  useEffect(() => {
    onDirtyChange?.(filePath, dirty);
  }, [filePath, dirty, onDirtyChange]);

  useEffect(() => {
    revision.current = null;
    setReadOnly(!isNewUnsaved);
    setDirty(isNewUnsaved);
    if (isNewUnsaved) {
      setContent(initialDraftContent || '');
      setLoading(false);
      return;
    }
    let cancelled = false;
    setContent('');
    setLoading(true);
    setStatusMsg(null);
    void (async () => {
      try {
        const r = await apiFetch(
          `/api/projects/${encodeURIComponent(projectId)}/files/read?path=${encodeURIComponent(filePath)}`,
        );
        if (!r.ok) throw new Error(await r.text());
        const d = await r.json();
        if (!cancelled) {
          revision.current = d.revision;
          setReadOnly(Boolean(d.truncated || d.editable === false || !d.revision));
          if (d.truncated || d.editable === false)
            setStatusMsg(d.truncated ? '只读预览 · 文件过大，未完整加载' : '只读预览 · 非 UTF-8 文本或二进制文件');
          setContent(d.content || '');
          setDirty(false);
        }
      } catch (e) {
        if (!cancelled) setStatusMsg(`读取失败：${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, filePath]);

  const handleSave = async () => {
    if (loading || readOnly || saveBusy.current) return;
    saveBusy.current = true;
    const submitted = latestContentRef.current;
    setSaving(true);
    setStatusMsg(null);
    try {
      const saving = request<{ revision: string }>(`${path(projectId)}/files/write`, 'POST', {
        path: filePath,
        content: submitted,
        revision: revision.current,
        create: revision.current === null,
      });
      onSaving?.(filePath, saving);
      revision.current = (await saving).revision;
      if (!alive.current) return;
      const changed = submitted !== latestContentRef.current;
      onDirtyChange?.(filePath, changed);
      setDirty(changed);
      setStatusMsg(changed ? '已保存上一版本，仍有更改' : '已保存');
      onSaved(filePath);
    } catch (e) {
      setStatusMsg(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      saveBusy.current = false;
      setSaving(false);
    }
  };

  const handleRun = async () => {
    if ((!isSql && !isPy) || readOnly || loading || runBusy.current) return;
    runBusy.current = true;
    setRunning(true);
    setStatusMsg(null);
    const token = runEpoch.current;
    try {
      const kind = isSql ? 'sql' : 'python';
      const text = latestContentRef.current;
      const r = await apiFetch(`${path(projectId, documentId)}/files/run-${kind}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isSql
            ? {
                sql: text,
                limit: 500,
                ...(queryFile ? { file_preview: true } : {}),
              }
            : { code: text, path: filePath },
        ),
      });
      const d = await r.json();
      if (token !== runEpoch.current || !alive.current) return;
      if (!r.ok) throw Error(d.message || d.detail || `HTTP ${r.status}`);
      setResult({ kind, ...d });
      if (d.mutated) onRelationsMutated();
    } catch (e) {
      if (token !== runEpoch.current || !alive.current) return;
      setResult({
        kind: isSql ? 'sql' : 'python',
        status: 'error',
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      if (token === runEpoch.current) {
        runBusy.current = false;
        setRunning(false);
      }
    }
  };

  // Key bindings are mounted once. Read the latest handlers on each keypress.
  const actions = useRef({ handleRun, handleSave });
  useLayoutEffect(() => {
    actions.current = { handleRun, handleSave };
  });
  const theme = useRef(new Compartment());
  useEffect(() => {
    if (loading || !runnable || !hostRef.current) return;
    const langExt = isSql ? sqlLang() : pythonLang();
    const extensions = [
      basicSetup,
      ...(latestContentRef.current.includes('\r\n') ? [EditorState.lineSeparator.of('\r\n')] : []),
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
      langExt,
      Prec.high(
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              void actions.current.handleSave();
              return true;
            },
          },
          {
            key: 'Mod-Enter',
            run: () => {
              void actions.current.handleRun();
              return true;
            },
          },
        ]),
      ),
      EditorView.updateListener.of((vu) => {
        if (vu.docChanged) {
          changed(vu.state.sliceDoc());
        }
      }),
      EditorView.theme({
        '&': {
          height: '100%',
          fontSize: 'var(--ui-code-size,13px)',
          fontFamily: 'var(--bih-font-mono)',
        },
        '.cm-scroller': { overflow: 'auto' },
      }),
    ];
    extensions.push(theme.current.of([]));

    const view = new EditorView({
      state: EditorState.create({ doc: latestContentRef.current, extensions }),
      parent: hostRef.current,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [loading, filePath, readOnly, runnable]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || loading || !runnable) return;
    const root = document.documentElement;
    const sync = () => {
      const dark = root.dataset.uiTheme ? root.dataset.uiTheme === 'dark' : darkTheme;
      view.dispatch({
        effects: theme.current.reconfigure(dark ? oneDark : []),
      });
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-ui-theme'],
    });
    return () => observer.disconnect();
  }, [loading, filePath, readOnly, darkTheme, runnable]);

  const handlePinToExplore = async () => {
    if (!result || result.status !== 'ok') return;
    setPinning(true);
    try {
      const tbl =
        result.kind === 'sql'
          ? {
              columns: result.columns || [],
              rows: (result.rows || []).slice(0, 60),
            }
          : result.tables?.[0]
            ? {
                columns: result.tables[0].columns,
                rows: result.tables[0].rows.slice(0, 60),
              }
            : null;
      const payload = tbl
        ? { columns: tbl.columns, rows: tbl.rows }
        : {
            markdown: `\`\`\`\n${(result.stdout || '').slice(0, 3000)}\n\`\`\``,
          };
      const r = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/explore/cards`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: tbl ? 'table' : 'markdown',
          title: `${filePath} 运行结果`,
          subtitle: `耗时 ${result.elapsed_ms ?? 0}ms`,
          source_ref: filePath,
          payload,
        }),
      });
      if (!r.ok) {
        setStatusMsg('固定失败，请重试');
        return;
      }
      setStatusMsg('已固定到「探查画布」');
      onPinnedExploreCard();
    } finally {
      setPinning(false);
    }
  };

  return (
    <div className="ide-code-shell">
      <div className="ide-code-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <code style={{ fontWeight: 700 }}>{filePath}</code>
          {isSql && (queryFile || documentId) && <small>{queryFile ? '文件直查' : '当前看板 · 只读'}</small>}
          {dirty && (
            <span className="bih-pill bih-pill-phase1" style={{ fontSize: '10.5px' }}>
              未保存
            </span>
          )}
          {statusMsg && <span style={{ fontSize: '12px', color: 'var(--bih-accent)' }}>{statusMsg}</span>}
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          {isMarkdown && (
            <div className="ide-view-toggle" role="group" aria-label="Markdown 视图模式">
              <button
                type="button"
                className="bih-btn"
                aria-pressed={mdView === 'preview'}
                onClick={() => setMdView('preview')}
              >
                预览
              </button>
              <button
                type="button"
                className="bih-btn"
                aria-pressed={mdView === 'split'}
                onClick={() => setMdView('split')}
              >
                分栏
              </button>
              <button
                type="button"
                className="bih-btn"
                aria-pressed={mdView === 'source'}
                onClick={() => setMdView('source')}
              >
                源码
              </button>
            </div>
          )}
          {onReferenceFile && (
            <button
              type="button"
              className="bih-btn"
              title="将此文件引用插入到对话输入框"
              onClick={() => onReferenceFile(filePath)}
            >
              @ 引用到对话
            </button>
          )}
          {!runnable && !previewOnly && (
            <button type="button" className="bih-btn" aria-pressed={wrap} onClick={() => setWrap((w) => !w)}>
              自动换行
            </button>
          )}
          {(!previewOnly || dirty) && (
            <button
              type="button"
              className="bih-btn"
              disabled={saving || loading || readOnly}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中...' : '保存 (Ctrl/⌘S)'}
            </button>
          )}
          {(isSql || isPy) && (
            <button
              type="button"
              className="bih-btn bih-btn-primary"
              disabled={running || loading || readOnly}
              onClick={() => void handleRun()}
            >
              {running ? '执行中...' : isSql ? '运行 SQL (Ctrl/⌘↵)' : '运行 Python (Ctrl/⌘↵)'}
            </button>
          )}
        </div>
      </div>

      <div className="editor-panes" data-split={isMarkdown && mdView === 'split'}>
        {loading ? (
          <div className="st-empty">正在读取文档…</div>
        ) : runnable ? (
          <div className="ide-cm-host" ref={hostRef} />
        ) : (
          <div className="ide-cm-host" hidden={previewOnly}>
            <CodeEditor
              documentId={filePath}
              language={languages[ext] || 'text'}
              value={content}
              readOnly={readOnly}
              wrap={wrap}
              onChange={changed}
              onSave={() => void handleSave()}
              onError={() => setStatusMsg('语法高亮加载失败，仍可查看源码')}
            />
          </div>
        )}
        {!loading && isMarkdown && mdView !== 'source' && (
          <div className="ide-md-preview-wrap">
            <PreviewBoundary>
              <Suspense fallback={<div role="status">正在排版…</div>}>
                <Markdown value={previewText} />
              </Suspense>
            </PreviewBoundary>
          </div>
        )}
      </div>

      {result && (
        <div className="ide-output-drawer" style={{ height: expanded ? '68%' : 'clamp(250px, 47%, 460px)' }}>
          <div className="ide-output-hd">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className={`bih-pill ${result.status === 'ok' ? 'bih-pill-phase2' : 'bih-pill-phase1'}`}>
                {result.status === 'ok' ? '执行成功' : '执行报错'}
              </span>
              <span className="tabular" style={{ fontSize: '12px', color: 'var(--bih-text-muted)' }}>
                {result.elapsed_ms != null && result.elapsed_ms + ' ms'}
                {result.kind === 'sql' && result.row_count !== undefined
                  ? `${result.elapsed_ms != null ? ' · ' : ''}${result.truncated ? '前 ' : ''}${result.row_count} 行`
                  : ''}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              {result.status === 'ok' && (
                <button
                  type="button"
                  className="bih-btn"
                  style={{ fontSize: '11.5px', padding: '3px 9px' }}
                  disabled={pinning}
                  onClick={() => void handlePinToExplore()}
                >
                  {pinning ? '固定中...' : '固定为探查卡'}
                </button>
              )}
              <button
                type="button"
                className="bih-btn"
                style={{ fontSize: '11.5px', padding: '3px 8px' }}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? '还原高度' : '放大抽屉'}
              </button>
              <button
                type="button"
                className="bih-btn"
                style={{ fontSize: '11.5px', padding: '3px 8px' }}
                aria-label="关闭运行结果"
                onClick={() => setResult(null)}
              >
                ×
              </button>
            </div>
          </div>

          <div className="ide-output-body">
            {result.error && <pre className="ide-err-pre">{result.error}</pre>}
            {result.stderr && <pre className="ide-err-pre">{result.stderr}</pre>}
            {result.stdout && <pre className="ide-out-pre">{result.stdout}</pre>}

            {result.images && result.images.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  gap: '12px',
                  flexWrap: 'wrap',
                  marginBottom: '10px',
                }}
              >
                {result.images.map((img) => (
                  <img
                    key={img.asset_id}
                    src={apiUrl(img.url)}
                    alt={img.filename}
                    style={{
                      maxHeight: '220px',
                      borderRadius: '8px',
                      border: '1px solid var(--bih-border)',
                    }}
                  />
                ))}
              </div>
            )}

            {result.kind === 'sql' && result.columns && result.columns.length > 0 && (
              <SampleGrid
                title="SQL 查询结果"
                columns={result.columns}
                rows={result.rows || []}
                filename={filePath.split('/').pop() + '.csv'}
              />
            )}

            {result.tables &&
              result.tables.map((tbl, tIdx) => (
                <div key={tIdx} style={{ marginTop: '8px' }}>
                  <div
                    style={{
                      fontSize: '12px',
                      fontWeight: 700,
                      marginBottom: '4px',
                    }}
                  >
                    {tbl.title} ({tbl.row_count} 行)
                  </div>
                  <div className="ide-table-wrap">
                    <table className="bih-table">
                      <thead>
                        <tr>
                          {tbl.columns.map((c) => (
                            <th key={c}>{c}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {tbl.rows.map((row, idx) => (
                          <tr key={idx}>
                            {tbl.columns.map((c) => (
                              <td key={c} className="tabular">
                                {row[c] === null || row[c] === undefined ? '—' : String(row[c])}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
