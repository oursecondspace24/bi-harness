// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { apiFetch, confirmAction } from '../platform/bridge';
import type { AgentJobSummary, PublicLLMStatus } from '../types';
import { clearCanvas } from './canvasStore';
import { StreamingChatPanel } from './StreamingChatPanel';
import type { Session } from './Harness';

vi.mock('../platform/bridge', async (original) => ({
  ...(await original<typeof import('../platform/bridge')>()),
  apiFetch: vi.fn(),
  confirmAction: vi.fn(async () => true),
}));
const http = vi.mocked(apiFetch);
const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const session: Session = {
  session_id: 'sid',
  planner: 'p::main',
  archived: false,
  pinned: false,
  title: 'Demo',
  effort: 'medium',
};
const options = {
  session,
  projectId: 'pid',
  activeJob: null,
  chatHistory: [],
  contextUsage: null,
  permissionMode: 'strict' as const,
  llmStatus: null,
  availableModels: [
    { id: 'p::main', label: 'Primary / Alpha', efforts: ['low', 'medium', 'high'] },
    { id: 'p::alt', label: 'Primary / Beta', efforts: ['low'] },
  ],
  onChangePermissionMode: vi.fn(),
  onQuickSwitchModel: vi.fn(),
  onOpenLlmSettings: vi.fn(),
  onLiveCanvasRefresh: vi.fn(),
  onTurnFinished: vi.fn(),
  onSession: vi.fn(),
};
beforeEach(() => {
  http.mockReset();
  vi.clearAllMocks();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  clearCanvas();
});

test('a single model selector exposes supported thinking levels and resets after model change', async () => {
  render(<StreamingChatPanel {...options} />);
  const trigger = screen.getByRole('button', { name: '切换模型与思考强度' });
  expect(trigger.textContent).toContain('Alpha · Primary');
  fireEvent.click(trigger);
  const choices = within(screen.getByRole('dialog', { name: '模型与思考强度' }));
  fireEvent.click(choices.getByRole('button', { name: /思考强度/ }));
  const effortMenu = within(choices.getByRole('menu', { name: '选择思考强度' }));
  expect(effortMenu.queryByRole('menuitemradio', { name: '极高' })).toBeNull();
  fireEvent.click(effortMenu.getByRole('menuitemradio', { name: '高' }));
  expect(options.onSession).toHaveBeenCalledWith({ effort: 'high' });
  fireEvent.click(choices.getByRole('button', { name: 'Beta · Primary' }));
  expect(options.onSession).toHaveBeenCalledWith({ planner: 'p::alt', effort: 'default' });
  expect(choices.queryByText('执行')).toBeNull();
  expect(choices.queryByText('子任务')).toBeNull();
});

test('slash suggestions are anchored, filter local skills and mark command origin', async () => {
  render(
    <StreamingChatPanel
      {...options}
      skills={[{ name: 'sales-check', title: '本地销售检查', scope: 'user' }]}
    />,
  );
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: '/sale' } });
  const menu = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(menu).getByText('/sales-check')).toBeTruthy();
  expect(within(menu).getByText('本地')).toBeTruthy();
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(editor.value).toBe('/sales-check ');

  fireEvent.change(editor, { target: { value: '/pla' } });
  const builtins = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(builtins).getByText('/plan')).toBeTruthy();
  expect(within(builtins).getByText('内置')).toBeTruthy();

});

test('leading-only shortcuts are suggested only when the slash token starts the prompt', () => {
  render(
    <StreamingChatPanel {...options} skills={[{ name: 'sales-check', title: '销售检查', scope: 'user' }]} />,
  );
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  const inlineText = '先比较结果 /';
  fireEvent.change(editor, { target: { value: inlineText } });
  editor.setSelectionRange(inlineText.length, inlineText.length);
  fireEvent.select(editor);
  const inline = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(inline).getByText('/plan')).toBeTruthy();
  for (const command of ['/models', '/skills', '/tasks', '/btw', '/compact', '/sales-check'])
    expect(within(inline).queryByText(command)).toBeNull();

  fireEvent.change(editor, { target: { value: '/' } });
  editor.setSelectionRange(1, 1);
  fireEvent.select(editor);
  const leading = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(leading).getByText('/models')).toBeTruthy();
  expect(within(leading).getByText('/btw')).toBeTruthy();
  expect(within(leading).getByText('/sales-check')).toBeTruthy();
});

test('slash commands can be inserted after prompt text and Backspace removes the whole token', () => {
  render(<StreamingChatPanel {...options} />);
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  const before = '请先比较两个数据集 /pla';
  fireEvent.change(editor, { target: { value: before } });
  editor.setSelectionRange(before.length, before.length);
  fireEvent.select(editor);

  const menu = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(editor.value).toBe('请先比较两个数据集 /plan ');
  expect(screen.getByRole('button', { name: /指令.*\/plan/ })).toBeTruthy();

  editor.setSelectionRange(editor.value.length, editor.value.length);
  fireEvent.select(editor);
  fireEvent.keyDown(editor, { key: 'Backspace' });
  expect(editor.value).toBe('请先比较两个数据集 ');
  expect(screen.queryByRole('button', { name: /指令.*\/plan/ })).toBeNull();
});

test('/grill-me opens a modal and its cancel button releases the waiting agent', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const jobId = 'job-grill';
  const event = (payload: Record<string, unknown>) => `data: ${JSON.stringify(payload)}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      value.enqueue(
        new TextEncoder().encode(
          event({
            type: 'grill_question',
            prompt_id: 'prompt-1',
            question: '采用哪一种时间口径？',
            options: ['自然日', '工作日'],
            job_id: jobId,
            seq: 1,
          }),
        ),
      );
    },
  });
  http.mockImplementation(async (url) => {
    if (String(url).includes('/agent/stream?')) return new Response(stream);
    return ok({ ok: true });
  });
  const activeJob = {
    job_id: jobId,
    project_id: 'pid',
    session_id: 'sid',
    project_title: 'Demo',
    status: 'waiting_user',
    command_mode: 'grill',
    user_message: '/grill-me',
    started_at: 'now',
    step_index: 1,
    max_turns: 12,
    event_count: 1,
  } as AgentJobSummary;
  render(<StreamingChatPanel {...options} activeJob={activeJob} />);
  const dialog = await screen.findByRole('dialog', { name: '/grill-me · 需求确认' });
  expect(within(dialog).getByText('采用哪一种时间口径？')).toBeTruthy();
  fireEvent.click(within(dialog).getByText('工作日'));
  fireEvent.click(within(dialog).getByText('取消本轮'));
  await waitFor(() => expect(http).toHaveBeenCalledWith(
    '/api/projects/pid/agent/answer?session_id=sid',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ prompt_id: 'prompt-1', answer: { cancelled: true, text: '用户取消了需求确认。' } }),
    }),
  ));
  expect(screen.queryByRole('dialog', { name: '/grill-me · 需求确认' })).toBeNull();
  controller.enqueue(new TextEncoder().encode(event({ type: 'cancelled', job_id: jobId, seq: 2 })));
  controller.close();
});

test('a draft /btw sends the chosen model and effort without persisting a session', async () => {
  const first = vi.fn(async () => 'created');
  render(<StreamingChatPanel {...options} onFirstSend={first} session={{ ...session, session_id: 'new' }} />);
  http.mockResolvedValueOnce(ok({ answer: 'side reply' }));
  const editor = screen.getByPlaceholderText('和BI Harness一起工作');
  fireEvent.change(editor, { target: { value: '/btw hello' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('side reply');
  expect(http.mock.calls[0][0]).toBe('/api/projects/pid/chat/btw?session_id=new');
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
    question: 'hello',
    planner: 'p::main',
    effort: 'medium',
  });
  expect(first).not.toHaveBeenCalled();
});

test.each(['/plan', '/grill-me', '/goal'])(
  'mode command %s is queued as a separate turn while another job is streaming',
  async (command) => {
    http.mockImplementation(async (url) => {
      if (url.startsWith('/api/projects/pid/agent/stream?')) return new Promise<Response>(() => {});
      if (url === '/api/projects/pid/sessions/sid/queue') return ok({ id: 'queued' });
      if (url === '/api/projects/pid/sessions/sid/steer') return ok({ ok: true });
      throw new Error(`Unexpected request: ${url}`);
    });
    render(
      <StreamingChatPanel
        {...options}
        activeJob={{
          job_id: 'running-job',
          project_id: 'pid',
          project_title: 'Demo',
          session_id: 'sid',
          status: 'running',
          command_mode: 'normal',
          user_message: '当前任务',
          started_at: '2026-12-16T00:00:00Z',
          step_index: 1,
          max_turns: null,
          event_count: 1,
        }}
      />,
    );
    await screen.findByRole('button', { name: '停止生成' });
    const editor = screen.getByPlaceholderText('和BI Harness一起工作');
    const message = `请继续 ${command} 完成这个目标`;
    fireEvent.change(editor, { target: { value: message } });
    fireEvent.click(screen.getByRole('button', { name: '引导' }));

    await waitFor(() =>
      expect(http.mock.calls.some(([url]) => url === '/api/projects/pid/sessions/sid/queue')).toBe(true),
    );
    expect(http.mock.calls.some(([url]) => url === '/api/projects/pid/sessions/sid/steer')).toBe(false);
    const queued = http.mock.calls.find(([url]) => url === '/api/projects/pid/sessions/sid/queue');
    expect(JSON.parse(String(queued?.[1]?.body))).toMatchObject({ message });
  },
);

test('first submit uses real session, preserves references on launch failure and lists installed skills', async () => {
  const first = vi.fn(async () => 'created');
  render(
    <StreamingChatPanel
      {...options}
      session={{ ...session, session_id: 'new' }}
      onFirstSend={first}
      skills={[{ name: 'sales-check', title: '自定义检查' }]}
    />,
  );
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: '/sale' } });
  expect(screen.getByText('自定义检查')).toBeTruthy();
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(editor.value).toBe('/sales-check ');
  http.mockResolvedValueOnce(ok({ paths: [{ kind: 'dir', name: 'orders', path: '@data/orders' }] }));
  fireEvent.change(editor, { target: { value: '/sales-check @orders' } });
  fireEvent.click(await screen.findByText('orders'));
  expect(first).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(ok({ message: '任务未启动' }, 400));
  fireEvent.keyDown(editor, { key: 'Enter' });
  await screen.findByText('任务未启动');
  expect(first).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toMatchObject({
    file_refs: ['@data/orders'],
    effort: 'medium',
    session_id: 'created',
    message: '/sales-check',
  });
  expect(screen.getByLabelText('移除引用 @data/orders')).toBeTruthy();
  expect(editor.value).toBe('/sales-check ');
});

test('withdrawing a pending message restores file references and retains typed text', async () => {
  render(<StreamingChatPanel {...options} queued={[{ id: 'q', message: 'later' }]} />);
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: 'first' } });
  http.mockResolvedValueOnce(ok({ file_refs: ['a.md', '@docs'] }));
  fireEvent.click(screen.getByText('撤回'));
  await waitFor(() => expect(editor.value).toBe('first\nlater'));
  expect(screen.getByLabelText('移除引用 a.md')).toBeTruthy();
  expect(screen.getByLabelText('移除引用 @docs')).toBeTruthy();
  expect(http).toHaveBeenCalledTimes(1);
});

test('a settings barrier delays dispatch; submitted context uses the saved model and board', async () => {
  let release!: () => void;
  const gate = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const view = render(<StreamingChatPanel {...options} onBeforeSend={gate} skills={[{ name: 'gap' }]} />);
  fireEvent.click(screen.getByText('对比差异'));
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  expect(editor.value).toBe('/gap ');
  fireEvent.change(editor, { target: { value: '/gap A B' } });
  fireEvent.keyDown(editor, { key: 'Enter' });
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(gate).toHaveBeenCalledTimes(1);
  expect(http).not.toHaveBeenCalled();
  view.rerender(
    <StreamingChatPanel
      {...options}
      onBeforeSend={gate}
      documentId="chosen"
      session={{ ...session, effort: 'high' }}
    />,
  );
  http.mockResolvedValueOnce(ok({ message: 'demo' }, 400));
  release();
  await screen.findByText('demo');
  expect(http.mock.calls[0][0]).toBe('/api/projects/pid/documents/chosen/agent/start');
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toMatchObject({ effort: 'high' });
});

test('withdrawal in flight survives session switch and requires confirmation on changed context', async () => {
  const q = { id: 'q1', message: 'queued' };
  let done!: (r: Response) => void;
  http.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        done = resolve;
      }),
  );
  const view = render(<StreamingChatPanel key="first" {...options} queued={[q]} />);
  const editor = () => screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor(), { target: { value: 'draft' } });
  const withdraw = screen.getByText('撤回');
  fireEvent.click(withdraw);
  fireEvent.click(withdraw);
  expect(http).toHaveBeenCalledTimes(1);
  view.rerender(<StreamingChatPanel key="second" {...options} session={{ ...session, session_id: 'other' }} />);
  fireEvent.change(editor(), { target: { value: 'elsewhere' } });
  done(
    ok({
      ...q,
      file_refs: ['@data/a'],
      permission: 'full',
      document_id: 'before',
      options: { planner: 'old::model', effort: 'high' },
      target_widget_id: 'demo',
    }),
  );
  await waitFor(() => expect(sessionStorage.getItem('bih:draft:pid:sid')).toBe('draft\nqueued'));
  expect(editor().value).toBe('elsewhere');
  expect(screen.queryByText(/已撤回/)).toBeNull();
  view.rerender(<StreamingChatPanel key="first" {...options} documentId="after" />);
  expect(editor().value).toBe('draft\nqueued');
  expect(screen.getByLabelText('移除引用 @data/a')).toBeTruthy();
  expect(screen.getByText(/已撤回.*看板.*权限.*主模型/)).toBeTruthy();
  vi.mocked(confirmAction).mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1));
  expect(http).toHaveBeenCalledTimes(1);
  expect(editor().value).toBe('draft\nqueued');
  http.mockResolvedValueOnce(ok({ message: 'failed' }, 400));
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('failed');
  expect(http.mock.calls[1][0]).toBe('/api/projects/pid/documents/after/agent/start');
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toMatchObject({
    permission_mode: 'strict',
    effort: 'medium',
    file_refs: ['@data/a'],
  });
});

const unconfigured = {
  ...options,
  availableModels: [],
  session: { ...session, session_id: 'new', planner: '' },
  llmStatus: { configured: false } as PublicLLMStatus,
};
test.each(['hello', '/compact', '/btw query'])(
  'unconfigured %s keeps the draft and opens model settings before creating a session',
  async (text) => {
    const create = vi.fn(async () => 'sid');
    render(<StreamingChatPanel {...unconfigured} onFirstSend={create} />);
    expect(screen.getByText(/尚未配置模型/)).toBeTruthy();
    const input = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(unconfigured.onOpenLlmSettings).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(input.value).toBe(text);
  },
);

test('local commands remain available when unconfigured, configured providers override outdated status', async () => {
  const view = render(<StreamingChatPanel {...unconfigured} skills={[{ name: 'gap' }]} />);
  const editor = screen.getByPlaceholderText('和BI Harness一起工作');
  fireEvent.change(editor, { target: { value: '/skills' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(unconfigured.onOpenLlmSettings).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /上下文窗口/ }));
  expect(unconfigured.onOpenLlmSettings).toHaveBeenCalledTimes(1);
  expect(http).not.toHaveBeenCalled();
  view.rerender(<StreamingChatPanel {...options} llmStatus={unconfigured.llmStatus} />);
  http.mockResolvedValueOnce(ok({ message: 'started' }, 400));
  fireEvent.change(editor, { target: { value: 'hello' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('started');
  expect(http).toHaveBeenCalledTimes(1);
  expect(options.onOpenLlmSettings).toHaveBeenCalledTimes(1);
});
