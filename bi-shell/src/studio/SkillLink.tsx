import { Button } from '@crackrammer/prism-design-react';
import { useEffect, useState } from 'react';
import { Select } from '../components/ui';
import { request } from './canvasStore';

type Skill = {
  name: string;
  id: string;
  enabled: boolean;
  shadowed: boolean;
  title: string;
};
type Link = { text: string; expires_in: number };

export function SkillLink({ projectId }: { projectId?: string }) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [skillId, setSkillId] = useState('');
  const [link, setLink] = useState<Link>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
    request<{ skills: Skill[] }>('/api/skills/manage' + query)
      .then(({ skills: available }) => {
        if (!current) return;
        const active = available.filter((skill) => skill.enabled && !skill.shadowed);
        setSkills(active);
        setSkillId(active[0]?.id || '');
      })
      .catch((error) => {
        if (current) setMessage(String(error));
      });
    return () => {
      current = false;
    };
  }, [projectId]);

  useEffect(() => {
    if (!link) return;
    const timer = window.setTimeout(() => {
      setLink(undefined);
      setMessage('链接已过期，可重新生成。');
    }, Math.max(0, link.expires_in) * 1000);
    return () => window.clearTimeout(timer);
  }, [link]);

  async function issueLink() {
    if (!skillId || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const next = await request<Link>('/api/skills/link', 'POST', {
        id: skillId,
        project_id: projectId,
      });
      setLink(next);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }

  async function revokeLink() {
    if (!skillId || busy) return;
    setBusy(true);
    setMessage('');
    try {
      await request('/api/skills/revoke', 'POST', { id: skillId, project_id: projectId });
      setLink(undefined);
      setMessage('已撤销安装链接');
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }

  async function selectSkill(nextId: string) {
    if (busy || nextId === skillId) return;
    setMessage('');
    if (!link || !skillId) {
      setSkillId(nextId);
      setLink(undefined);
      return;
    }
    setBusy(true);
    try {
      await request('/api/skills/revoke', 'POST', { id: skillId, project_id: projectId });
      setSkillId(nextId);
      setLink(undefined);
    } catch (error) {
      setMessage(`撤销旧链接失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="pref-card">
      <h3>在其他 Agent 中安装 Skill</h3>
      <small>
        仅限本机下载，链接 10 分钟后失效，也可提前撤销。下载技能无需开启 MCP；若要让其他 Agent 操作看板，请另行接入上方的 MCP 服务端。
      </small>
      {skills.length ? (
        <div className="pref-row">
          <Select
            aria-label="选择要分享的 Skill"
            value={skillId}
            disabled={busy}
            onChange={(event) => void selectSkill(event.target.value)}
          >
            {skills.map((skill) => (
              <option key={skill.id} value={skill.id}>
                /{skill.name} · {skill.title}
              </option>
            ))}
          </Select>
          <Button preset="secondary" disabled={!skillId || busy} onClick={() => void issueLink()}>
            {link ? '重新生成' : '生成安装文本'}
          </Button>
        </div>
      ) : (
        <small>{message || '当前没有可分享的已启用 Skill。'}</small>
      )}
      {link && (
        <>
          <textarea
            className="pref-skill-link"
            aria-label="Skill 安装文本"
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            value={link.text}
            rows={3}
          />
          <div className="pref-actions">
            <Button preset="secondary" disabled={busy} onClick={() => void revokeLink()}>
              撤销链接
            </Button>
            <Button
              preset="primary"
              disabled={busy}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(link.text);
                  setMessage('已复制安装文本');
                } catch {
                  setMessage('请选中上面的安装文本并手动复制。');
                }
              }}
            >
              复制安装文本
            </Button>
          </div>
        </>
      )}
      {message && skills.length > 0 && <small role="status">{message}</small>}
    </section>
  );
}
