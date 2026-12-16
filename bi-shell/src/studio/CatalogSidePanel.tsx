import { useState } from 'react';
import { apiFetch } from '../platform/bridge';
import { THEME_PALETTES } from '../themes/tokens';
import type { CatalogData, ThemeId } from '../types';
import { IconSparkles } from '../components/Icons';
import { path } from './canvasStore';

interface CatalogSidePanelProps {
  projectId: string;
  documentId: string;
  catalog: CatalogData | null;
  activeThemeId?: string;
  hasPage: boolean;
  onApplyTheme: (themeId: ThemeId) => Promise<void> | void;
  onCatalogMutated: () => Promise<void> | void;
  onAskAgentPrompt: (prompt: string) => void;
}

export function CatalogSidePanel({
  projectId,
  documentId,
  catalog,
  activeThemeId,
  hasPage,
  onApplyTheme,
  onCatalogMutated,
  onAskAgentPrompt,
}: CatalogSidePanelProps) {
  const [tab, setTab] = useState<'themes' | 'templates' | 'modules' | 'components'>('themes');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const handleApplyTheme = async (themeId: ThemeId) => {
    setStatusMsg(null);
    try {
      await onApplyTheme(themeId);
    } catch (e) {
      setStatusMsg(`应用主题失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleInsertModule = async (moduleId: string) => {
    if (!hasPage) {
      setStatusMsg('请先初始化 BI 看板，再一键插入模块卡片。');
      return;
    }
    setBusyId(moduleId);
    setStatusMsg(null);
    try {
      const r = await apiFetch(`${path(projectId, documentId)}/catalog/apply-module`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          module_id: moduleId,
          id_prefix: `m_${Date.now().toString(36).slice(-3)}`,
        }),
      });
      const text = await r.text();
      let d: Record<string, any> = {};
      try {
        d = text ? JSON.parse(text) : {};
      } catch {
        d = { detail: text };
      }
      if (!r.ok || d.error) {
        setStatusMsg(`插入失败：${d.message || d.detail || '未知错误'}`);
      } else {
        setStatusMsg(`已插入组件：${(d.inserted_widget_ids || []).join(', ')}`);
        await onCatalogMutated();
      }
    } catch (e) {
      setStatusMsg(`插入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="cdx-sidepanel-inner">
      <div className="cdx-sidepanel-head">
        <span>BI 模板与组件库</span>
        <button
          type="button"
          className="cdx-btn cdx-btn-sm"
          onClick={() =>
            onAskAgentPrompt(
              '请使用 BI Catalog 工具为当前业务设计一套专属主题（catalog_upsert_theme）或一个声明式自定义卡片组件（catalog_upsert_component），并直接应用到当前看板预览。',
            )
          }
        >
          <IconSparkles size={13} /> AI 生成
        </button>
      </div>

      <div className="cdx-seg-tabs">
        {(
          [
            ['themes', '主题'],
            ['templates', '模板'],
            ['modules', '模块卡片'],
            ['components', '自定义组件'],
          ] as const
        ).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            className={`cdx-seg-tab ${tab === k ? 'active' : ''}`}
            onClick={() => {
              setTab(k);
              setStatusMsg(null);
            }}
          >
            {lbl}
          </button>
        ))}
      </div>

      {statusMsg && (
        <div className="cdx-notice" style={{ margin: '8px 12px 0' }}>
          {statusMsg}
        </div>
      )}

      <div className="cdx-sidepanel-scroll">
        {tab === 'themes' && (
          <div className="cdx-cat-list">
            <div className="cdx-cat-group-label">自定义主题 ({catalog?.custom_themes?.length || 0})</div>
            {(catalog?.custom_themes || []).map((t) => (
              <div key={t.id} className={`cdx-cat-card ${activeThemeId === t.id ? 'active' : ''}`}>
                <div className="cdx-cat-card-top">
                  <strong>{t.name}</strong>
                  <span className="cdx-cat-badge">{t.scope || 'custom'}</span>
                </div>
                <div className="cdx-swatch-row">
                  {(t.palette || []).slice(0, 6).map((c, i) => (
                    <span key={i} className="cdx-swatch" style={{ background: c }} title={c} />
                  ))}
                  <span
                    className="cdx-swatch"
                    style={{ background: t.tokens.bg, borderColor: t.tokens.border }}
                    title="背景色"
                  />
                </div>
                <div className="cdx-cat-actions">
                  <code style={{ fontSize: '11px', color: '#6b7280' }}>{t.id}</code>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-sm"
                    disabled={!hasPage}
                    onClick={() => void handleApplyTheme(t.id)}
                  >
                    {activeThemeId === t.id ? '当前使用中' : '应用主题'}
                  </button>
                </div>
              </div>
            ))}

            <div className="cdx-cat-group-label">内置主题 (4)</div>
            {Object.values(THEME_PALETTES).map((t) => (
              <div key={t.id} className={`cdx-cat-card ${activeThemeId === t.id ? 'active' : ''}`}>
                <div className="cdx-cat-card-top">
                  <strong>{t.name}</strong>
                  <span className="cdx-cat-badge">{t.colorScheme === 'dark' ? '深色' : '浅色'}</span>
                </div>
                <div className="cdx-swatch-row">
                  {t.palette.slice(0, 6).map((c, i) => (
                    <span key={i} className="cdx-swatch" style={{ background: c }} />
                  ))}
                </div>
                <div className="cdx-cat-actions">
                  <code style={{ fontSize: '11px', color: '#6b7280' }}>{t.id}</code>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-sm"
                    disabled={!hasPage}
                    onClick={() => void handleApplyTheme(t.id)}
                  >
                    {activeThemeId === t.id ? '当前使用中' : '应用主题'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === 'templates' && (
          <div className="cdx-cat-list">
            <div className="cdx-cat-group-label">自定义页面模板 ({catalog?.custom_templates?.length || 0})</div>
            {(catalog?.custom_templates || []).length === 0 ? (
              <div className="cdx-empty-card">
                暂无自定义模板。你可以让助手通过 <code>catalog_upsert_template</code> 将当前优秀看板沉淀为团队复用模板。
              </div>
            ) : (
              (catalog?.custom_templates || []).map((tpl) => (
                <div key={tpl.id} className="cdx-cat-card">
                  <div className="cdx-cat-card-top">
                    <strong>{tpl.name}</strong>
                    <span className="cdx-cat-badge">{tpl.default_theme}</span>
                  </div>
                  {tpl.description && <div className="cdx-cat-desc">{tpl.description}</div>}
                  <div className="cdx-cat-actions">
                    <code style={{ fontSize: '11px', color: '#6b7280' }}>{tpl.id}</code>
                    <button
                      type="button"
                      className="cdx-btn cdx-btn-sm"
                      onClick={() =>
                        onAskAgentPrompt(`请使用模板 \`${tpl.id}\` 为当前项目初始化 BI 看板，并绑定现有数据视图。`)
                      }
                    >
                      让助手应用
                    </button>
                  </div>
                </div>
              ))
            )}

            <div className="cdx-cat-group-label">内置模板 ({catalog?.builtin_templates?.length || 4})</div>
            {(catalog?.builtin_templates || []).map((tpl) => (
              <div key={tpl.id} className="cdx-cat-card">
                <div className="cdx-cat-card-top">
                  <strong>{tpl.name || tpl.id}</strong>
                  <span className="cdx-cat-badge">{tpl.phase || 'phase_2'}</span>
                </div>
                {tpl.description && <div className="cdx-cat-desc">{tpl.description}</div>}
              </div>
            ))}
          </div>
        )}

        {tab === 'modules' && (
          <div className="cdx-cat-list">
            {(catalog?.modules || []).length === 0 ? (
              <div className="cdx-empty-card">
                暂无可复用模块预设。可点击右上角「AI 生成」或在会话中输入：
                <code>创建一个高管达成率模块预设并保存到组件库</code>。
              </div>
            ) : (
              (catalog?.modules || []).map((m) => (
                <div key={m.id} className="cdx-cat-card">
                  <div className="cdx-cat-card-top">
                    <strong>{m.name}</strong>
                    <span className="cdx-cat-badge">{m.kind === 'section' ? '整节模块' : '卡片预设'}</span>
                  </div>
                  {m.description && <div className="cdx-cat-desc">{m.description}</div>}
                  <div className="cdx-cat-actions">
                    <span style={{ fontSize: '11px', color: '#6b7280' }}>{m.widgets?.length || 0} 个组件</span>
                    <button
                      type="button"
                      className="cdx-btn cdx-btn-dark cdx-btn-sm"
                      disabled={busyId === m.id}
                      onClick={() => void handleInsertModule(m.id)}
                    >
                      {busyId === m.id ? '插入中...' : '+ 插入看板'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'components' && (
          <div className="cdx-cat-list">
            {(catalog?.components || []).length === 0 ? (
              <div className="cdx-empty-card">
                暂无声明式自定义组件。支持基于{' '}
                <code>grid / stack / metric / progress / badge / text / chart / table</code> 安全 DSL 构建，零任意
                JS/HTML，100% 兼容离线 WASM 导出。
              </div>
            ) : (
              (catalog?.components || []).map((c) => (
                <div key={c.id} className="cdx-cat-card">
                  <div className="cdx-cat-card-top">
                    <strong>{c.name}</strong>
                    <span className="cdx-cat-badge">{c.scope || 'custom'}</span>
                  </div>
                  {c.description && <div className="cdx-cat-desc">{c.description}</div>}
                  <div className="cdx-cat-actions">
                    <code style={{ fontSize: '11px', color: '#6b7280' }}>{c.id}</code>
                    <button
                      type="button"
                      className="cdx-btn cdx-btn-sm"
                      onClick={() =>
                        onAskAgentPrompt(
                          `请在当前看板新增一个 type="custom_component"、component_id="${c.id}" 的卡片，并绑定合适的 DuckDB 视图字段。`,
                        )
                      }
                    >
                      用于建卡
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
