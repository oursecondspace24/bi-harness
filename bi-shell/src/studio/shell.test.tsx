// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EditorView } from 'codemirror';
import {
  apiFetch,
  confirmAppExitNative,
  getConnectionSync,
  reportDirty,
  subscribeNativeEvents,
} from '../platform/bridge';
import { clearCanvas, useCanvas } from './canvasStore';
import type { Session } from './Harness';
import { StudioApp } from './StudioApp';
import {
  findComposerContent,
  getComposerContent,
  getComposerText,
  installCodeMirrorPolyfills,
  pressComposerKey,
  setComposerText,
} from './composerTestUtils';

installCodeMirrorPolyfills();

// The shell loads real board, settings and editor chunks on first use. Allow for
// cold transforms on busy builders, while still waiting on the actual UI state.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 15000 });

// Exercise the real project navigation, settings, composer, picker, canvas store and shell.
// No native process, API server or actual workstation files are required.
vi.mock('../platform/bridge', async (original) => ({
  ...(await original<typeof import('../platform/bridge')>()),
  apiFetch: vi.fn(),
  apiUrl: (path: string) => path,
  getConnectionSync: vi.fn(),
  startNativeFolderWatch: vi.fn(),
  unwatchFolders: vi.fn(),
  reportDirty: vi.fn(),
  confirmAppExitNative: vi.fn(),
  subscribeNativeEvents: vi.fn(async () => () => {}),
}));
vi.mock('./StudioCanvas', () => ({ StudioCanvas: () => <div>Test board preview</div> }));
const http = vi.mocked(apiFetch);
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const connection = { baseUrl: '', token: '', initialFolder: null, isTauri: false };
function startNative(initialFolder: string | null = null) {
  vi.mocked(getConnectionSync).mockReturnValue({ ...connection, initialFolder, isTauri: true });
  start();
}
async function requestClose(quit: boolean, files: string[] = []) {
  const handlers = vi.mocked(subscribeNativeEvents).mock.calls.at(-1)![0];
  await act(async () => {
    handlers.onCloseRequested!({ quit, files });
  });
}
function intercept(route: string, reply: () => Promise<Response>) {
  const previous = http.getMockImplementation()!;
  http.mockImplementation((url, init) => (url === route ? reply() : previous(url, init)));
}
const picker = () => screen.getByRole('button', { name: '切换模型与思考强度' });
const urls = () => http.mock.calls.map(([url]) => url);
const sessionWrites = () =>
  http.mock.calls.filter(([url, init]) => url.includes('/sessions') && ['POST', 'PATCH'].includes(init?.method || ''));
const board = { document_id: 'b1', path: 'sales.bihx', title: '销售看板', datasets: [], revision: 'rev', dirty: false };
const board2 = { document_id: 'b2', path: 'profit.bihx', title: '利润看板', datasets: [], revision: 'rev2', dirty: false };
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

function start(configured = true, extraProjects: Array<{ project_id: string; title: string }> = []) {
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
  let allProjects = [project, ...extraProjects];
  const documents = () => [board, board2];
  const globalSettings: Record<string, unknown> = {
    default_permission_mode: 'strict',
    default_planner: '',
    default_effort: 'default',
  };
  http.mockImplementation(async (url, init) => {
    if (url.startsWith('/api/studio/bootstrap'))
      return ok({ project_id: project.project_id, ui_state: {}, recent: [] });
    if (url === '/api/documents/open') {
      const body = JSON.parse(String(init?.body || '{}'));
      const doc = body.path?.includes('profit') ? board2 : board;
      return ok({ project_id: project.project_id, document_id: doc.document_id });
    }
    if (url === '/api/projects/demo/documents') return ok({ documents: documents() });
    if (url === '/api/projects') return ok({ projects: allProjects });
    if (url.startsWith('/api/projects/') && init?.method === 'DELETE') {
      const delId = url.split('/').at(-1);
      allProjects = allProjects.filter((p) => p.project_id !== delId);
      return ok({ status: 'ok', removed: true });
    }
    if (url === '/api/llm/providers') return ok({ providers: configured ? [provider] : [] });
    if (url === '/api/llm/config') return ok(llm_status);
    if (url === '/api/agent/jobs') return ok({ jobs: [], running: [] });
    if (url === '/api/settings/global') {
      if (init?.method === 'POST') Object.assign(globalSettings, JSON.parse(String(init.body || '{}')));
      return ok({ settings: globalSettings });
    }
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
    if (/^\/api\/projects\/demo\/(documents\/b[12]\/)?overview\?/.test(url)) {
      const sid = new URL(url, 'http://studio.test').searchParams.get('session_id');
      const session = sessions.find((s) => s.session_id === sid) || {
        ...blank,
        planner: String(globalSettings.default_planner || ''),
        effort: String(globalSettings.default_effort || 'default'),
      };
      // A document-scoped overview wins even when the draft chat has no journal yet.
      const document_id = url.match(/\/documents\/(b[12])\//)?.[1] || session.document_id || '';
      const activeBoard = documents().find((d) => d.document_id === document_id) || board;
      const perm = session.permission_mode || (globalSettings.default_permission_mode as string) || 'strict';
      return ok({
        project_id: 'demo',
        state: project,
        session,
        sessions,
        permission: perm,
        permission_source: session.permission_mode ? 'session' : 'global',
        default_planner: globalSettings.default_planner,
        default_effort: globalSettings.default_effort,
        document_id,
        documents: documents(),
        llm_status,
        revisions: {},
        history: {},
        change_cursor: 0,
        metadata_revision: document_id || 'none',
        memory: { project_id: 'demo', manual_notes: '', memory_md: '', calibers: [], notes: [] },
        relations: [],
        explore_cards: [],
        skills: [{ name: 'gap' }],
        chat_history: sid === 'new' ? [] : [{ role: 'user', content: `记录 ${sid}` }],
        page: document_id
          ? {
              version: 1,
              title: activeBoard.title,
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
  vi.clearAllMocks();
  vi.mocked(getConnectionSync).mockReturnValue(connection);
  http.mockReset();
  sessionStorage.clear();
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => {
      store.set(k, v);
    }),
    removeItem: (k: string) => store.delete(k),
  });
  vi.stubGlobal('innerWidth', 1500);
  vi.stubGlobal(
    'EventSource',
    class {
      close() {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  clearCanvas();
  vi.unstubAllGlobals();
});

test('bootstrap enters a blank chat; tree loads on demand, not on startup', async () => {
  start();
  expect(await screen.findByRole('heading', { name: '今天想完成什么？' })).toBeTruthy();
  expect(getComposerText()).toBe('');
  expect(urls()).toContain('/api/projects/demo/overview?session_id=new');
  expect(screen.getByTitle('切换项目').textContent).toContain('示例项目');
  expect(screen.queryByRole('complementary', { name: '资源栏' })).toBeNull();
  expect(screen.queryByRole('region', { name: '工作区' })).toBeNull();
  expect(urls()).not.toContain('/api/projects/demo/files/tree');
  expect(urls()).not.toContain('/api/studio/standalone');
  fireEvent.click(screen.getByTitle('展开资源栏'));
  await waitFor(() => expect(urls()).toContain('/api/projects/demo/files/tree'));
  expect(sessionWrites()).toEqual([]);
});

test('a native BIHX launch opens the exact path in unified workbench tab, without creating a session', async () => {
  const path = '/Users/示例/销售 & 预算/收入差异 #1+2.BIHX';
  startNative(path);
  await screen.findByText('Test board preview');
  expect(urls()).toContain('/api/studio/bootstrap?explicit=true');
  const opened = http.mock.calls.filter(([url]) => url === '/api/documents/open');
  expect(opened).toHaveLength(1);
  expect(JSON.parse(String(opened[0][1]?.body))).toEqual({ path });
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  expect(screen.getByRole('tab', { name: /销售看板/ })).toBeTruthy();
  expect(sessionWrites()).toEqual([]);
});

test('unified workbench opens .bihx and Markdown files side-by-side, defaults .md to preview, and supports @ reference', async () => {
  start();
  await findComposerContent();
  intercept('/api/projects/demo/files/tree', async () =>
    ok({
      nodes: [
        { name: 'sales.bihx', path: 'sales.bihx', kind: 'bihx', ext: '.bihx' },
        { name: 'profit.bihx', path: 'profit.bihx', kind: 'bihx', ext: '.bihx' },
        { name: 'README.md', path: 'README.md', kind: 'markdown', ext: '.md' },
      ],
      roots: [],
    }),
  );
  intercept('/api/projects/demo/files/read?path=README.md', async () =>
    ok({ revision: 'v1', content: '# 业务口径\n**核心指标** 说明' }),
  );
  fireEvent.click(screen.getByTitle('展开资源栏'));
  // Open first .bihx board
  fireEvent.click(await screen.findByTitle('sales.bihx'));
  await screen.findByText('Test board preview');
  expect(screen.getByRole('tab', { name: /销售看板/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByTitle('保存看板 (Ctrl/⌘+S)')).toBeTruthy();

  // Open second .bihx board -> both .bihx tabs coexist!
  fireEvent.click(screen.getByTitle('profit.bihx'));
  await waitFor(() => expect(screen.getByRole('tab', { name: /利润看板/ }).getAttribute('aria-selected')).toBe('true'));
  expect(screen.getByRole('tab', { name: /销售看板/ })).toBeTruthy();

  // Open Markdown file -> opens in Preview mode by default, hides .bihx Save button, supports Source toggle & @ reference
  fireEvent.click(screen.getByTitle('README.md'));
  await screen.findByRole('heading', { name: '业务口径' });
  expect(screen.queryByTitle('保存看板 (Ctrl/⌘+S)')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '源码' }));
  await waitFor(() => expect(document.querySelector('.ide-cm-host .cm-content')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '@ 引用到对话' }));
  await waitFor(() => expect(getComposerText()).toContain('@README.md'));
  expect(screen.getByLabelText('移除引用 README.md')).toBeTruthy();

  // Switching back to 销售看板 tab restores .bihx actions & binds canvas
  fireEvent.click(screen.getByRole('tab', { name: /销售看板/ }));
  await waitFor(() => expect(useCanvas.getState().documentId).toBe('b1'));
  expect(screen.getByTitle('保存看板 (Ctrl/⌘+S)')).toBeTruthy();

  // Closing all tabs closes the right workbench cleanly
  fireEvent.click(screen.getByRole('button', { name: '关闭 销售看板' }));
  fireEvent.click(screen.getByRole('button', { name: '关闭 利润看板' }));
  fireEvent.click(screen.getByRole('button', { name: '关闭 README.md' }));
  expect(screen.queryByRole('region', { name: '工作区' })).toBeNull();
});

test('model, effort and approval preferences persist across new chats and session switching does not remount composer', async () => {
  start();
  const initialComposer = await findComposerContent();
  // Select model beta + high effort + auto_write permission
  fireEvent.click(picker());
  const list = within(screen.getByRole('dialog', { name: '模型与思考强度' }));
  fireEvent.click(list.getByRole('button', { name: 'beta · Demo API' }));
  fireEvent.click(screen.getByTitle('切换思考强度'));
  fireEvent.click(within(screen.getByRole('menu', { name: '选择思考强度' })).getByRole('menuitemradio', { name: '高 (high)' }));
  fireEvent.click(screen.getByTitle('权限档位'));
  const permMenu = screen.getByText('审批规则（自动记住） · 当前来自全局').parentElement!;
  fireEvent.click(within(permMenu).getByRole('button', { name: /自动编辑项目文件/ }));

  await waitFor(() => {
    const writes = http.mock.calls.filter(([url, init]) => url === '/api/settings/global' && init?.method === 'POST');
    expect(writes.length).toBeGreaterThanOrEqual(2);
  });

  // Switch to historical session -> composer DOM element stays mounted (zero flicker!)
  fireEvent.click(screen.getByTitle('口径笔记'));
  await screen.findByText('记录 notes');
  expect(getComposerContent()).toBe(initialComposer);

  // Switch back to a brand new chat -> inherits persisted model, effort and approval mode!
  fireEvent.click(screen.getByTitle('在 示例项目 中新建聊天'));
  await screen.findByRole('heading', { name: '今天想完成什么？' });
  expect(getComposerContent()).toBe(initialComposer);
  expect(picker().textContent).toContain('beta · Demo API');
  expect(picker().textContent).toContain('高');
  expect(screen.getByTitle('权限档位').textContent).toContain('自动');
});

test('project can be removed from sidebar without deleting local files', async () => {
  start(true, [{ project_id: 'other', title: '备用项目' }]);
  await findComposerContent();
  const nav = within(screen.getByRole('navigation', { name: '项目和会话' }));
  const removeBtn = nav.getByRole('button', { name: '移除项目 备用项目' });
  fireEvent.click(removeBtn);
  const dialog = within(await screen.findByRole('dialog', { name: '从侧边栏移除项目？' }));
  expect(dialog.getByText(/不会删除您电脑上的本地文件夹/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '移除项目' }));
  await waitFor(() =>
    expect(http).toHaveBeenCalledWith('/api/projects/other', expect.objectContaining({ method: 'DELETE' })),
  );
  await waitFor(() => expect(nav.queryByRole('button', { name: '移除项目 备用项目' })).toBeNull());
});

test('closing just one native window flushes the inspector without stopping or checking global tasks', async () => {
  startNative();
  await findComposerContent();
  const count = urls().filter((url) => url === '/api/agent/jobs').length;
  const field = render(
    <div className="inspector">
      <input aria-label="编辑属性" onBlur={() => useCanvas.setState({ busy: 1 })} />
    </div>,
  );
  field.getByLabelText('编辑属性').focus();
  await requestClose(false);
  expect(useCanvas.getState().busy).toBe(1);
  expect(confirmAppExitNative).not.toHaveBeenCalled();
  expect(reportDirty).toHaveBeenLastCalledWith(expect.arrayContaining([expect.stringContaining('看板')]));
  await act(async () => {
    useCanvas.setState({ busy: 0 });
  });
  expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(false, []);
  expect(urls().filter((url) => url === '/api/agent/jobs')).toHaveLength(count);
});

test('quit rechecks live jobs, includes other windows and only quits after explicit confirmation', async () => {
  startNative();
  await findComposerContent();
  const files = ['window-2 · 年度汇总.sql'];
  intercept('/api/agent/jobs', async () =>
    ok({ jobs: [], running: [{ project_title: '等待审批的项目', status: 'waiting_approval' }] }),
  );
  await requestClose(true, files);
  const dialog = within(screen.getByRole('dialog', { name: '确认退出 BI Harness Studio？' }));
  expect(dialog.getByText(/等待审批的项目/).textContent).toContain(files[0]);
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  expect(confirmAppExitNative).not.toHaveBeenCalled();
  await requestClose(true, files);
  fireEvent.click(dialog.getByRole('button', { name: '放弃并退出' }));
  expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(true, files);
});

test('a failed job check is a risk, not an empty job list; a fresh retry can exit cleanly', async () => {
  startNative();
  await findComposerContent();
  intercept('/api/agent/jobs', async () => new Response(null, { status: 503 }));
  await requestClose(true);
  const dialog = within(screen.getByRole('dialog', { name: '确认退出 BI Harness Studio？' }));
  expect(dialog.getByText(/无法确认后台任务/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  expect(confirmAppExitNative).not.toHaveBeenCalled();
  intercept('/api/agent/jobs', async () => ok({ jobs: [], running: [] }));
  await requestClose(true);
  expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(true, []);
});

test('a late job response cannot close the app after the timeout warning was cancelled', async () => {
  startNative();
  await findComposerContent();
  vi.useFakeTimers();
  let finish!: (response: Response) => void;
  intercept('/api/agent/jobs', () => new Promise((resolve) => (finish = resolve)));
  await requestClose(true);
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  const dialog = within(screen.getByRole('dialog', { name: '确认退出 BI Harness Studio？' }));
  expect(dialog.getByText(/超时/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '取消' }));
  await act(async () => finish(ok({ jobs: [], running: [] })));
  expect(confirmAppExitNative).not.toHaveBeenCalled();
});

test.each([true, false])('window close waits for a BIHX save (success=%s)', async (success) => {
  startNative('/tmp/销售看板.bihx');
  const button = await screen.findByTitle('保存看板 (Ctrl/⌘+S)');
  let finish!: (response: Response) => void;
  const route = '/api/projects/demo/documents/b1/save';
  intercept(route, () => new Promise((resolve) => (finish = resolve)));
  fireEvent.click(button);
  await waitFor(() => expect(urls()).toContain(route));
  await requestClose(false);
  expect(confirmAppExitNative).not.toHaveBeenCalled();
  await act(async () => finish(success ? ok(board) : new Response(null, { status: 500 })));
  if (!success) {
    expect(confirmAppExitNative).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole('dialog', { name: '关闭这个窗口？' }));
    expect(dialog.getByText(/保存/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '放弃并关闭' }));
  }
  expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(false, []);
});

test('an unfinished Save As dialog is protected; a submitted Save As is awaited', async () => {
  startNative('/tmp/销售看板.bihx');
  const preview = within(await screen.findByRole('region', { name: '工作区' }));
  fireEvent.keyDown(preview.getByTitle('保存看板 (Ctrl/⌘+S)'), { key: 's', metaKey: true, shiftKey: true });
  const saveAs = within(await screen.findByRole('dialog', { name: '另存为 BIHX' }));
  await requestClose(false);
  const warning = within(screen.getByRole('dialog', { name: '关闭这个窗口？' }));
  expect(warning.getByText(/另存看板/)).toBeTruthy();
  fireEvent.click(warning.getByRole('button', { name: '取消' }));
  let finish!: (response: Response) => void;
  intercept('/api/projects/demo/documents/b1/save', () => new Promise((resolve) => (finish = resolve)));
  fireEvent.click(saveAs.getByRole('button', { name: '保存文件' }));
  await requestClose(false);
  expect(confirmAppExitNative).not.toHaveBeenCalled();
  await act(async () => finish(ok({ ...board, path: 'sales 副本.bihx' })));
  expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(false, []);
});

test.each([true, false])(
  'closing waits for file writes and protects only subsequent edits (edited=%s)',
  async (edited) => {
    startNative();
    await findComposerContent();
    const file = { path: 'summary.sql', name: 'summary.sql', kind: 'code', ext: '.sql' };
    intercept('/api/projects/demo/files/tree', async () => ok({ nodes: [file] }));
    intercept('/api/projects/demo/files/read?path=summary.sql', async () => ok({ revision: 'v1', content: '' }));
    let finish!: (response: Response) => void;
    intercept('/api/projects/demo/files/write', () => new Promise((resolve) => (finish = resolve)));
    fireEvent.click(screen.getByTitle('展开资源栏'));
    fireEvent.click(await screen.findByTitle('summary.sql'));
    await waitFor(() => expect(document.querySelector('.ide-cm-host .cm-content')).not.toBeNull());
    const cm = EditorView.findFromDOM(document.querySelector<HTMLElement>('.ide-cm-host .cm-content')!)!;
    act(() => cm.dispatch({ changes: { from: 0, insert: 'SELECT 1' } }));
    await requestClose(false);
    const warning = within(screen.getByRole('dialog', { name: '关闭这个窗口？' }));
    expect(warning.getByText(/summary\.sql/)).toBeTruthy();
    fireEvent.click(warning.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: /保存 \(/ }));
    if (edited) act(() => cm.dispatch({ changes: { from: 0, insert: '-- ' } }));
    await requestClose(false);
    expect(confirmAppExitNative).not.toHaveBeenCalled();
    await act(async () => finish(ok({ revision: 'v2' })));
    if (edited) {
      expect(confirmAppExitNative).not.toHaveBeenCalled();
      expect(screen.getByText('已保存上一版本，仍有更改')).toBeTruthy();
      expect(screen.getByRole('dialog', { name: '关闭这个窗口？' }).textContent).toContain(file.path);
    } else expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(false, []);
  },
);

test('closing waits for project memory to finish saving', async () => {
  startNative('/tmp/销售看板.bihx');
  fireEvent.click(await screen.findByTitle('工作区操作'));
  fireEvent.click(screen.getByRole('button', { name: '记忆与口径' }));
  fireEvent.change(await screen.findByLabelText('指标名称'), { target: { value: '销售收入' } });
  let finish!: (response: Response) => void;
  intercept('/api/projects/demo/memory/calibers', () => new Promise((resolve) => (finish = resolve)));
  fireEvent.click(screen.getByText('保存口径'));
  await requestClose(false);
  expect(confirmAppExitNative).not.toHaveBeenCalled();
  await act(async () => finish(ok({ status: 'ok' })));
  expect(confirmAppExitNative).toHaveBeenCalledExactlyOnceWith(false, []);
});

test('unconfigured install opens model settings and preserves the draft on return', async () => {
  start(false);
  await findComposerContent();
  expect(picker().textContent).toContain('配置模型');
  expect(picker().textContent).not.toContain('gpt-4o-mini');
  setComposerText('一份尚未发送的分析');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const settings = await screen.findByRole('main', { name: 'BI Harness 设置' });
  expect(within(settings).getByRole('heading', { name: '模型与服务商' })).toBeTruthy();
  fireEvent.click(within(settings).getByRole('button', { name: /返回/ }));
  await waitFor(() => expect(urls().filter((u) => u.endsWith('overview?session_id=new')).length).toBe(2));
  expect(screen.queryByRole('main', { name: 'BI Harness 设置' })).toBeNull();
  expect(getComposerText()).toBe('一份尚未发送的分析');
  expect(sessionWrites()).toEqual([]);
  expect(urls()).not.toContain('/api/projects/demo/agent/start');
});

test('new chat model selection stays local until the first message, then uses the real session for start and stream', async () => {
  start();
  await findComposerContent();
  fireEvent.click(screen.getByTitle('在 示例项目 中新建聊天'));
  await waitFor(() => expect(urls().filter((u) => u.endsWith('overview?session_id=new')).length).toBe(2));
  expect(picker().textContent).toContain('alpha · Demo API');
  fireEvent.click(picker());
  const list = within(screen.getByRole('dialog', { name: '模型与思考强度' }));
  fireEvent.click(list.getByRole('button', { name: 'beta · Demo API' }));
  expect(screen.queryByRole('dialog', { name: '模型与思考强度' })).toBeNull();
  fireEvent.click(screen.getByTitle('切换思考强度'));
  const effortMenu = within(screen.getByRole('menu', { name: '选择思考强度' }));
  fireEvent.click(effortMenu.getByRole('menuitemradio', { name: '高 (high)' }));
  expect(screen.queryByRole('menu', { name: '选择思考强度' })).toBeNull();
  expect(picker().textContent).toContain('beta · Demo API');
  expect(picker().textContent).toContain('高');
  setComposerText('  ');
  pressComposerKey('Enter');
  expect(sessionWrites()).toEqual([]);
  setComposerText('分析订单');
  pressComposerKey('Enter');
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
  expect(getComposerText()).toBe('');
});

test('closing preview keeps binding and changing sessions restores just their own board', async () => {
  start();
  fireEvent.click(await screen.findByTitle('销售分析'));
  await screen.findByText('记录 sales');
  expect(screen.getByTitle('切换绑定看板').textContent).toContain('销售看板');
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  fireEvent.click(screen.getByTitle('展开预览'));
  expect(screen.getByRole('region', { name: '工作区' })).toBeTruthy();
  fireEvent.click(screen.getByTitle('关闭工作区'));
  expect(screen.queryByRole('region', { name: '工作区' })).toBeNull();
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
  await findComposerContent();
  if (sid !== 'new') {
    fireEvent.click(screen.getByTitle('口径笔记'));
    await screen.findByText('记录 notes');
  }
  const draft = '请对比实际收入和预算';
  setComposerText(draft);
  await act(async () => {
    publish('other', sid);
    publish('demo', 'sales');
  });
  expect(sessionWrites()).toEqual([]);
  expect(screen.queryByRole('region', { name: '工作区' })).toBeNull();
  await act(async () => publish('demo', sid));
  const preview = await screen.findByRole('region', { name: '工作区' });
  expect(within(preview).getByText('Test board preview')).toBeTruthy();
  expect(useCanvas.getState().documentId).toBe(board.document_id);
  expect(getComposerText()).toBe(draft);
  fireEvent.click(screen.getByTitle('关闭工作区'));
  await act(async () => publish('demo', sid));
  await screen.findByRole('region', { name: '工作区' });
  expect(getComposerText()).toBe(draft);
  expect(sessionStorage.getItem(`bih:draft:demo:${sid}`)).toBe(draft);
  if (sid === 'new') {
    expect(sessionWrites()).toEqual([]);
    pressComposerKey('Enter');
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

test('keyboard search filters project sessions and Escape restores the list and focus', async () => {
  start();
  await screen.findByTitle('销售分析');
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const field = screen.getByRole('textbox', { name: '搜索项目与聊天' });
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: '销售' } });
  expect(screen.queryByTitle('口径笔记')).toBeNull();
  expect(screen.getByTitle('销售分析')).toBeTruthy();
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(screen.getByTitle('口径笔记')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByTitle('搜索项目与聊天'));
});

test('a failed first turn retains references under the created session and releases the new draft', async () => {
  sessionStorage.setItem('bih:draft:demo:new', '@orders.csv');
  sessionStorage.setItem('bih:draft:demo:new:refs', JSON.stringify(['orders.csv']));
  start();
  intercept('/api/projects/demo/agent/start', async () => ok({ error: 'failed', message: '启动失败' }));
  await findComposerContent();
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('启动失败');
  expect(sessionStorage.getItem('bih:draft:demo:new')).toBeNull();
  expect(sessionStorage.getItem('bih:draft:demo:created')).toBe('@orders.csv');
  expect(screen.getByLabelText('移除引用 orders.csv')).toBeTruthy();
});

test('renaming a different session does not change the approval mode of the current composer', async () => {
  start();
  await findComposerContent();
  expect(screen.getByTitle('权限档位').textContent).toContain('请求审批');
  intercept('/api/projects/demo/sessions/sales', async () =>
    ok({ ...blank, session_id: 'sales', title: '年度销售', permission_mode: 'full' }),
  );
  fireEvent.click(screen.getByTitle('销售分析 的操作'));
  fireEvent.click(screen.getByRole('button', { name: '重命名' }));
  const dialog = within(await screen.findByRole('dialog', { name: '重命名聊天' }));
  fireEvent.change(dialog.getByLabelText('聊天名称'), { target: { value: '年度销售' } });
  fireEvent.click(dialog.getByRole('button', { name: '保存' }));
  await screen.findByTitle('年度销售');
  expect(screen.getByTitle('权限档位').textContent).toContain('请求审批');
});

test('a board selection cannot discard a concurrent queue refresh for the same chat', async () => {
  let refresh!: () => void;
  vi.stubGlobal(
    'EventSource',
    class {
      onmessage?: (event: { data: string }) => void;
      constructor(url: string) {
        if (url.endsWith('session_id=sales')) {
          const data = JSON.stringify({ type: 'session_changed', payload: { project_id: 'demo' } });
          refresh = () => this.onmessage?.({ data });
        }
      }
      close() {}
    },
  );
  start();
  fireEvent.click(await screen.findByTitle('销售分析'));
  await screen.findByText('记录 sales');
  const original = http.getMockImplementation()!;
  const selection = '/api/projects/demo/documents/b2/overview?session_id=sales';
  const overview = '/api/projects/demo/overview?session_id=sales';
  let finishSelection!: () => void;
  intercept(selection, async () => {
    const snapshot = await original(selection);
    await new Promise<void>((resolve) => {
      finishSelection = resolve;
    });
    return snapshot;
  });
  intercept(overview, async () => {
    const snapshot = await (await original(overview)).json();
    return ok({ ...snapshot, queued: [{ id: 'q1', message: '对比区域' }] });
  });

  fireEvent.click(screen.getByTitle('切换绑定看板'));
  fireEvent.click(screen.getByTitle('profit.bihx'));
  await waitFor(() => expect(finishSelection).toBeDefined());
  await act(async () => refresh());
  await screen.findByText('排队 · 对比区域');
  await act(async () => finishSelection());
  await screen.findByRole('region', { name: '工作区' });
  expect(screen.getByTitle('切换绑定看板').textContent).toContain('利润看板');
  expect(await screen.findByText('排队 · 对比区域')).toBeTruthy();
});
