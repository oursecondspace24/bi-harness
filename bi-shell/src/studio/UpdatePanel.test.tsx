// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Update } from '@tauri-apps/plugin-updater';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { UpdatePanel, useUpdateStatus } from './UpdatePanel';

const { native, check, desktop, confirm, http } = vi.hoisted(() => ({
  native: vi.fn(),
  check: vi.fn(),
  desktop: vi.fn(),
  confirm: vi.fn(),
  http: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native }));
vi.mock('@tauri-apps/plugin-updater', () => ({ check }));
vi.mock('../platform/bridge', () => ({ isTauriRuntime: desktop, confirmAction: confirm, apiFetch: http }));

const update = {
  version: '4.0.1',
  body: '改进图表渲染',
  download: vi.fn<Update['download']>(),
  install: vi.fn<Update['install']>(),
  close: vi.fn<Update['close']>(),
};
let signed: boolean, dirty: number, running: unknown[];
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const start = () => fireEvent.click(button('检查应用更新'));
const idle = () => waitFor(() => expect(useUpdateStatus.getState().operation).toBe(''));

beforeEach(() => {
  vi.resetAllMocks();
  signed = true;
  dirty = 0;
  running = [];
  desktop.mockReturnValue(true);
  native.mockImplementation(async (cmd: string) => {
    if (cmd === 'updates_enabled') return signed;
    if (cmd === 'pending_editor_count') return dirty;
    if (cmd !== 'restart_updated_app' && cmd !== 'open_release_page') throw Error(`Unexpected command: ${cmd}`);
  });
  http.mockImplementation(async (url: string) => {
    if (url === '/api/agent/jobs') return Response.json({ running });
    throw Error(`Unexpected request: ${url}`);
  });
  confirm.mockResolvedValue(true);
  check.mockResolvedValue(update);
  update.download.mockResolvedValue(undefined);
  update.install.mockResolvedValue(undefined);
  update.close.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  useUpdateStatus.setState(useUpdateStatus.getInitialState(), true);
  vi.unstubAllGlobals();
});

test('updates are desktop-only and do not run on mount', () => {
  desktop.mockReturnValueOnce(false);
  const view = render(<UpdatePanel />);
  expect(view.container.childElementCount).toBe(0);
  view.rerender(<UpdatePanel />);
  expect(button('检查应用更新').disabled).toBe(false);
  expect(native).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
});

test.each([
  [{ version: '4.0.1', available: true }, /4\.0\.1.*手动安装/],
  [{ version: '3.0.0', available: false }, /暂无新版本.*3\.0\.0/],
  [{ version: null, available: false }, /尚无公开的正式更新清单/],
] as const)('without a public key, only look up the public manifest: %j', async (release, notice) => {
  signed = false;
  http.mockResolvedValueOnce(Response.json(release));
  render(<UpdatePanel />);
  start();
  await screen.findByText(notice);
  expect(http).toHaveBeenCalledWith('/api/studio/update-check', expect.objectContaining({ method: 'GET' }));
  expect(check).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(update.download).not.toHaveBeenCalled();
  expect(update.install).not.toHaveBeenCalled();
  fireEvent.click(button('正式发布页'));
  await waitFor(() => expect(native).toHaveBeenCalledWith('open_release_page'));
});

test('failed checks do not report an up-to-date app; the release page and retry stay available', async () => {
  signed = false;
  http
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce(Response.json({ available: false, version: null }));
  render(<UpdatePanel />);
  start();
  expect((await screen.findByRole('alert')).textContent).toMatch(/检查更新失败.*网络/);
  native.mockRejectedValueOnce(Error('no browser'));
  fireEvent.click(button('正式发布页'));
  await screen.findByText(/无法打开正式发布页/);
  start();
  await screen.findByText(/尚无公开的正式更新清单/);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(check).not.toHaveBeenCalled();
});

test('incomplete public data and a failed signed check never start installation', async () => {
  signed = false;
  http.mockResolvedValueOnce(Response.json({ version: null, available: true }));
  render(<UpdatePanel />);
  start();
  await screen.findByText(/发布信息不完整/);
  signed = true;
  check.mockRejectedValueOnce(Error('HTTP 404'));
  start();
  await screen.findByText(/检查更新失败.*404/);
  expect(screen.queryByText(/暂无新版本/)).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  expect(update.download).not.toHaveBeenCalled();
});

test('signed checks show the available version, respect cancellation and release the updater handle', async () => {
  check.mockResolvedValueOnce(null);
  render(<UpdatePanel />);
  start();
  await screen.findByText('暂无新版本。');
  confirm.mockResolvedValueOnce(false);
  start();
  await idle();
  expect(screen.getByRole('status').textContent).toContain(update.version);
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/4\.0\.1[\s\S]*改进图表渲染/));
  expect(http).not.toHaveBeenCalled();
  expect(update.download).not.toHaveBeenCalled();
  expect(update.close).toHaveBeenCalledTimes(1);
});

test('a window with pending edits or a running task blocks the download, as does unknown state', async () => {
  dirty = 2;
  running = [{ status: 'waiting_approval' }];
  render(<UpdatePanel />);
  start();
  await screen.findByText(/2 个文件未保存.*1 个任务尚未结束/);
  dirty = 0;
  http.mockResolvedValueOnce(Response.json({ jobs: [] }));
  start();
  await screen.findByText(/无法确认所有窗口/);
  expect(update.close).toHaveBeenCalledTimes(2);
  expect(update.download).not.toHaveBeenCalled();
  expect(update.install).not.toHaveBeenCalled();
});

test('a task starting while downloading blocks installation and reopening settings cannot start a second download', async () => {
  let finish!: () => void;
  update.download.mockImplementationOnce(
    (progress) =>
      new Promise<void>((resolve) => {
        progress?.({ event: 'Started', data: { contentLength: 1024 } });
        progress?.({ event: 'Progress', data: { chunkLength: 512 } });
        finish = resolve;
      }),
  );
  const view = render(<UpdatePanel />);
  start();
  await screen.findByText(/4\.0\.1 · 50%/);
  view.unmount();
  render(<UpdatePanel />);
  expect(screen.getByRole('status').textContent).toContain('50%');
  expect(button('检查应用更新').disabled).toBe(true);
  start();
  running.push({ status: 'running' });
  await act(async () => finish());
  await screen.findByText(/1 个任务尚未结束/);
  expect(check).toHaveBeenCalledTimes(1);
  expect(update.download).toHaveBeenCalledTimes(1);
  expect(update.install).not.toHaveBeenCalled();
  expect(update.close).toHaveBeenCalledTimes(1);
  expect(native).not.toHaveBeenCalledWith('restart_updated_app');
});

test('failed downloads or installs can be retried; restarting rechecks every window without reinstalling', async () => {
  update.download.mockRejectedValueOnce(Error('校验签名失败'));
  update.install.mockRejectedValueOnce(Error('磁盘空间不足'));
  render(<UpdatePanel />);
  start();
  await screen.findByText(/校验签名失败/);
  expect(update.install).not.toHaveBeenCalled();
  start();
  await screen.findByText(/磁盘空间不足/);
  expect(native).not.toHaveBeenCalledWith('restart_updated_app');

  update.install.mockImplementationOnce(async () => {
    dirty = 1;
  });
  start();
  await screen.findByText(/暂未重启.*1 个文件未保存/);
  expect(screen.getByRole('status').textContent).toMatch(/4\.0\.1 已安装/);
  expect(native).not.toHaveBeenCalledWith('restart_updated_app');
  dirty = 0;
  fireEvent.click(button('立即重启'));
  await waitFor(() => expect(native).toHaveBeenCalledWith('restart_updated_app'));
  expect(update.close).toHaveBeenCalledTimes(3);
  expect(update.install).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('signed updates stop if another window holds the lock; an accepted update can restart later', async () => {
  const lock = vi
    .fn()
    .mockImplementationOnce(async (_name, _opts, run) => run(null))
    .mockImplementation(async (_name, _opts, run) => run({}));
  vi.stubGlobal('navigator', { locks: { request: lock } });
  const view = render(<UpdatePanel />);
  start();
  await screen.findByText(/其他窗口正在更新/);
  expect(check).not.toHaveBeenCalled();
  expect(lock).toHaveBeenCalledWith('bih:app-update', { ifAvailable: true }, expect.any(Function));
  confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  start();
  await idle();
  expect(update.install).toHaveBeenCalledTimes(1);
  expect(native).not.toHaveBeenCalledWith('restart_updated_app');
  view.unmount();
  render(<UpdatePanel />);
  fireEvent.click(button('立即重启'));
  await idle();
  expect(http.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/agent/jobs'));
  expect(native.mock.calls.filter(([cmd]) => cmd === 'pending_editor_count')).toHaveLength(3);
  expect(native).toHaveBeenCalledWith('restart_updated_app');
  expect(check).toHaveBeenCalledTimes(1);
});
