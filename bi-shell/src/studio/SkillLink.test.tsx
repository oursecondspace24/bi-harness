// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import { SkillLink } from './SkillLink';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn() }));
const http = vi.mocked(apiFetch);
const response = (data: unknown) => Response.json(data);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('shares only enabled, unshadowed skills and copies/revokes a project-scoped link', async () => {
  const text = '下载并安装此Skill http://127.0.0.1:45321/skills/gap/opaque.zip';
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  http.mockImplementation(async (url, init) => {
    if (url === '/api/skills/manage?project_id=demo')
      return response({
        skills: [
          { id: 'off', name: 'disabled', title: '已关闭', enabled: false, shadowed: false },
          { id: 'shadowed', name: 'gap', title: '被覆盖', enabled: true, shadowed: true },
          { id: 'project-gap', name: 'gap', title: '收入差异', enabled: true, shadowed: false },
        ],
      });
    if (url === '/api/skills/link') {
      expect(JSON.parse(String(init?.body))).toEqual({ id: 'project-gap', project_id: 'demo' });
      return response({ text, expires_in: 600 });
    }
    if (url === '/api/skills/revoke') {
      expect(JSON.parse(String(init?.body))).toEqual({ id: 'project-gap', project_id: 'demo' });
      return response({ ok: true });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  render(<SkillLink projectId="demo" />);
  const select = await screen.findByRole('combobox', { name: '选择要分享的 Skill' });
  expect((select as HTMLButtonElement).textContent).toContain('/gap · 收入差异');
  fireEvent.click(select);
  const list = screen.getByRole('listbox', { name: '选择要分享的 Skill' });
  expect(within(list).getByRole('option', { name: '/gap · 收入差异' })).toBeTruthy();
  expect(within(list).queryByText('/disabled · 已关闭')).toBeNull();
  expect(within(list).queryByText('/gap · 被覆盖')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '生成安装文本' }));
  expect(((await screen.findByLabelText('Skill 安装文本')) as HTMLTextAreaElement).value).toBe(text);
  fireEvent.click(screen.getByRole('button', { name: '复制安装文本' }));
  await screen.findByText('已复制安装文本');
  expect(writeText).toHaveBeenCalledWith(text);

  fireEvent.click(screen.getByRole('button', { name: '撤销链接' }));
  await screen.findByText('已撤销安装链接');
  expect(screen.queryByDisplayValue(text)).toBeNull();
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    '/api/skills/manage?project_id=demo',
    '/api/skills/link',
    '/api/skills/revoke',
  ]);
});

test('removes an expired local installation link from the page', async () => {
  http.mockImplementation(async (url) => {
    if (url === '/api/skills/manage') {
      return response({
        skills: [{ id: 'gap', name: 'gap', title: '差异', enabled: true, shadowed: false }],
      });
    }
    if (url === '/api/skills/link')
      return response({
        text: '下载并安装此Skill http://127.0.0.1:45321/skills/gap/opaque.zip',
        expires_in: 0.01,
      });
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<SkillLink />);
  fireEvent.click(await screen.findByRole('button', { name: '生成安装文本' }));
  await screen.findByLabelText('Skill 安装文本');
  await waitFor(() => expect(screen.queryByLabelText('Skill 安装文本')).toBeNull());
  expect(screen.getByText('链接已过期，可重新生成。')).toBeTruthy();
});
