// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch, confirmAction } from '../platform/bridge';
import { ExternalDataDialog } from './ExternalDataDialog';
import { BoardDialog } from './Harness';

vi.mock('../platform/bridge', () => ({ embedded: false, apiFetch: vi.fn(), confirmAction: vi.fn(), isTauriRuntime: () => false }));
const http = vi.mocked(apiFetch);
const ok = (data: unknown) => new Response(JSON.stringify(data));
const board = {
  document_id: 'd',
  format_version: 3,
  title: 'Sales',
  datasets: ['orders'],
  path: '',
  revision: 'r1',
  can_refresh: true,
  dirty: true,
};
const status = {
  revision: 'r1',
  estimated_bytes: 300 * 1024 ** 2,
  warning_mb: 200,
  embedded: [],
  missing: [],
  sources: [
    {
      source_id: 's1',
      filename: 'sales.db',
      connected: true,
      available: true,
      mode: 'reference',
      tables: [{ source_table: 'order data', table_name: 'orders' }],
    },
  ],
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('v3 save does not silently opt into shipping all tables', async () => {
  http.mockResolvedValueOnce(ok(board));
  render(<BoardDialog board={board} project="p" legacy={false} action="save" close={vi.fn()} onComplete={vi.fn()} />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByText('保存文件'));
  await waitFor(() => expect(http).toHaveBeenCalledOnce());
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({ path: 'Sales.bihx', revision: 'r1' });
});

test('external sources: explicit whole-file confirmation and a single request for all snapshots', async () => {
  http.mockResolvedValueOnce(ok(status)).mockResolvedValueOnce(ok({ ...status, revision: 'r2', embedded: ['orders'] }));
  const updated = vi.fn();
  render(<ExternalDataDialog board={board} pid="p" close={vi.fn()} onUpdated={updated} />);
  expect(await screen.findByText('sales.db')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('200 MB');
  fireEvent.click(screen.getByRole('combobox', { name: 'sales.db 打包方式' }));
  vi.mocked(confirmAction).mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole('option', { name: '完整原文件' }));
  await waitFor(() => expect(confirmAction).toHaveBeenCalledOnce());
  expect(http).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('全部导入看板'));
  await waitFor(() => expect(updated).toHaveBeenCalledOnce());
  expect(http.mock.calls[1][0]).toBe('/api/projects/p/documents/d/external/pack');
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toEqual({ revision: 'r1', mode: 'snapshot' });
});

const lostCopy = {
  ...status.sources[0],
  mode: 'file',
  original_available: false,
  original_bytes: 0,
  snapshot_bytes: 1024,
};

test('a missing whole-file copy overrides connected status until refresh restores it', async () => {
  const state = { ...status, embedded: ['orders'], sources: [lostCopy] };
  http.mockResolvedValueOnce(ok(state)).mockResolvedValueOnce(
    ok({
      ...state,
      sources: [{ ...lostCopy, original_available: true, original_bytes: 2048 }],
    }),
  );
  render(<ExternalDataDialog board={board} pid="p" close={vi.fn()} onUpdated={vi.fn()} />);
  expect(await screen.findByText('原文件副本缺失')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('刷新或重连');
  expect(screen.queryByText('已连接')).toBeNull();
  expect(screen.queryByText(/原文件 0 KB/)).toBeNull();
  expect(screen.getByText(/不含缺失副本/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(await screen.findByText(/原文件 2 KB/)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('已连接')).toBeTruthy();
  expect(http.mock.calls[1][0]).toBe('/api/projects/p/documents/d/external/refresh');
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toEqual({ revision: 'r1', source_ids: ['s1'] });
});

test('an offline source with a missing copy can switch just that source to its cached snapshot', async () => {
  const source = { ...lostCopy, connected: false };
  const state = { ...status, embedded: ['orders'], sources: [source] };
  http
    .mockResolvedValueOnce(ok(state))
    .mockResolvedValueOnce(ok({ ...state, sources: [{ ...source, mode: 'snapshot' }] }));
  render(<ExternalDataDialog board={board} pid="p" close={vi.fn()} onUpdated={vi.fn()} />);
  expect((await screen.findByRole('alert')).textContent).toContain('请重连源文件');
  expect(screen.getByRole('button', { name: '刷新' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '改用表快照' }));
  expect(await screen.findByText('使用本地快照')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(http.mock.calls[1][0]).toBe('/api/projects/p/documents/d/external/pack');
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toEqual({
    revision: 'r1',
    source_ids: ['s1'],
    mode: 'snapshot',
  });
});

test('when neither copy nor table is available, suggest relinking instead of a snapshot shortcut', async () => {
  http.mockResolvedValueOnce(ok({ ...status, sources: [{ ...lostCopy, connected: false, available: false }] }));
  render(<ExternalDataDialog board={board} pid="p" close={vi.fn()} onUpdated={vi.fn()} />);
  expect(await screen.findByText('原文件副本缺失')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '改用表快照' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重连' }));
  expect(screen.getByLabelText('数据路径')).toBeTruthy();
});
