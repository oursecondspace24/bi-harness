// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import { clearCanvas, useCanvas } from './canvasStore';
import type { Session } from './Harness';
import { StudioApp } from './StudioApp';

// Exercise the real project navigation, settings, composer, picker, canvas store and shell.
// No native process, API server or actual workstation files are required.
vi.mock('../platform/bridge', async (original) => ({
  ...(await original<typeof import('../platform/bridge')>()),
  apiFetch: vi.fn(),
  apiUrl: (path: string) => path,
  getConnectionSync: () => ({ initialFolder: null, isTauri: false }),
  startNativeFolderWatch: vi.fn(),
  unwatchFolders: vi.fn(),
  reportDirty: vi.fn(),
  subscribeNativeEvents: async () => () => {},
}));
vi.mock('./StudioCanvas', () => ({ StudioCanvas: () => <div>Test board preview</div> }));
const http = vi.mocked(apiFetch);
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const editor = () => screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
const picker = () => screen.getByRole('button', { name: '切换模型与思考强度' });
const urls = () => http.mock.calls.map(([url]) => url);
const sessionWrites = () =>
  http.mock.calls.filter(([url, init]) => url.includes('/sessions') && ['POST', 'PATCH'].includes(init?.method || ''));
const board = { document_id: 'b1', path: 'sales.bihx', title: '销售看板', datasets: [], revision: 'rev', dirty: false };
const blank: Session = {
  session_id: 'new',
  title: '新会话',
  pinned: false,
  archived: false,
  planner: '',
  document_id: '',
  effort: 'default',
};
const provider = {
  id: 'synthetic',
  name: 'Demo API',
  models: ['alpha', 'beta'],
  efforts: { alpha: ['low'], beta: ['low', 'high'] },
};

function start(configured = true) {
  const sessions: Session[] = [
    { ...blank, session_id: 'sales', title: '销售分析', document_id: board.document_id },
    { ...blank, session_id: 'notes', title: '口径笔记' },
  ];
  const llm_status = {
    configured,
    mode: 'manual',
    active_source: configured ? provider.id : null,
    protocol: 'openai',
    model: configured ? 'alpha' : 'gpt-4o-mini',
    manual: { custom_models: [], has_api_key: false, base_url: '', protocol: 'openai', model: '' },
  };
  const project = { project_id: 'demo', title: '示例项目' };
  http.mockImplementation(async (url, init) => {
    if (url === '/api/studio/bootstrap') return ok({ project_id: project.project_id, ui_state: {}, recent: [] });
    if (url === '/api/projects') return ok({ projects: [project] });
    if (url === '/api/llm/providers') return ok({ providers: configured ? [provider] : [] });
    if (url === '/api/llm/config') return ok(llm_status);
    if (url === '/api/agent/jobs') return ok({ jobs: [] });
    if (url === '/api/settings/global') return ok({ settings: { default_permission_mode: 'strict' } });
    if (url === '/api/projects/demo/files/tree') return ok({ nodes: [], roots: [] });
    if (url === '/api/projects/demo/sessions') {
      if (init?.method !== 'POST') return ok({ sessions });
      const created = { ...blank, ...JSON.parse(String(init.body)), session_id: 'created', title: '本次分析' };
      sessions.push(created);
      return ok(created);
    }
    if (url.startsWith('/api/projects/demo/sessions/') && init?.method === 'PATCH') {
      const sid = url.split('/').at(-1);
      const session = sessions.find((s) => s.session_id === sid)!;
      Object.assign(session, JSON.parse(String(init.body)));
      return ok(session);
    }
    if (url.startsWith('/api/projects/demo/overview?') || url.startsWith('/api/projects/demo/documents/b1/overview?')) {
      const sid = new URL(url, 'http://studio.test').searchParams.get('session_id');
      const session = sessions.find((s) => s.session_id === sid) || blank;
      // A document-scoped overview wins even when the draft chat has no journal yet.
      const document_id = url.includes('/documents/b1/') ? board.document_id : session.document_id || '';
      return ok({
        project_id: 'demo',
        state: project,
        session,
        sessions,
        document_id,
        documents: [board],
        llm_status,
        revisions: {},
        history: {},
        change_cursor: 0,
        metadata_revision: document_id || 'none',
        relations: [],
        explore_cards: [],
        skills: [{ name: 'gap' }],
        chat_history: sid === 'new' ? [] : [{ role: 'user', content: `记录 ${sid}` }],
        page: document_id
          ? {
              version: 1,
              title: board.title,
              theme: 'exec_brief',
              template: 'monitor',
              widgets: [],
              insights: {},
              global_filters: [],
            }
          : null,
      });
    }
    if (url === '/api/projects/demo/agent/start' || url === '/api/projects/demo/documents/b1/agent/start')
      return ok({ job: { job_id: 'job1' } });
    if (url.startsWith('/api/projects/demo/agent/stream?'))
      return new Response('data: ' + JSON.stringify({ type: 'done', seq: 1, job_id: 'job1' }) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    return ok({});
  });
  render(<StudioApp />);
}

beforeEach(() => {
  http.mockReset();
  sessionStorage.clear();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('innerWidth', 1500);
  vi.stubGlobal(
    'EventSource',
    class {
      close() {}
    },
  );
});
afterEach(() => {
  cleanup();
  clearCanvas();
  vi.unstubAllGlobals();
});

test('bootstrap enters a blank chat; tree loads on demand, not on startup', async () => {
  start();
  expect(await screen.findByRole('heading', { name: '今天想完成什么？' })).toBeTruthy();
  expect(editor().value).toBe('');
  expect(urls()).toContain('/api/projects/demo/overview?session_id=new');
  expect(screen.getByTitle('切换项目').textContent).toContain('示例项目');
  expect(screen.queryByRole('complementary', { name: '资源栏' })).toBeNull();
  expect(screen.queryByRole('region', { name: '预览' })).toBeNull();
  expect(urls()).not.toContain('/api/projects/demo/files/tree');
  fireEvent.click(screen.getByTitle('展开资源栏'));
  await waitFor(() => expect(urls()).toContain('/api/projects/demo/files/tree'));
  expect(sessionWrites()).toEqual([]);
});

test('unconfigured install opens model settings and preserves the draft on return', async () => {
  start(false);
  await screen.findByPlaceholderText('和BI Harness一起工作');
  expect(picker().textContent).toContain('配置模型');
  expect(picker().textContent).not.toContain('gpt-4o-mini');
  fireEvent.change(editor(), { target: { value: '一份尚未发送的分析' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const settings = await screen.findByRole('main', { name: 'BI Harness 设置' });
  expect(within(settings).getByRole('heading', { name: '模型与服务商' })).toBeTruthy();
  fireEvent.click(within(settings).getByRole('button', { name: /返回/ }));
  await waitFor(() => expect(urls().filter((u) => u.endsWith('overview?session_id=new')).length).toBe(2));
  expect(screen.queryByRole('main', { name: 'BI Harness 设置' })).toBeNull();
  expect(editor().value).toBe('一份尚未发送的分析');
  expect(sessionWrites()).toEqual([]);
  expect(urls()).not.toContain('/api/projects/demo/agent/start');
});

test('new chat model selection stays local until the first message, then uses the real session for start and stream', async () => {
  start();
  await screen.findByPlaceholderText('和BI Harness一起工作');
  fireEvent.click(screen.getByTitle('在 示例项目 中新建聊天'));
  await waitFor(() => expect(urls().filter((u) => u.endsWith('overview?session_id=new')).length).toBe(2));
  expect(picker().textContent).toContain('alpha · Demo API');
  fireEvent.click(picker());
  const list = within(screen.getByRole('dialog', { name: '模型与思考强度' }));
  fireEvent.click(list.getByRole('button', { name: 'beta · Demo API' }));
  fireEvent.click(list.getByRole('button', { name: /思考强度/ }));
  const effortMenu = within(list.getByRole('menu', { name: '选择思考强度' }));
  fireEvent.click(effortMenu.getByRole('menuitemradio', { name: '高' }));
  fireEvent.keyDown(effortMenu.getByRole('menuitemradio', { name: '高' }), { key: 'Escape' });
  expect(picker().textContent).toContain('beta · Demo API');
  expect(picker().textContent).toContain('高');
  fireEvent.change(editor(), { target: { value: '  ' } });
  fireEvent.keyDown(editor(), { key: 'Enter' });
  expect(sessionWrites()).toEqual([]);
  fireEvent.change(editor(), { target: { value: '分析订单' } });
  fireEvent.keyDown(editor(), { key: 'Enter' });
  await screen.findByText('记录 created');
  await waitFor(() => expect(urls().some((u) => u.includes('agent/stream?session_id=created&'))).toBe(true));
  expect(sessionWrites()).toHaveLength(1);
  const [url, init] = sessionWrites()[0];
  expect(url).toBe('/api/projects/demo/sessions');
  expect(JSON.parse(String(init?.body))).toMatchObject({ planner: 'synthetic::beta', effort: 'high', document_id: '' });
  const launch = http.mock.calls.find(([url]) => url === '/api/projects/demo/agent/start');
  expect(JSON.parse(String(launch?.[1]?.body))).toMatchObject({
    session_id: 'created',
    message: '分析订单',
    effort: 'high',
  });
  expect(editor().value).toBe('');
});

test('closing preview keeps binding and changing sessions restores just their own board', async () => {
  start();
  fireEvent.click(await screen.findByTitle('销售分析'));
  await screen.findByText('记录 sales');
  expect(screen.getByTitle('切换绑定看板').textContent).toContain('销售看板');
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  fireEvent.click(screen.getByTitle('展开预览'));
  expect(screen.getByRole('region', { name: '预览' })).toBeTruthy();
  fireEvent.click(screen.getByTitle('关闭预览'));
  expect(screen.queryByRole('region', { name: '预览' })).toBeNull();
  expect(screen.getByTitle('切换绑定看板').textContent).toContain('销售看板');
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  fireEvent.click(screen.getByTitle('口径笔记'));
  await screen.findByText('记录 notes');
  expect(screen.queryByTitle('切换绑定看板')).toBeNull();
  expect(useCanvas.getState().documentId).toBe('');
  expect(useCanvas.getState().page).toBeNull();
  fireEvent.click(screen.getByTitle('销售分析'));
  await screen.findByText('记录 sales');
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  expect(sessionWrites()).toEqual([]);
});

test.each(['notes', 'new'])('MCP document_open reveals the board without replacing the %s draft', async (sid) => {
  let publish: (project_id: string, session_id: string) => void;
  vi.stubGlobal(
    'EventSource',
    class {
      onmessage?: (event: { data: string }) => void;
      constructor(url: string) {
        if (url === `/api/events?project_id=demo&session_id=${sid}`) {
          publish = (project_id, session_id) => {
            const payload = { project_id, session_id, document_id: board.document_id };
            this.onmessage?.({ data: JSON.stringify({ type: 'document_open', payload }) });
          };
        }
      }
      close() {}
    },
  );
  start();
  await screen.findByPlaceholderText('和BI Harness一起工作');
  if (sid !== 'new') {
    fireEvent.click(screen.getByTitle('口径笔记'));
    await screen.findByText('记录 notes');
  }
  const draft = '请对比实际收入和预算';
  fireEvent.change(editor(), { target: { value: draft } });
  await act(async () => {
    publish('other', sid);
    publish('demo', 'sales');
  });
  expect(sessionWrites()).toEqual([]);
  expect(screen.queryByRole('region', { name: '预览' })).toBeNull();
  await act(async () => publish('demo', sid));
  const preview = await screen.findByRole('region', { name: '预览' });
  expect(within(preview).getByText('Test board preview')).toBeTruthy();
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  expect(editor().value).toBe(draft);
  fireEvent.click(screen.getByTitle('关闭预览'));
  await act(async () => publish('demo', sid));
  await screen.findByRole('region', { name: '预览' });
  expect(editor().value).toBe(draft);
  expect(sessionStorage.getItem(`bih:draft:demo:${sid}`)).toBe(draft);
  if (sid === 'new') {
    expect(sessionWrites()).toEqual([]);
    fireEvent.keyDown(editor(), { key: 'Enter' });
    await screen.findByText('记录 created');
    const launch = http.mock.calls.find(([url]) => url === '/api/projects/demo/documents/b1/agent/start');
    expect(JSON.parse(String(launch?.[1]?.body))).toMatchObject({ session_id: 'created', message: draft });
  }
  expect(sessionWrites()).toHaveLength(1);
  const [url, init] = sessionWrites()[0];
  expect(url).toBe('/api/projects/demo/sessions' + (sid === 'new' ? '' : '/notes'));
  expect(init?.method).toBe(sid === 'new' ? 'POST' : 'PATCH');
  expect(JSON.parse(String(init?.body))).toMatchObject({ document_id: board.document_id });
});

test('archiving the active session returns to empty chat; restoring it keeps its binding', async () => {
  start();
  fireEvent.click(await screen.findByTitle('销售分析'));
  await screen.findByText('记录 sales');
  fireEvent.click(screen.getByTitle('销售分析 的操作'));
  fireEvent.click(screen.getByRole('button', { name: '归档' }));
  await screen.findByRole('heading', { name: '今天想完成什么？' });
  expect(useCanvas.getState().documentId).toBe('');
  expect(screen.queryByTitle('销售分析')).toBeNull();
  fireEvent.click(screen.getByTitle('已归档的聊天'));
  fireEvent.click(screen.getByTitle('销售分析 的操作'));
  fireEvent.click(screen.getByRole('button', { name: '恢复聊天' }));
  await waitFor(() => expect(screen.queryByTitle('销售分析')).toBeNull());
  fireEvent.click(screen.getByTitle('返回聊天'));
  fireEvent.click(await screen.findByTitle('销售分析'));
  await screen.findByText('记录 sales');
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  expect(sessionWrites().map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ['/api/projects/demo/sessions/sales', { archived: true }],
    ['/api/projects/demo/sessions/sales', { archived: false }],
  ]);
});
