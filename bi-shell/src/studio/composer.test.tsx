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
const runningJob: AgentJobSummary = {
  job_id: 'running-job',
  project_id: 'pid',
  project_title: 'Demo',
  session_id: 'sid',
  document_id: 'board-a',
  status: 'running',
  command_mode: 'normal',
  user_message: '当前任务',
  started_at: '2026-12-16T00:00:00Z',
  step_index: 1,
  max_turns: null,
  event_count: 1,
};
const sessionPath = '/api/projects/pid/sessions/sid';
function mockRunningSession() {
  http.mockImplementation(async (url) => {
    if (url.startsWith('/api/projects/pid/agent/stream?')) return new Promise<Response>(() => {});
    if (url === `${sessionPath}/queue`) return ok({ id: 'queued' });
    if (url === `${sessionPath}/steer`) return ok({ ok: true });
    throw new Error(`Unexpected request: ${url}`);
  });
}
function mockJobStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  http.mockResolvedValueOnce(new Response(stream));
  let seq = 0;
  return (type: string, payload: object = {}) => {
    const event = { type, job_id: runningJob.job_id, seq: ++seq, ...payload };
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    if (type === 'done' || type === 'cancelled') controller.close();
  };
}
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
  vi.unstubAllGlobals();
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

const windowModels = [
  { ...options.availableModels[0], contextWindow: 80_000, contextWindowConfigured: false },
  { ...options.availableModels[1], contextWindow: 160_000, contextWindowConfigured: true },
];
const mainUsage = {
  model_ref: 'p::main',
  used_tokens: 40_000,
  max_tokens: 80_000,
  max_tokens_source: 'estimate' as const,
  usage_pct: 50,
  auto_compact_threshold: 75,
  message_count: 3,
};
const contextRing = () => screen.getByRole('button', { name: /上下文窗口/ });

test.each(['new', 'sid'])('switching models in %s updates capacity and usage without a new overview', (sid) => {
  const props = { ...options, availableModels: windowModels, session: { ...session, session_id: sid } };
  const view = render(<StreamingChatPanel {...props} />);
  expect(contextRing().textContent).toContain('80k');
  expect(contextRing().getAttribute('aria-label')).toContain('使用量尚未计算');
  view.rerender(<StreamingChatPanel {...props} contextUsage={mainUsage} />);
  expect(contextRing().textContent).toContain('50%');
  expect(contextRing().title).toContain('窗口容量按模型名称估算');
  fireEvent.click(screen.getByRole('button', { name: '切换模型与思考强度' }));
  fireEvent.click(screen.getByRole('button', { name: 'Beta · Primary' }));
  expect(options.onSession).toHaveBeenCalledWith({ planner: 'p::alt', effort: 'default' });
  const switched = { ...props, session: { ...props.session, planner: 'p::alt' } };
  view.rerender(<StreamingChatPanel {...switched} contextUsage={mainUsage} />);
  expect(contextRing().textContent).toBe('25% · 40k/160k');
  expect(contextRing().title).toContain('窗口容量为手动配置');
  // An overview for a blank chat still reports the default model.
  view.rerender(
    <StreamingChatPanel {...switched} contextUsage={{ ...mainUsage, used_tokens: 64_000, usage_pct: 80 }} />,
  );
  expect(contextRing().textContent).toBe('40% · 64k/160k');
  expect(http).not.toHaveBeenCalled();
});

test('provider-advertised capacity is distinct from a user override or a name estimate', () => {
  const availableModels = [
    { ...windowModels[0], contextWindowAdvertised: true },
    { ...windowModels[1], contextWindowConfigured: false, contextWindowAdvertised: true },
  ];
  const props = { ...options, availableModels, contextUsage: { ...mainUsage, max_tokens_source: 'provider' as const } };
  const view = render(<StreamingChatPanel {...props} />);
  expect(contextRing().title).toContain('窗口容量由服务商提供');
  view.rerender(<StreamingChatPanel {...props} session={{ ...session, planner: 'p::alt' }} />);
  expect(contextRing().title).toContain('窗口容量由服务商提供');
  expect(contextRing().textContent).toBe('25% · 40k/160k');
});

test('changing the next model does not replace the live context estimate for a running job', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  const emit = (ev: object) =>
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ job_id: runningJob.job_id, ...ev })}\n\n`));
  http.mockResolvedValueOnce(new Response(stream));
  const props = { ...options, availableModels: windowModels, activeJob: runningJob };
  const view = render(<StreamingChatPanel {...props} contextUsage={mainUsage} />);
  emit({ type: 'context_usage', seq: 1, usage: { ...mainUsage, used_tokens: 8_000, usage_pct: 10 } });
  await waitFor(() => expect(contextRing().textContent).toContain('10%'));
  view.rerender(
    <StreamingChatPanel
      {...props}
      session={{ ...session, planner: 'p::alt' }}
      contextUsage={{ ...mainUsage, model_ref: 'p::alt', max_tokens: 160_000, usage_pct: 25 }}
    />,
  );
  expect(contextRing().textContent).toContain('10%');
  expect(contextRing().textContent).toContain('80k');
  emit({ type: 'done', seq: 2 });
  controller.close();
  await waitFor(() => expect(contextRing().textContent).toContain('/160k'));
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

test.each(['请先比较两个数据集 /pla', '请先比较两个数据集/pla'])(
  'slash commands can be inserted after prompt text (%s) and Backspace removes the whole token',
  (before) => {
    render(<StreamingChatPanel {...options} />);
    const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: before } });
    editor.setSelectionRange(before.length, before.length);
    fireEvent.select(editor);

    const menu = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
    expect(within(menu).getByText('/plan')).toBeTruthy();
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.value).toBe('请先比较两个数据集 /plan ');
    expect(screen.getByRole('button', { name: /指令.*\/plan/ })).toBeTruthy();

    editor.setSelectionRange(editor.value.length, editor.value.length);
    fireEvent.select(editor);
    fireEvent.keyDown(editor, { key: 'Backspace' });
    expect(editor.value).toBe('请先比较两个数据集 ');
    expect(screen.queryByRole('button', { name: /指令.*\/plan/ })).toBeNull();
  },
);

test.each(['/tmp/数据/pla', 'https://示例/pla'])('slash inside a path or URL (%s) does not open commands', (text) => {
  render(<StreamingChatPanel {...options} />);
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: text } });
  editor.setSelectionRange(text.length, text.length);
  fireEvent.select(editor);
  expect(screen.queryByRole('listbox', { name: 'Harness 快捷指令' })).toBeNull();
});

test.each([true, false])('/plan shows verification items before approval or revision (approved=%s)', async (approved) => {
  const emit = mockJobStream();
  http.mockResolvedValueOnce(ok({ ok: true }));
  const activeJob = { ...runningJob, command_mode: 'plan', status: 'waiting_user' as const };
  render(<StreamingChatPanel {...options} activeJob={activeJob} />);
  emit('plan_approval', {
    prompt_id: 'plan-1',
    title: '核对收入差异',
    steps: ['按月汇总实际收入', '与预算对比'],
    affected_files: ['收入差异.bihx'],
    verification_items: ['检查重复月份', '核对总额与明细一致'],
  });
  const plan = within(await screen.findByRole('region', { name: '实施计划' }));
  expect(plan.getByText('涉及文件：收入差异.bihx')).toBeTruthy();
  expect(plan.getByRole('list', { name: '实施步骤' }).children).toHaveLength(2);
  const checks = within(plan.getByRole('list', { name: '验证项' }));
  expect(checks.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['检查重复月份', '核对总额与明细一致']);
  fireEvent.change(plan.getByLabelText('计划反馈'), { target: { value: '  只看本年  ' } });
  fireEvent.click(plan.getByRole('button', { name: approved ? '批准并执行' : '调整计划' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '实施计划' })).toBeNull());
  expect(http).toHaveBeenLastCalledWith(
    '/api/projects/pid/agent/answer?session_id=sid',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ prompt_id: 'plan-1', answer: { approved, note: '只看本年' } }),
    }),
  );
  emit('done');
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
});

test('/goal shows live progress and notes, then keeps a single checklist with its saved turn', async () => {
  const emit = mockJobStream();
  const first = { id: 'one', title: '检查粒度', status: 'in_progress' as const, note: '对齐月份' };
  const activeJob = { ...runningJob, command_mode: 'goal', goal_checklist: [first] };
  const view = render(<StreamingChatPanel {...options} activeJob={activeJob} />);
  const live = await screen.findByRole('group', { name: '当前任务清单' });
  expect(live.hasAttribute('open')).toBe(true);
  expect(within(live).getByText('对齐月份')).toBeTruthy();
  const items = [
    { ...first, status: 'done' as const, note: '月份无重复' },
    { id: 'two', title: '核对总额', status: 'pending' as const },
  ];
  emit('goal_checklist', { items });
  await within(live).findByText('1/2 已完成');
  expect(within(live).getByText('月份无重复')).toBeTruthy();
  expect(within(live).queryByText('对齐月份')).toBeNull();
  expect(within(live).getByLabelText('待开始')).toBeTruthy();

  const history = [{ job_id: activeJob.job_id, role: 'assistant', content: '等待预算数据', goal_checklist: items }];
  view.rerender(<StreamingChatPanel {...options} activeJob={activeJob} chatHistory={history} />);
  expect(screen.queryByRole('group', { name: '当前任务清单' })).toBeNull();
  expect(screen.getAllByText('/goal 自主任务清单')).toHaveLength(1);
  emit('done');
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
  view.rerender(<StreamingChatPanel key="reopened" {...options} chatHistory={history} />);
  const saved = screen.getByRole('group', { name: '历史任务清单' });
  expect(saved.hasAttribute('open')).toBe(false);
  fireEvent.click(within(saved).getByText('/goal 自主任务清单'));
  expect(saved.hasAttribute('open')).toBe(true);
  expect(within(saved).getByText('月份无重复')).toBeTruthy();
  expect(within(saved).getByText('核对总额')).toBeTruthy();
});

test('/grill-me ignores empty shortcuts and its cancel button releases the waiting agent', async () => {
  const emit = mockJobStream();
  http.mockResolvedValueOnce(ok({ ok: true }));
  const activeJob = { ...runningJob, command_mode: 'grill', status: 'waiting_user' as const };
  render(<StreamingChatPanel {...options} activeJob={activeJob} />);
  emit('grill_question', { prompt_id: 'prompt-1', question: '采用哪一种时间口径？', options: ['自然日', '工作日'] });
  const dialog = await screen.findByRole('dialog', { name: '/grill-me · 需求确认' });
  expect(within(dialog).getByText('采用哪一种时间口径？')).toBeTruthy();
  const answer = within(dialog).getByRole('textbox');
  fireEvent.change(answer, { target: { value: '  ' } });
  fireEvent.keyDown(answer, { key: 'Enter', metaKey: true });
  fireEvent.keyDown(answer, { key: 'Enter', ctrlKey: true });
  expect(http).toHaveBeenCalledTimes(1);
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
  emit('cancelled');
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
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

test('server queue mode wins over local settings; Cmd/Alt+Enter steer only the running board for one send', async () => {
  vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'bih:default-send-mode' ? 'steer' : null) });
  mockRunningSession();
  const props = { ...options, activeJob: runningJob, defaultSendMode: 'queue' as const };
  const view = render(<StreamingChatPanel {...props} documentId="board-a" />);
  await screen.findByRole('button', { name: '停止生成' });
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  async function send(message: string, modifiers: KeyboardEventInit = {}) {
    fireEvent.change(editor, { target: { value: message } });
    expect(screen.getByRole('button', { name: '排队' })).toBeTruthy();
    fireEvent.keyDown(editor, { key: 'Enter', ...modifiers });
    await waitFor(() => expect(editor.value).toBe(''));
  }

  await send('先排队');
  view.rerender(<StreamingChatPanel {...props} documentId="board-b" />);
  await send('当前任务只看工作日', { metaKey: true });
  await send('当前任务以人民币统计', { altKey: true });
  expect(screen.getByText(/已引导当前任务/)).toBeTruthy();
  await send('新看板的任务');
  expect(screen.getByText('已加入队列。')).toBeTruthy();
  expect(screen.queryByText(/已引导当前任务/)).toBeNull();
  const sends = http.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([url, init]) => {
      const { message, document_id } = JSON.parse(String(init?.body));
      return [url, message, document_id];
    });
  expect(sends).toEqual([
    [`${sessionPath}/queue`, '先排队', 'board-a'],
    [`${sessionPath}/steer`, '当前任务只看工作日', 'board-a'],
    [`${sessionPath}/steer`, '当前任务以人民币统计', 'board-a'],
    [`${sessionPath}/queue`, '新看板的任务', 'board-b'],
  ]);
  expect(options.onTurnFinished).toHaveBeenCalledTimes(4);

  view.rerender(<StreamingChatPanel {...props} defaultSendMode="steer" documentId="board-b" />);
  fireEvent.change(editor, { target: { value: '设置已更新' } });
  expect(screen.getByRole('button', { name: '引导' })).toBeTruthy();
});

test.each(['/plan', '/grill-me', '/goal'])(
  'mode command %s is queued as a separate turn while another job is streaming',
  async (command) => {
    mockRunningSession();
    render(<StreamingChatPanel {...options} activeJob={runningJob} />);
    await screen.findByRole('button', { name: '停止生成' });
    const editor = screen.getByPlaceholderText('和BI Harness一起工作');
    const message = `请继续 ${command}${command === '/goal' ? '，' : ' '}完成这个目标`;
    fireEvent.change(editor, { target: { value: message } });
    fireEvent.click(screen.getByRole('button', { name: '引导' }));

    await screen.findByText(`包含 ${command} 指令，已加入队列；该指令会作为独立任务执行。`);
    expect(http.mock.calls.some(([url]) => url === `${sessionPath}/steer`)).toBe(false);
    const queued = http.mock.calls.find(([url]) => url === `${sessionPath}/queue`);
    expect(JSON.parse(String(queued?.[1]?.body))).toMatchObject({ message });
  },
);

test('Enter after Chinese prose and @ waits for a file selection, without blocking email addresses', async () => {
  http.mockImplementation(async (url) => {
    if (url.startsWith('/api/projects/pid/mentions?'))
      return ok({ paths: [{ kind: 'file', name: '订单.csv', path: 'data/订单.csv' }] });
    if (url === '/api/projects/pid/agent/start') return ok({ message: '模拟未启动' }, 400);
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<StreamingChatPanel {...options} />);
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: '请分析@订单' } });
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(screen.getByText(/请从 @ 列表选择文件或目录/)).toBeTruthy();
  expect(editor.value).toBe('请分析@订单');
  await screen.findByRole('option', { name: /订单\.csv/ });
  expect(http.mock.calls.some(([url]) => url.endsWith('/agent/start'))).toBe(false);
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(editor.value).toBe('请分析');
  expect(screen.getByLabelText('移除引用 data/订单.csv')).toBeTruthy();
  const message = '请分析，联系人 analyst@example.test';
  fireEvent.change(editor, { target: { value: message } });
  fireEvent.keyDown(editor, { key: 'Enter' });
  await screen.findByText('模拟未启动');
  const sent = http.mock.calls.find(([url]) => url.endsWith('/agent/start'));
  expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ message, file_refs: ['data/订单.csv'] });
});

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

test('direct send during a running job shows the server priority notice and the message remains withdrawable', async () => {
  mockRunningSession();
  const q = { id: 'q1', message: '接着看华东' };
  render(<StreamingChatPanel {...options} activeJob={runningJob} queued={[q]} />);
  await screen.findByRole('button', { name: '停止生成' });
  const notice = '当前任务结束后优先发送';
  http.mockResolvedValueOnce(ok({ queued: true, queue_id: q.id, notice }));
  fireEvent.click(screen.getByRole('button', { name: '直接发送' }));
  await screen.findByText(notice);
  expect(http).toHaveBeenLastCalledWith(
    `${sessionPath}/queue/q1/send-now`,
    expect.objectContaining({ method: 'POST', body: '{}' }),
  );
  expect(options.onTurnFinished).toHaveBeenCalledTimes(1);
  http.mockResolvedValueOnce(ok(q));
  fireEvent.click(screen.getByRole('button', { name: '撤回' }));
  await screen.findByDisplayValue(q.message);
  expect(http).toHaveBeenLastCalledWith(`${sessionPath}/queue/q1`, expect.objectContaining({ method: 'DELETE' }));
});

test('direct send blocks duplicate sends and withdrawal, then removes only the dispatched row without awaiting refresh', async () => {
  let complete!: (response: Response) => void;
  http.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const queued = [
    { id: 'later', message: '保持排队' },
    { id: 'now', message: '立即分析', paused: true },
  ];
  render(<StreamingChatPanel {...options} queued={queued} />);
  const editor = screen.getByPlaceholderText('和BI Harness一起工作') as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: '未发送的草稿' } });
  const row = within(screen.getByText('已暂停 · 立即分析').parentElement!);
  const send = row.getByRole('button', { name: '直接发送' });
  const withdraw = row.getByRole('button', { name: '撤回' });
  fireEvent.click(send);
  expect(row.getByRole('button', { name: '发送中…' }).hasAttribute('disabled')).toBe(true);
  expect(withdraw.hasAttribute('disabled')).toBe(true);
  fireEvent.click(send);
  fireEvent.click(withdraw);
  expect(http).toHaveBeenCalledTimes(1);
  expect(http).toHaveBeenCalledWith(`${sessionPath}/queue/now/send-now`, expect.objectContaining({ method: 'POST' }));
  complete(ok({ queued: false }));
  await screen.findByText('已直接发送，任务已启动。');
  expect(screen.queryByText(/立即分析/)).toBeNull();
  expect(screen.getByText('排队 · 保持排队')).toBeTruthy();
  expect(editor.value).toBe('未发送的草稿');
  expect(options.onTurnFinished).toHaveBeenCalledTimes(1);
});

test('a failed direct send leaves the paused message available for retry or withdrawal', async () => {
  http.mockResolvedValueOnce(ok({ message: '源看板不可用' }, 409));
  render(<StreamingChatPanel {...options} queued={[{ id: 'q', message: '重算收入', paused: true }]} />);
  fireEvent.click(screen.getByRole('button', { name: '直接发送' }));
  await screen.findByText(/直接发送失败：.*源看板不可用/);
  expect(screen.getByText('已暂停 · 重算收入')).toBeTruthy();
  expect(screen.getByRole('button', { name: '撤回' }).hasAttribute('disabled')).toBe(false);
  expect(options.onTurnFinished).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(ok({ queued: true }));
  fireEvent.click(screen.getByRole('button', { name: '直接发送' }));
  await screen.findByText('当前任务结束后优先发送。');
  expect(screen.queryByText(/直接发送失败/)).toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
  expect(options.onTurnFinished).toHaveBeenCalledTimes(1);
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
  const sendNow = screen.getByRole('button', { name: '直接发送' });
  expect(sendNow.hasAttribute('disabled')).toBe(true);
  fireEvent.click(sendNow);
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
