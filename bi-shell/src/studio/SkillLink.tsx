import { useEffect, useState } from 'react';
import { Select } from '../components/ui';
import { request } from './canvasStore';

type Entry = { name: string; id: string; enabled: boolean; shadowed: boolean; title: string };
type Link = { text: string; expires_in: number };
export function SkillLink({ projectId }: { projectId?: string }) {
  const [items, setItems] = useState<Entry[]>([]);
  const [id, choose] = useState('');
  const [link, setLink] = useState<Link>();
  const [message, report] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    request<{ skills: Entry[] }>(
      '/api/skills/manage' + (projectId ? '?project_id=' + encodeURIComponent(projectId) : ''),
    )
      .then(({ skills }) => {
        if (!live) return;
        const active = skills.filter((s) => s.enabled && !s.shadowed);
        setItems(active);
        choose(active[0]?.id || '');
      })
      .catch((e) => report(String(e)));
    return () => {
      live = false;
    };
  }, [projectId]);
  useEffect(() => {
    if (!link) return;
    const handle = setTimeout(() => {
      setLink(undefined);
      report('链接已过期，可重新生成。');
    }, link.expires_in * 1000);
    return () => clearTimeout(handle);
  }, [link]);
  async function change(revoke = false) {
    setBusy(true);
    report('');
    try {
      const value = await request<Link>('/api/skills/' + (revoke ? 'revoke' : 'link'), 'POST', {
        id,
        project_id: projectId,
      });
      setLink(revoke ? undefined : value);
      if (revoke) report('已撤销链接');
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="pref-card">
      <h3>在其他助手中安装技能</h3>
      <small>生成的链接仅限本机，10 分钟内有效。分享前请检查该技能目录中的脚本和资料。无需开启 MCP。</small>
      <div className="pref-row">
        <Select
          aria-label="分享技能"
          value={id}
          disabled={busy || !items.length}
          onChange={(e) => {
            choose(e.target.value);
            setLink(undefined);
            report('');
          }}
        >
          {items.map((s) => (
            <option key={s.id} value={s.id}>
              /{s.name} · {s.title}
            </option>
          ))}
        </Select>
        <button className="cdx-btn" disabled={!id || busy} onClick={() => void change()}>
          {link ? '重新生成' : '生成安装文本'}
        </button>
      </div>
      {link && (
        <>
          <textarea
            className="pref-skill-link"
            aria-label="安装文本"
            readOnly
            onFocus={(e) => e.target.select()}
            value={link.text}
            rows={3}
          />
          <div className="pref-actions">
            <button className="cdx-btn" disabled={busy} onClick={() => void change(true)}>
              撤销链接
            </button>
            <button
              className="cdx-btn cdx-btn-dark"
              disabled={busy}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(link.text);
                  report('已复制安装文本');
                } catch {
                  report('请选中上面的安装文本，手动复制。');
                }
              }}
            >
              复制安装文本
            </button>
          </div>
        </>
      )}
      {message && <small role="status">{message}</small>}
    </section>
  );
}
