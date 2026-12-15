// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import { SkillLink } from './SkillLink';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
test('copy and revoke a single active skill without starting an MCP server', async () => {
  const text = '下载并安装此Skill http://127.0.0.1:45321/skills/gap/opaque.zip';
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const http = vi.mocked(apiFetch);
  http.mockImplementation(async (url, init) => {
    if (url === '/api/skills/manage?project_id=demo')
      return Response.json({
        skills: [
          { id: 'disabled', name: 'profile', enabled: false },
          { id: 'first', name: 'gap', title: '差异', enabled: true },
        ],
      });
    expect(JSON.parse(String(init?.body))).toEqual({ project_id: 'demo', id: 'first' });
    return Response.json(url === '/api/skills/link' ? { text, expires_in: 600 } : { ok: true });
  });
  render(<SkillLink projectId="demo" />);
  const generate = screen.getByText('生成安装文本') as HTMLButtonElement;
  await waitFor(() => expect(generate.disabled).toBe(false));
  fireEvent.click(generate);
  expect(((await screen.findByLabelText('安装文本')) as HTMLTextAreaElement).readOnly).toBe(true);
  fireEvent.click(screen.getByText('复制安装文本'));
  await screen.findByText('已复制安装文本');
  expect(writeText).toHaveBeenCalledWith(text);
  fireEvent.click(screen.getByText('撤销链接'));
  await screen.findByText('已撤销链接');
  expect(screen.queryByDisplayValue(text)).toBeNull();
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    '/api/skills/manage?project_id=demo',
    '/api/skills/link',
    '/api/skills/revoke',
  ]);
});
