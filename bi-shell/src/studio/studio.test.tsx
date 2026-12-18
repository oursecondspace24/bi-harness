// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import type { PageSpec, WidgetSpec } from '../types';
import { applyFilters, clearCanvas, initCanvas, saveWidget, setCanvas, useCanvas } from './canvasStore';
import { CodeEditorTab } from './CodeEditorTab';
import { MemoryWorkspace } from './MemoryWorkspace';
import { StreamingChatPanel } from './StreamingChatPanel';
import { StudioApp } from './StudioApp';
import { getComposerText, installCodeMirrorPolyfills, pressComposerKey, setComposerText } from './composerTestUtils';

installCodeMirrorPolyfills();
import { emptyWidget } from './WidgetInspector';
import { DataTableBlock } from '../blocks/DataTableBlock';
import { MultiFilter } from '../components/HeroFilterBar';

vi.mock('../platform/bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../platform/bridge')>()),
  apiFetch: vi.fn(),
  apiUrl: (s: string) => s,
  confirmAction: vi.fn(),
}));
const http = vi.mocked(apiFetch);
const get = useCanvas.getState;
const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const a: WidgetSpec = { id: 'a', title: '收入', type: 'data_table', query: { view: 'data' } };
const b: WidgetSpec = {
  id: 'b',
  title: '趋势',
  type: 'data_table',
  query: { view: 'data', ignore_filters: ['region'] },
};
const page: PageSpec = {
  version: 1,
  title: 'test',
  template: 'monitor',
  theme: 'exec_brief',
  global_filters: [],
  project_id: 'p',
  widgets: [a, b],
  insights: {},
};
let send: (obj: unknown) => void;
class Stream {
  onmessage?: (e: { data: string }) => void;
  constructor() {
    send = (obj) => this.onmessage?.({ data: JSON.stringify(obj) });
  }
  close() {}
}
beforeEach(() => {
  vi.stubGlobal('EventSource', Stream);
  http.mockReset();
  setCanvas({ pid: 'p', page, revisions: { a: '1', b: '1' } });
});
afterEach(() => {
  cleanup();
  clearCanvas();
  vi.unstubAllGlobals();
});

test('display changes issue no queries; edited query reuses its validated rows', async () => {
  const w = { ...a, title: '更新' };
  http.mockResolvedValueOnce(ok({ revision: '2', widget: w }));
  await saveWidget(a, { title: w.title });
  expect(http).toHaveBeenCalledTimes(1);
  expect(get().page?.widgets[1]).toBe(b);
  const query = { view: 'data', limit: 10 };
  const result = { widget_id: 'a', rows: [{ total: 50 }] };
  http.mockResolvedValueOnce(ok({ revision: '3', widget: { ...w, query }, result }));
  await saveWidget(w, { query });
  expect(http).toHaveBeenCalledTimes(2);
  expect(get().results.a).toEqual(result);
});

test('rapid filter updates abort the old request and skip independent widgets', async () => {
  let resolve!: (data: Response) => void;
  http
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    )
    .mockResolvedValueOnce(ok({ rows: [{ n: 2 }] }));
  applyFilters({ region: 'east' });
  applyFilters({ region: 'west' });
  await waitFor(() => expect(get().loading.size).toBe(0));
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    '/api/projects/p/widgets/a/query',
    '/api/projects/p/widgets/a/query',
  ]);
  expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
  resolve(ok({ rows: [{ n: 1 }] }));
  await new Promise((r) => setTimeout(r, 0));
  expect(get().results.a.rows).toEqual([{ n: 2 }]);
});

test('SSE: coalesced title + query refreshes only the final version; deleting clears its mention', async () => {
  http
    .mockResolvedValueOnce(ok({ results: { a: { rows: [] }, b: { rows: [] } } }))
    .mockResolvedValueOnce(ok({ revision: '3', widget: { ...a, title: '新收入', query: { view: 'data', limit: 5 } } }))
    .mockResolvedValueOnce(ok({ rows: [{ n: 3 }] }));
  const reload = vi.fn();
  initCanvas(
    { project_id: 'p', page, metadata_revision: '1', history: {}, change_cursor: 1, revisions: get().revisions },
    reload,
  );
  await waitFor(() => expect(get().loading.size).toBe(0));
  const event = { kind: 'widget', widget_id: 'a', action: 'patched' };
  send({
    cursor: 3,
    history: { undo: 'turn' },
    events: [
      { ...event, revision: '2', refresh: 'display' },
      { ...event, revision: '3', refresh: 'data' },
    ],
  });
  await waitFor(() => expect(get().results.a.rows).toEqual([{ n: 3 }]));
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    '/api/projects/p/query_all',
    '/api/projects/p/widgets/a',
    '/api/projects/p/widgets/a/query',
  ]);
  setCanvas({ selected: 'a', target: 'a' });
  send({ cursor: 4, history: {}, events: [{ ...event, action: 'deleted' }] });
  await waitFor(() => expect(get().target).toBeNull());
  expect(get().selected).toBeNull();
  expect(reload).not.toHaveBeenCalled();
});

test('409 keeps existing board and exposes the rejected draft', async () => {
  http.mockResolvedValueOnce(ok({ message: '冲突', details: { current: { ...a, title: '新标题' } } }, 409));
  expect(await saveWidget(a, { title: '草稿' })).toBe(false);
  expect(get().page).toBe(page);
  expect(get().conflict?.draft).toMatchObject({ patch: { title: '草稿' } });
});

test('IME enter never submits; a file mention persists after a failed launch', async () => {
  http.mockImplementation(async (url) => {
    if (url.startsWith('/api/projects/p/mentions?'))
      return ok({ paths: [{ kind: 'file', name: '收入.csv', path: 'data/收入.csv' }] });
    if (url === '/api/projects/p/agent/start') return ok({ message: '无法启动' }, 400);
    throw new Error(`Unexpected request: ${url}`);
  });
  const noop = () => {};
  render(
    <StreamingChatPanel
      projectId="p"
      activeJob={null}
      chatHistory={[]}
      contextUsage={null}
      availableModels={[]}
      permissionMode="strict"
      llmStatus={null}
      onChangePermissionMode={noop}
      onQuickSwitchModel={noop}
      onOpenLlmSettings={noop}
      onLiveCanvasRefresh={noop}
      onTurnFinished={noop}
    />,
  );
  setComposerText('@收');
  pressComposerKey('Enter', { isComposing: true });
  expect(get().target).toBeNull();
  const suggestion = await screen.findByRole('option', { name: /收入\.csv/ });
  expect(suggestion).toBeTruthy();
  expect(http.mock.calls.some(([url]) => url === '/api/projects/p/agent/start')).toBe(false);
  pressComposerKey('Enter');
  expect(get().target).toBeNull();
  expect(getComposerText()).toBe('@data/收入.csv ');
  expect(screen.getByLabelText('移除引用 data/收入.csv')).toBeTruthy();
  setComposerText('@data/收入.csv 换标题');
  pressComposerKey('Enter', { isComposing: true });
  pressComposerKey('Enter');
  await screen.findByText('无法启动');
  expect(getComposerText()).toBe('@data/收入.csv 换标题');
  expect(screen.getByLabelText('移除引用 data/收入.csv')).toBeTruthy();
  expect(
    JSON.parse(String(http.mock.calls.find(([url]) => url === '/api/projects/p/agent/start')?.[1]?.body)),
  ).toMatchObject({ file_refs: ['data/收入.csv'], message: '@data/收入.csv 换标题' });
  expect(get().target).toBeNull();
});

test('a truncated SQL preview cannot be run or saved', async () => {
  // jsdom does not implement the two range measurements CodeMirror schedules.
  Range.prototype.getClientRects ??= () => document.body.getClientRects();
  Range.prototype.getBoundingClientRect ??= () => document.body.getBoundingClientRect();
  http.mockResolvedValueOnce(ok({ truncated: true, editable: false, content: 'preview', revision: '1' }));
  render(
    <CodeEditorTab
      projectId="p"
      filePath="query.sql"
      onSaved={vi.fn()}
      onRelationsMutated={vi.fn()}
      onPinnedExploreCard={vi.fn()}
    />,
  );
  await screen.findByText(/只读预览/);
  for (const name of [/保存 \(/, /运行 SQL/])
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
});

test('failed caliber save retains draft even after switching memory panes', async () => {
  const dirty = vi.fn(),
    refresh = vi.fn();
  http.mockResolvedValueOnce(ok({ message: '写入失败' }, 400));
  render(
    <MemoryWorkspace
      projectId="p"
      memory={{ project_id: 'p', memory_md: '', manual_notes: '', calibers: [], notes: [] }}
      onRefresh={refresh}
      onDirtyChange={dirty}
    />,
  );
  fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: '活跃用户' } });
  fireEvent.click(screen.getByText('保存口径'));
  await screen.findByText('写入失败');
  fireEvent.click(screen.getByText('工作备忘'));
  fireEvent.click(screen.getByText('指标口径'));
  expect(screen.getByDisplayValue('活跃用户')).toBeTruthy();
  expect(dirty).toHaveBeenLastCalledWith('项目记忆草稿', true);
  expect(refresh).not.toHaveBeenCalled();
});

test('creating a block never copies example values, SQL or KPI labels', () => {
  const spec = emptyWidget('kpi_strip', { ...a, items: [{ label: 'SAMPLE', field: 'n' }], rows: [{ n: 20 }] });
  expect(spec.items).toEqual([]);
  expect(spec.rows).toBeUndefined();
  expect(spec.query).toBeUndefined();
});

test('empty query results do not show unrelated static rows', () => {
  render(
    <DataTableBlock
      widget={{ ...a, rows: [{ amount: 987654 }] }}
      data={{ widget_id: 'a', rows: [], columns: ['amount'] }}
    />,
  );
  expect(screen.queryByText('987654')).toBeNull();
});

test('multi-select preserves value types and clears with ALL', () => {
  const update = vi.fn();
  render(
    <MultiFilter
      disabled={false}
      value={[1]}
      update={update}
      spec={{
        id: 'f',
        label: '地区',
        type: 'multi_select',
        options: [
          { label: '全部', value: 'ALL' },
          { label: '二', value: 2 },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByText('二'));
  expect(update).toHaveBeenLastCalledWith([1, 2]);
  fireEvent.click(screen.getByText('全部'));
  expect(update).toHaveBeenLastCalledWith([]);
});

test('title, theme and layout deltas never re-run board SQL', async () => {
  http.mockResolvedValueOnce(ok({ results: { a: { rows: [] }, b: { rows: [] } } }));
  const reload = vi.fn();
  initCanvas(
    { project_id: 'p', page, metadata_revision: '1', history: {}, change_cursor: 6, revisions: get().revisions },
    reload,
  );
  await waitFor(() => expect(get().loading.size).toBe(0));
  send({
    cursor: 8,
    history: { undo: 'u' },
    events: [
      { kind: 'display', fields: { title: '更新', theme: 'audit_sheet' }, metadata_revision: '2' },
      { kind: 'layout', order: ['b', 'a'] },
    ],
  });
  await waitFor(() => expect(get().metadataRevision).toBe('2'));
  expect(get().page?.title).toBe('更新');
  expect(get().page?.theme).toBe('audit_sheet');
  expect(get().page?.widgets.map((w) => w.id)).toEqual(['b', 'a']);
  expect(http).toHaveBeenCalledTimes(1);
  expect(reload).not.toHaveBeenCalled();
});

test('Mod+S uses the latest draft revision, keeps the current canvas and supports Save As', async () => {
  const session = { session_id: 'default', title: '新会话', archived: false };
  const board = { document_id: 'doc', path: 'sales.bihx', title: 'Sales', dirty: true, revision: '1', datasets: [] };
  const overview = {
    project_id: 'p',
    state: { title: 'Sales project' },
    session,
    sessions: [session],
    documents: [board],
    revisions: {},
    history: {},
    change_cursor: 0,
    relations: [],
    explore_cards: [],
    metadata_revision: '1',
  };
  const save = vi.fn();
  http.mockImplementation(async (url, init) => {
    if (url === '/api/studio/bootstrap') return ok({ project_id: 'p', ui_state: {}, recent: [] });
    if (url === '/api/projects') return ok({ projects: [{ project_id: 'p', title: 'Sales project' }] });
    if (url === '/api/llm/config') return ok({}, 404);
    if (url === '/api/llm/providers') return ok({ providers: [] });
    if (url === '/api/projects/p/files/tree')
      return ok({ nodes: [{ name: 'sales.bihx', path: 'sales.bihx', kind: 'bihx', ext: '.bihx' }], roots: [] });
    if (url === '/api/documents/open') return ok({ project_id: 'p', document_id: 'doc' });
    if (url.startsWith('/api/projects/p/overview?')) return ok({ ...overview, document_id: '', page: null });
    if (url.startsWith('/api/projects/p/documents/doc/overview?'))
      return ok({ ...overview, document_id: 'doc', page: { ...page, widgets: [] } });
    if (url === '/api/projects/p/documents') return ok({ documents: [{ ...board, revision: '2' }] });
    if (url === '/api/projects/p/documents/doc/save') {
      save(JSON.parse(String(init?.body)));
      return ok({ ...board, revision: '2', dirty: false });
    }
    return ok({});
  });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  const prototype = HTMLDialogElement.prototype;
  const original = prototype.showModal;
  prototype.showModal = function () {
    this.open = true;
  };
  try {
    render(<StudioApp />);
    fireEvent.click(await screen.findByTitle('展开资源栏'));
    fireEvent.click(await screen.findByTitle('sales.bihx'));
    const button = await screen.findByTitle('保存看板 (Ctrl/⌘+S)');
    const current = get().page;
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(button.textContent).toBe('保存'));
    expect(save).toHaveBeenCalledWith({ path: 'sales.bihx', revision: '2' });
    expect(get().page).toBe(current);
    fireEvent.keyDown(window, { key: 's', metaKey: true, shiftKey: true });
    const dialog = await screen.findByRole('dialog', { name: '另存为 BIHX' });
    expect(within(dialog).getByDisplayValue('sales 副本.bihx')).toBeTruthy();
    fireEvent.keyDown(window, { key: 's', metaKey: true });
    expect(save).toHaveBeenCalledTimes(1);
  } finally {
    prototype.showModal = original;
  }
});
