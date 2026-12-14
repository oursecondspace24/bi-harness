// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import { CodeEditorTab } from './CodeEditorTab';
import { DataFilePreviewTab } from './DataFilePreviewTab';
import { SmartFilePreviewTab } from './SmartFilePreviewTab';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn(), apiUrl: (s: string) => s }));
const http = vi.mocked(apiFetch);
const ok = (data: unknown) => new Response(JSON.stringify(data));
beforeEach(() => {
  http.mockReset();
});
afterEach(cleanup);

test('SQL shortcut follows the current board, while save targets the project file', async () => {
  // jsdom lacks text range layout; CodeMirror measures the cursor on the next frame.
  Range.prototype.getClientRects ??= () => document.body.getClientRects();
  Range.prototype.getBoundingClientRect ??= () => document.body.getBoundingClientRect();
  http
    .mockResolvedValueOnce(ok({ status: 'ok', columns: ['one'], rows: [{ one: 42 }] }))
    .mockResolvedValueOnce(ok({ revision: 'rev' }));
  const props = {
    projectId: 'demo',
    filePath: 'local.sql',
    initialDraftContent: 'SELECT 42 AS one',
    isNewUnsaved: true,
    onSaved: vi.fn(),
    onPinnedExploreCard: vi.fn(),
    onRelationsMutated: vi.fn(),
  };
  const { container, rerender } = render(<CodeEditorTab {...props} documentId="A" />);
  const editor = container.querySelector<HTMLElement>('.cm-content')!;
  rerender(<CodeEditorTab {...props} documentId="B" />);
  expect(container.querySelector('.cm-content')).toBe(editor);
  fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true, keyCode: 13 });
  await waitFor(() => expect(http.mock.calls[0]?.[0]).toBe('/api/projects/demo/documents/B/files/run-sql'));
  await screen.findByText('执行成功');
  fireEvent.keyDown(editor, { key: 's', ctrlKey: true, keyCode: 83 });
  await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith('local.sql'));
  expect(http.mock.calls[1][0]).toBe('/api/projects/demo/files/write');
  expect(JSON.parse(String(http.mock.calls[1][1]?.body)).content).toBe('SELECT 42 AS one');
});

test('preview does not create a document; ingestion lazily binds to the returned draft', async () => {
  http
    .mockResolvedValueOnce(
      ok({ path: 'a.csv', name: 'a.csv', ext: '.csv', columns: [], sheets: [], rows: [], row_count: 0, schema: [] }),
    )
    .mockResolvedValueOnce(ok({ row_count: 0 }));
  const ensure = vi.fn(async () => 'demo-board');
  const done = vi.fn();
  render(
    <DataFilePreviewTab
      projectId="demo"
      filePath="a.csv"
      ensureDocument={ensure}
      onMaterialized={done}
      onOpenSqlForFile={vi.fn()}
    />,
  );
  const btn = await screen.findByText('导入看板');
  expect(ensure).not.toHaveBeenCalled();
  fireEvent.click(btn);
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(http.mock.calls[1][0]).toBe('/api/projects/demo/documents/demo-board/files/ingest-to-db');
});

test('database relation preview always reads the selected file, not the active board', async () => {
  http
    .mockResolvedValueOnce(ok({ relations: [{ name: 'daily + sales', kind: 'table', columns: [], row_count: 1 }] }))
    .mockResolvedValueOnce(ok({ columns: ['amount'], rows: [[2718]] }));
  render(<SmartFilePreviewTab projectId="demo" filePath="source/demo.duckdb" kind="db" />);
  fireEvent.click(await screen.findByText('预览前 100 行'));
  await screen.findByText('2718');
  const url = new URL(http.mock.calls[1][0], 'http://localhost');
  expect(url.pathname).toBe('/api/projects/demo/files/inspect-db');
  expect(url.searchParams.get('table')).toBe('daily + sales');
  expect(url.searchParams.get('path')).toBe('source/demo.duckdb');
});
