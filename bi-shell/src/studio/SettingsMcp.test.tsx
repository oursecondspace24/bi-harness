// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import { SettingsMcp } from './SettingsMcp';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('copies the local MCP command in both formats without enabling a service', async () => {
  const config = {
    command: '/工作区/BI Harness/.venv/bin/python',
    args: ['-m', 'bi_harness.cli.main', 'mcp'],
    env: { BIH_WORKSPACE: '/工作区/BI Harness', BIH_DATA_DIR: '/data', BIH_HOME: '/home/测试' },
  };
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    expect(init?.method).toBe('GET');
    if (url === '/api/mcp/connection-config') return Response.json({ ...config, enabled: false });
    if (url === '/api/mcp/servers') return Response.json({ servers: {} });
    if (url === '/api/skills/manage') return Response.json({ skills: [] });
    throw new Error(`Unexpected request: ${url}`);
  });

  render(<SettingsMcp enabled={false} />);
  const copy = screen.getByRole('button', { name: '复制接入配置' });
  await screen.findByDisplayValue(/"mcpServers"/);
  fireEvent.click(copy);
  await screen.findByText('已复制 MCP 接入配置');
  expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({ mcpServers: { 'bi-harness': config } });
  fireEvent.click(screen.getByRole('combobox', { name: 'MCP 配置格式' }));
  fireEvent.click(screen.getByRole('option', { name: 'Codex · TOML' }));
  fireEvent.click(copy);
  expect(writeText).toHaveBeenLastCalledWith(
    [
      '[mcp_servers.bi-harness]',
      'command = "/工作区/BI Harness/.venv/bin/python"',
      'args = ["-m","bi_harness.cli.main","mcp"]',
      'env = { BIH_WORKSPACE = "/工作区/BI Harness", BIH_DATA_DIR = "/data", BIH_HOME = "/home/测试" }',
    ].join('\n'),
  );
});
