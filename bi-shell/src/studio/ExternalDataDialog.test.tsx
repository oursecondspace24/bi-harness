// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch, confirmAction } from '../platform/bridge';
import { ExternalDataDialog } from './ExternalDataDialog';
import { BoardDialog } from './Harness';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn(), confirmAction: vi.fn(), isTauriRuntime: () => false }));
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
