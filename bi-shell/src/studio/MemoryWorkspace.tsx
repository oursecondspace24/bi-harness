import { Select } from '../components/ui';
import { useEffect, useState } from 'react';
import type { MemorySearchHit, ProjectMemoryData } from '../types';
import { path, request } from './canvasStore';

interface MemoryWorkspaceProps {
  projectId: string;
  memory: ProjectMemoryData;
  onRefresh: () => Promise<void>;
  onDirtyChange: (id: string, dirty: boolean) => void;
  onSaving?: (name: string, task: Promise<unknown>) => void;
}

const views = ['指标口径', '工作备忘', '跨项目检索'];
export function MemoryWorkspace({ projectId, memory, onRefresh, onDirtyChange, onSaving }: MemoryWorkspaceProps) {
  const [tab, select] = useState(views[0]);
  const [notes, edit] = useState<string | null>(null);
  const [metric, setMetric] = useState('');
  const [formula, setFormula] = useState('');
  const [diff, setDiff] = useState('');
  const [status, setStatus] = useState('confirmed');
  const [busy, setBusy] = useState(false);
  const [notice, notify] = useState('');
  const [error, fail] = useState('');
  const [search, query] = useState('');
  const [hits, show] = useState<MemorySearchHit[] | null>(null);
  const metricDirty = Boolean(metric || formula || diff);
  const notesDirty = notes !== null && notes !== memory.manual_notes;
  const dirty = metricDirty || notesDirty;
  useEffect(() => onDirtyChange('项目记忆草稿', dirty), [dirty, onDirtyChange]);
  async function run(fn: () => Promise<void>, saving = false) {
    if (busy) return;
    setBusy(true);
    notify('');
    fail('');
    try {
      const task = fn();
      if (saving) onSaving?.('项目记忆草稿', task);
      await task;
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  function save(route: string, body: unknown, done?: () => void) {
    return run(async () => {
      await request(`${path(projectId)}/memory/${route}`, 'POST', body);
      notify(route.endsWith('promote') ? '已提交至共享审批队列' : '已保存');
      await onRefresh();
      if (done) {
        done();
        // A native close may already be awaiting this write. Keep any draft in the other pane.
        onDirtyChange('项目记忆草稿', route === 'manual' ? metricDirty : notesDirty);
      }
    }, true);
  }
  return (
    <div className="st-memory">
      <div className="st-inline">
        <h2>项目记忆</h2>
        <div className="st-segment">
          {views.map((v) => (
            <button
              key={v}
              aria-pressed={tab === v}
              onClick={() => {
                select(v);
                notify('');
                fail('');
              }}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      {error && <div role="alert">{error}</div>}
      {notice && <div role="status">{notice}</div>}
      {tab === views[0] && (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (metric.trim())
                void save(
                  'calibers',
                  { metric: metric.trim(), confirmed_formula: formula.trim(), diff_summary: diff.trim(), status },
                  () => {
                    setMetric('');
                    setFormula('');
                    setDiff('');
                  },
                );
            }}
          >
            <fieldset disabled={busy}>
              <div className="st-inline">
                <input
                  aria-label="指标名称"
                  placeholder="指标名称，例如净收入"
                  value={metric}
                  onChange={(e) => setMetric(e.target.value)}
                />
                <Select aria-label="口径状态" value={status} onChange={(e) => setStatus(e.target.value)}>
                  <option value="confirmed">已确认</option>
                  <option value="draft">待确认</option>
                </Select>
              </div>
              <textarea
                aria-label="计算公式"
                rows={3}
                placeholder="定义、计算公式或 SQL"
                value={formula}
                onChange={(e) => setFormula(e.target.value)}
              />
              <div className="st-inline">
                <input
                  aria-label="差异说明"
                  placeholder="与旧口径的差异（选填）"
                  value={diff}
                  onChange={(e) => setDiff(e.target.value)}
                />
                <button className="cdx-btn cdx-btn-dark" disabled={!metric.trim()}>
                  保存口径
                </button>
              </div>
            </fieldset>
          </form>
          <h3>口径账本 · {memory.calibers.length}</h3>
          {!memory.calibers.length && <p>暂无记录。在此添加，或从探查画布固定口径对比。</p>}
          {memory.calibers.map((c) => (
            <article key={c.caliber_id}>
              <div className="st-inline">
                <strong>{c.metric}</strong>
                <small>{c.status === 'confirmed' ? '已确认' : c.status === 'deprecated' ? '已弃用' : '待确认'}</small>
              </div>
              <pre>{c.confirmed_formula}</pre>
              {c.diff_summary && <p>差异：{c.diff_summary}</p>}
              {c.status === 'draft' && (
                <button
                  className="cdx-btn"
                  disabled={busy}
                  onClick={() =>
                    void save('calibers', {
                      caliber_id: c.caliber_id,
                      metric: c.metric,
                      confirmed_formula: c.confirmed_formula,
                      diff_summary: c.diff_summary,
                      status: 'confirmed',
                    })
                  }
                >
                  确认口径
                </button>
              )}
              <button
                className="cdx-btn"
                disabled={busy}
                onClick={() => void save(`calibers/${encodeURIComponent(c.caliber_id)}/promote`, {})}
              >
                提交共享审批
              </button>
            </article>
          ))}
        </>
      )}
      {tab === views[1] && (
        <>
          <article>
            <textarea
              aria-label="工作备忘"
              rows={9}
              placeholder="记录分析思路和待确认的问题…"
              value={notes ?? memory.manual_notes ?? ''}
              disabled={busy}
              onChange={(e) => edit(e.target.value)}
            />
            <div className="st-inline">
              <small>项目记忆 · MEMORY.md</small>
              <button
                className="cdx-btn cdx-btn-dark"
                disabled={busy || notes === null || notes === memory.manual_notes}
                onClick={() => void save('manual', { manual_notes: notes }, () => edit(null))}
              >
                保存备忘
              </button>
            </div>
          </article>
          <details>
            <summary>查看完整项目记忆</summary>
            <pre>{memory.memory_md}</pre>
          </details>
          <h3>分析记录 · {memory.notes.length}</h3>
          {memory.notes.map((n) => (
            <article key={n.note_id}>
              <strong>{n.title}</strong>
              <pre>{n.content}</pre>
              <small>{n.path}</small>
            </article>
          ))}
        </>
      )}
      {tab === views[2] && (
        <>
          <form
            className="st-inline"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                show(null);
                const res = await request<{ hits: MemorySearchHit[] }>(
                  `/api/memory/search?q=${encodeURIComponent(search.trim())}`,
                );
                show(res.hits || []);
              });
            }}
          >
            <input
              type="search"
              aria-label="检索记忆"
              placeholder="搜索指标、备忘和共享知识"
              value={search}
              onChange={(e) => query(e.target.value)}
            />
            <button className="cdx-btn cdx-btn-dark" disabled={busy || !search.trim()}>
              检索
            </button>
          </form>
          {hits?.length === 0 && <p>未检索到相关记录。</p>}
          {hits?.map((h, i) => (
            <article key={i}>
              <strong>{h.title}</strong>
              <p>{h.snippet}</p>
              <small>
                {h.scope} · {h.path}
              </small>
            </article>
          ))}
        </>
      )}
    </div>
  );
}
