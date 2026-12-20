// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { apiFetch, confirmAction } from '../platform/bridge';
import type { AgentJobSummary, PublicLLMStatus } from '../types';
import { clearCanvas, setCanvas } from './canvasStore';
import { StreamingChatPanel } from './StreamingChatPanel';
import type { Session } from './Harness';
import {
  getComposerContent,
  getComposerText,
  installCodeMirrorPolyfills,
  pressComposerKey,
  queryComposerContent,
  setComposerSelection,
  setComposerText,
} from './composerTestUtils';

installCodeMirrorPolyfills();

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
  expect(effortMenu.queryByRole('menuitemradio', { name: /极高/ })).toBeNull();
  fireEvent.click(effortMenu.getByRole('menuitemradio', { name: '高 (high)' }));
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
  expect(contextRing().textContent).toBe('');
  expect(contextRing().title).toContain('80,000 tokens');
  expect(contextRing().getAttribute('aria-label')).toContain('使用量尚未计算');
  view.rerender(<StreamingChatPanel {...props} contextUsage={mainUsage} />);
  expect(contextRing().title).toContain('50%');
  expect(contextRing().title).toContain('窗口容量按模型名称估算');
  fireEvent.click(screen.getByRole('button', { name: '切换模型与思考强度' }));
  fireEvent.click(screen.getByRole('button', { name: 'Beta · Primary' }));
  expect(options.onSession).toHaveBeenCalledWith({ planner: 'p::alt', effort: 'default' });
  const switched = { ...props, session: { ...props.session, planner: 'p::alt' } };
  view.rerender(<StreamingChatPanel {...switched} contextUsage={mainUsage} />);
  expect(contextRing().title).toContain('25%（40,000 / 160,000 tokens）');
  expect(contextRing().title).toContain('窗口容量为手动配置');
  // An overview for a blank chat still reports the default model.
  view.rerender(
    <StreamingChatPanel {...switched} contextUsage={{ ...mainUsage, used_tokens: 64_000, usage_pct: 80 }} />,
  );
  expect(contextRing().title).toContain('40%（64,000 / 160,000 tokens）');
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
  expect(contextRing().title).toContain('25%（40,000 / 160,000 tokens）');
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
  await waitFor(() => expect(contextRing().title).toContain('10%'));
  view.rerender(
    <StreamingChatPanel
      {...props}
      session={{ ...session, planner: 'p::alt' }}
      contextUsage={{ ...mainUsage, model_ref: 'p::alt', max_tokens: 160_000, usage_pct: 25 }}
    />,
  );
  expect(contextRing().title).toContain('10%');
  expect(contextRing().textContent).toBe('');
  expect(contextRing().title).toContain('80,000 tokens');
  emit({ type: 'done', seq: 2 });
  controller.close();
  await waitFor(() => expect(contextRing().title).toContain('/ 160,000 tokens'));
});

test('slash suggestions are anchored, filter local skills and mark command origin', async () => {
  render(<StreamingChatPanel {...options} skills={[{ name: 'sales-check', title: '本地销售检查', scope: 'user' }]} />);
  setComposerText('/sale');
  const menu = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(menu).getByText('/sales-check')).toBeTruthy();
  expect(within(menu).getByText('本地')).toBeTruthy();
  pressComposerKey('Enter');
  expect(getComposerText()).toBe('/sales-check ');

  setComposerText('/pla');
  const builtins = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(builtins).getByText('/plan')).toBeTruthy();
  expect(within(builtins).getByText('内置')).toBeTruthy();
});

test('leading-only shortcuts are suggested only when the slash token starts the prompt', () => {
  render(<StreamingChatPanel {...options} skills={[{ name: 'sales-check', title: '销售检查', scope: 'user' }]} />);
  const inlineText = '先比较结果 /';
  setComposerText(inlineText);
  const inline = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(inline).getByText('/plan')).toBeTruthy();
  expect(within(inline).getByText('/sales-check')).toBeTruthy();
  for (const command of ['/models', '/skills', '/tasks', '/btw', '/compact'])
    expect(within(inline).queryByText(command)).toBeNull();

  setComposerText('/');
  const leading = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  expect(within(leading).getByText('/models')).toBeTruthy();
  expect(within(leading).getByText('/btw')).toBeTruthy();
  expect(within(leading).getByText('/sales-check')).toBeTruthy();
});

test.each(['请先比较两个数据集 /pla', '请先比较两个数据集/pla'])(
  'slash commands stay in-flow after prompt text (%s), render inline badge without top chip bar, and Backspace removes the whole token',
  (before) => {
    render(<StreamingChatPanel {...options} />);
    setComposerText(before);

    const menu = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
    expect(within(menu).getByText('/plan')).toBeTruthy();
    pressComposerKey('Enter');
    expect(getComposerText()).toBe('请先比较两个数据集 /plan ');
    // Rendered inline inside CodeMirror without redundant external command chip bar
    expect(document.querySelector('.bih-command-tokens')).toBeNull();
    expect(document.querySelector('.cm-tok-slash')?.textContent).toBe('/plan');

    setComposerSelection(getComposerText().length);
    pressComposerKey('Backspace');
    expect(getComposerText()).toBe('请先比较两个数据集 ');
    expect(document.querySelector('.cm-tok-slash')).toBeNull();
  },
);

test.each([
  ['对比实际与预算/ga', 'gap'],
  ['对比实际与预算 /sales.', 'sales.v2'],
  ['对比实际与预算 /销量', '销量分析'],
])('inline skills can be selected and removed atomically: %s', (text, name) => {
  render(<StreamingChatPanel {...options} skills={[{ name, scope: name === 'gap' ? 'builtin' : 'user' }]} />);
  setComposerText(text);
  const menu = screen.getByRole('listbox', { name: 'Harness 快捷指令' });
  fireEvent.click(within(menu).getByText('/' + name));
  expect(getComposerText()).toBe(`对比实际与预算 /${name} `);
  expect(document.querySelector('.cm-tok-slash')?.textContent).toBe(`/${name}`);
  setComposerSelection(getComposerText().length);
  pressComposerKey('Backspace');
  expect(getComposerText()).toBe('对比实际与预算 ');
});

test('a skill at the caret keeps the surrounding prose and stays inline', () => {
  render(<StreamingChatPanel {...options} skills={[{ name: 'gap', scope: 'builtin' }]} />);
  const prefix = '/plan 请比较 /ga';
  setComposerText(prefix + '，按月', prefix.length);
  pressComposerKey('Tab');
  expect(getComposerText()).toBe('/plan 请比较 /gap，按月');
  const slashTokens = Array.from(document.querySelectorAll('.cm-tok-slash')).map((el) => el.textContent);
  expect(slashTokens).toEqual(['/plan', '/gap']);
  // Atomic Backspace right after /gap removes /gap while preserving /plan and surrounding text
  setComposerSelection('/plan 请比较 /gap'.length);
  pressComposerKey('Backspace');
  expect(getComposerText()).toBe('/plan 请比较 ，按月');
  expect(Array.from(document.querySelectorAll('.cm-tok-slash')).map((el) => el.textContent)).toEqual(['/plan']);
});

test('completing a skill before Chinese prose does not replace the rest of the sentence', () => {
  render(<StreamingChatPanel {...options} skills={[{ name: 'gap' }]} />);
  const prefix = '先分析/ga';
  setComposerText(prefix + '再总结', prefix.length);
  pressComposerKey('Enter');
  expect(getComposerText()).toBe('先分析 /gap 再总结');
});

test.each([
  '/tmp/数据/pla',
  'https://示例/pla',
  'https://example.com?/gap',
  'C:/gap',
  '/tmp/数据/gap',
  '看 `示例 /gap',
  '```\n/plan\n/gap',
])('slash inside a path, URL or code (%s) does not open commands', (text) => {
  render(<StreamingChatPanel {...options} skills={[{ name: 'gap' }]} />);
  setComposerText(text);
  expect(screen.queryByRole('listbox', { name: 'Harness 快捷指令' })).toBeNull();
  expect(document.querySelector('.cm-tok-slash')).toBeNull();
});

test.each([true, false])(
  '/plan shows verification items before approval or revision (approved=%s)',
  async (approved) => {
    const emit = mockJobStream();
    http.mockResolvedValueOnce(ok({ ok: true }));
    const activeJob = { ...runningJob, command_mode: 'plan', status: 'waiting_user' as const };
    render(<StreamingChatPanel {...options} activeJob={activeJob} />);
    emit('tool_start', { tool: 'emit_plan' });
    emit('plan_approval', {
      prompt_id: 'plan-1',
      title: '核对收入差异',
      steps: ['按月汇总实际收入', '与预算对比'],
      affected_files: ['收入差异.bihx'],
      verification_items: ['检查重复月份', '核对总额与明细一致'],
    });
    const approval = await screen.findByRole('region', { name: '操作审批' });
    expect(approval.closest('.cdx-composer-box')).toBeTruthy();
    const plan = within(approval);
    expect(plan.getByRole('region', { name: '实施计划' })).toBeTruthy();
    expect(plan.getByText('涉及文件：收入差异.bihx')).toBeTruthy();
    expect(plan.getByRole('list', { name: '实施步骤' }).children).toHaveLength(2);
    const checks = within(plan.getByRole('list', { name: '验证项' }));
    expect(checks.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '检查重复月份',
      '核对总额与明细一致',
    ]);
    fireEvent.change(plan.getByLabelText('计划反馈'), { target: { value: '  只看本年  ' } });
    fireEvent.click(plan.getByRole('radio', { name: approved ? '批准并执行' : '调整计划' }));
    fireEvent.click(plan.getByRole('button', { name: '确认选择' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '实施计划' })).toBeNull());
    expect(http).toHaveBeenLastCalledWith(
      '/api/projects/pid/agent/answer?session_id=sid',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ prompt_id: 'plan-1', answer: { approved, note: '只看本年' } }),
      }),
    );
    emit('user_prompt_resolved', {
      prompt_id: 'plan-1',
      kind: 'plan_approval',
      answer: { approved, note: '只看本年' },
    });
    emit('tool_result', { tool: 'emit_plan', ok: true });
    await screen.findByText(approved ? '已批准' : '要求调整');
    expect(screen.getByText('计划反馈：只看本年')).toBeTruthy();
    emit('done');
    await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
  },
);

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
  const dialog = await screen.findByRole('region', { name: '需求确认' });
  expect(dialog.closest('.cdx-composer-box')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(queryComposerContent()).toBeNull();
  expect(within(dialog).getByText('采用哪一种时间口径？')).toBeTruthy();
  const answer = within(dialog).getByRole('textbox');
  fireEvent.change(answer, { target: { value: '  ' } });
  fireEvent.keyDown(answer, { key: 'Enter', metaKey: true });
  fireEvent.keyDown(answer, { key: 'Enter', ctrlKey: true });
  expect(http).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByText('工作日'));
  fireEvent.click(within(dialog).getByText('取消本轮'));
  await waitFor(() =>
    expect(http).toHaveBeenCalledWith(
      '/api/projects/pid/agent/answer?session_id=sid',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ prompt_id: 'prompt-1', answer: { cancelled: true, text: '用户取消了需求确认。' } }),
      }),
    ),
  );
  expect(screen.queryByRole('region', { name: '需求确认' })).toBeNull();
  emit('cancelled');
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
});

test('a draft /btw sends the chosen model and effort without persisting a session', async () => {
  const first = vi.fn(async () => 'created');
  render(<StreamingChatPanel {...options} onFirstSend={first} session={{ ...session, session_id: 'new' }} />);
  http.mockResolvedValueOnce(ok({ answer: 'side reply' }));
  setComposerText('/btw hello');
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
  async function send(message: string, modifiers: KeyboardEventInit = {}) {
    setComposerText(message);
    expect(screen.getByRole('button', { name: '排队' })).toBeTruthy();
    pressComposerKey('Enter', modifiers);
    await waitFor(() => expect(getComposerText()).toBe(''));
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
  setComposerText('设置已更新');
  expect(screen.getByRole('button', { name: '引导' })).toBeTruthy();
});

test.each(['/plan', '/grill-me', '/goal', '/gap'])(
  'mode or skill command %s is queued as a separate turn while another job is streaming',
  async (command) => {
    mockRunningSession();
    render(<StreamingChatPanel {...options} activeJob={runningJob} skills={[{ name: 'gap' }]} />);
    await screen.findByRole('button', { name: '停止生成' });
    const message = `请继续 ${command}${command === '/goal' ? '，' : ' '}完成这个目标`;
    setComposerText(message);
    fireEvent.click(screen.getByRole('button', { name: '引导' }));

    await screen.findByText(`包含 ${command} 指令，已加入队列；该指令会作为独立任务执行。`);
    expect(http.mock.calls.some(([url]) => url === `${sessionPath}/steer`)).toBe(false);
    const queued = http.mock.calls.find(([url]) => url === `${sessionPath}/queue`);
    expect(JSON.parse(String(queued?.[1]?.body))).toMatchObject({ message });
  },
);

test('Enter after Chinese prose and @ waits for a file selection, keeps @file inline in flow without blocking emails', async () => {
  http.mockImplementation(async (url) => {
    if (url.startsWith('/api/projects/pid/mentions?'))
      return ok({ paths: [{ kind: 'file', name: '订单.csv', path: 'data/订单.csv' }] });
    if (url === '/api/projects/pid/agent/start') return ok({ message: '模拟未启动' }, 400);
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<StreamingChatPanel {...options} />);
  setComposerText('请分析@订单');
  pressComposerKey('Enter');
  expect(screen.getByText(/请从 @ 列表选择文件或目录/)).toBeTruthy();
  expect(getComposerText()).toBe('请分析@订单');
  await screen.findByRole('option', { name: /订单\.csv/ });
  expect(http.mock.calls.some(([url]) => url.endsWith('/agent/start'))).toBe(false);
  pressComposerKey('Enter');
  expect(getComposerText()).toBe('请分析@data/订单.csv ');
  expect(document.querySelector('.bih-ref-chips')).toBeNull();
  expect(screen.getByLabelText('移除引用 data/订单.csv')).toBeTruthy();
  const message = '请分析@data/订单.csv ，联系人 analyst@example.test';
  setComposerText(message);
  pressComposerKey('Enter');
  await screen.findByText('模拟未启动');
  const sent = http.mock.calls.find(([url]) => url.endsWith('/agent/start'));
  expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ message, file_refs: ['data/订单.csv'] });
});

test('first submit uses real session, preserves inline references on launch failure and lists installed skills', async () => {
  const first = vi.fn(async () => 'created');
  render(
    <StreamingChatPanel
      {...options}
      session={{ ...session, session_id: 'new' }}
      onFirstSend={first}
      skills={[{ name: 'sales-check', title: '自定义检查' }]}
    />,
  );
  setComposerText('/sale');
  expect(screen.getByText('自定义检查')).toBeTruthy();
  pressComposerKey('Enter');
  expect(getComposerText()).toBe('/sales-check ');
  http.mockResolvedValueOnce(ok({ paths: [{ kind: 'dir', name: 'orders', path: '@data/orders' }] }));
  setComposerText('/sales-check @orders');
  fireEvent.click(await screen.findByText('orders'));
  expect(first).not.toHaveBeenCalled();
  expect(getComposerText()).toBe('/sales-check @@data/orders ');
  http.mockResolvedValueOnce(ok({ message: '任务未启动' }, 400));
  pressComposerKey('Enter');
  await screen.findByText('任务未启动');
  expect(first).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(http.mock.calls[1][1]?.body))).toMatchObject({
    file_refs: ['@data/orders'],
    effort: 'medium',
    session_id: 'created',
    message: '/sales-check @@data/orders',
  });
  expect(screen.getByLabelText('移除引用 @data/orders')).toBeTruthy();
  expect(getComposerText()).toBe('/sales-check @@data/orders ');
});

test('withdrawing a pending message restores inline file references and retains typed text', async () => {
  render(<StreamingChatPanel {...options} queued={[{ id: 'q', message: 'later' }]} />);
  setComposerText('first');
  http.mockResolvedValueOnce(ok({ file_refs: ['a.md', '@docs'] }));
  fireEvent.click(screen.getByText('撤回'));
  await waitFor(() => expect(getComposerText()).toBe('first\n@a.md @@docs later'));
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
  await waitFor(() => expect(getComposerText()).toBe(q.message));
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
  setComposerText('未发送的草稿');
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
  expect(getComposerText()).toBe('未发送的草稿');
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
  expect(getComposerText()).toBe('/gap ');
  setComposerText('/gap A B');
  pressComposerKey('Enter');
  pressComposerKey('Enter');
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
  setComposerText('draft');
  const withdraw = screen.getByText('撤回');
  fireEvent.click(withdraw);
  fireEvent.click(withdraw);
  const sendNow = screen.getByRole('button', { name: '直接发送' });
  expect(sendNow.hasAttribute('disabled')).toBe(true);
  fireEvent.click(sendNow);
  expect(http).toHaveBeenCalledTimes(1);
  view.rerender(<StreamingChatPanel key="second" {...options} session={{ ...session, session_id: 'other' }} />);
  setComposerText('elsewhere');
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
  await waitFor(() => expect(sessionStorage.getItem('bih:draft:pid:sid')).toBe('draft\n@@data/a queued'));
  expect(getComposerText()).toBe('elsewhere');
  expect(screen.queryByText(/已撤回/)).toBeNull();
  view.rerender(<StreamingChatPanel key="first" {...options} documentId="after" />);
  expect(getComposerText()).toBe('draft\n@@data/a queued');
  expect(screen.getByLabelText('移除引用 @data/a')).toBeTruthy();
  expect(screen.getByText(/已撤回.*看板.*权限.*主模型/)).toBeTruthy();
  vi.mocked(confirmAction).mockResolvedValueOnce(false);
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1));
  expect(http).toHaveBeenCalledTimes(1);
  expect(getComposerText()).toBe('draft\n@@data/a queued');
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
    setComposerText(text);
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(unconfigured.onOpenLlmSettings).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(getComposerText()).toBe(text);
  },
);

test('local commands remain available when unconfigured, configured providers override outdated status', async () => {
  const view = render(<StreamingChatPanel {...unconfigured} skills={[{ name: 'gap' }]} />);
  setComposerText('/skills');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(unconfigured.onOpenLlmSettings).not.toHaveBeenCalled();
  fireEvent.click(contextRing());
  expect(unconfigured.onOpenLlmSettings).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('dialog', { name: '上下文窗口' })).getByText('手动压缩'));
  expect(unconfigured.onOpenLlmSettings).toHaveBeenCalledTimes(1);
  expect(http).not.toHaveBeenCalled();
  view.rerender(<StreamingChatPanel {...options} llmStatus={unconfigured.llmStatus} />);
  http.mockResolvedValueOnce(ok({ message: 'started' }, 400));
  setComposerText('hello');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('started');
  expect(http).toHaveBeenCalledTimes(1);
  expect(options.onOpenLlmSettings).toHaveBeenCalledTimes(1);
});

function activityRows(tool: string) {
  return Array.from(screen.getByLabelText('执行过程').querySelectorAll<HTMLElement>(`[data-tool="${tool}"]`));
}

test.each([true, false])(
  'a turn shows provider summaries separately, once (history first=%s)',
  async (historyFirst) => {
    const emit = mockJobStream();
    const props = { ...options, activeJob: runningJob };
    const view = render(<StreamingChatPanel {...props} />);
    expect(screen.queryByText('思考摘要')).toBeNull();
    emit('reasoning_delta', { delta: '检查' });
    emit('reasoning_delta', { delta: '数据粒度' });
    const thought = (await screen.findByText('思考摘要')).closest('details')!;
    expect(thought.open).toBe(true);
    expect(thought.textContent).toContain('检查数据粒度');
    emit('tool_start', { tool: 'terminal_run', command: 'echo month' });
    emit('tool_result', { tool: 'terminal_run', ok: true, exit_code: 0 });
    emit('assistant_delta', { delta: '按月汇总' });
    await screen.findByText('按月汇总');
    const tool_calls = [{ tool: 'terminal_run', command: 'echo month', error: false, exit_code: 0 }];
    const chatHistory = [
      {
        role: 'assistant',
        job_id: runningJob.job_id,
        reasoning_summary: '检查数据粒度',
        content: '按月汇总',
        tool_calls,
      },
    ];
    function checkSingle() {
      expect(screen.getAllByText('思考摘要')).toHaveLength(1);
      expect(screen.getAllByText('按月汇总')).toHaveLength(1);
      expect(screen.getAllByText('退出码 0')).toHaveLength(1);
    }
    if (historyFirst) view.rerender(<StreamingChatPanel {...props} chatHistory={chatHistory} />);
    await waitFor(checkSingle);
    emit('done', { assistant_message: '按月汇总', tool_calls });
    await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
    checkSingle();
    view.rerender(<StreamingChatPanel {...options} chatHistory={chatHistory} />);
    await waitFor(checkSingle);
    const saved = screen.getByText('思考摘要').closest('details')!;
    expect(saved.open).toBe(false);
    fireEvent.click(within(saved).getByText('思考摘要'));
    expect(saved.open).toBe(true);
    expect(within(saved).getByText('检查数据粒度')).toBeTruthy();
  },
);

test('a one-time gate has no session grant and stop cancels the job without granting access', async () => {
  const emit = mockJobStream();
  render(<StreamingChatPanel {...options} activeJob={runningJob} />);
  emit('tool_start', { tool: 'skill_install' });
  emit('approval_required', {
    approval: {
      approval_id: 'a2',
      tool_name: 'skill_install',
      category: 'skill_install',
      summary: '安装技能',
      diff_preview: 'sales',
    },
  });
  const panel = within(await screen.findByRole('region', { name: '操作审批' }));
  expect(panel.queryByRole('radio', { name: '本会话同类放行' })).toBeNull();
  fireEvent.click(panel.getByRole('radio', { name: '允许一次' }));
  http.mockResolvedValueOnce(ok({ ok: true }));
  fireEvent.click(panel.getByText('停止任务'));
  expect(http).toHaveBeenLastCalledWith(
    '/api/projects/pid/agent/cancel?session_id=sid&job_id=running-job',
    expect.objectContaining({ method: 'POST' }),
  );
  expect(http).toHaveBeenCalledTimes(2);
  emit('cancelled', { tool_calls: [{ tool: 'skill_install', cancelled: true, error: true }] });
  await screen.findByText('已取消');
  expect(screen.queryByRole('region', { name: '操作审批' })).toBeNull();
  expect(getComposerContent()).toBeTruthy();
});

test('two grill questions in one turn preserve the draft and pair each answer with its question live and on reload', async () => {
  const emit = mockJobStream();
  const view = render(<StreamingChatPanel {...options} activeJob={{ ...runningJob, command_mode: 'grill' }} />);
  const draft = '这段是未发送的普通消息';
  setComposerText(draft);
  const tool = 'ask_user_choice';
  const first = {
    prompt_id: 'prm_1',
    question: '分析哪些维度？',
    context_note: '可以同时展示多个维度',
    options: ['地区', '客户', '商品'],
    allow_multi: true,
  };
  const second = { prompt_id: 'prm_2', question: '按哪个周期？', options: ['每月', '每周'], allow_multi: false };
  const firstAnswer = { selected: ['地区', '商品'], custom: '仅展示前十' };
  const secondAnswer = { selected: '每周' };
  const answerUrl = '/api/projects/pid/agent/answer?session_id=sid';
  function ask(prompt: typeof second) {
    emit('tool_start', { tool, category: 'read' });
    emit('grill_question', prompt);
  }
  function resolve(prompt_id: string, answer: object) {
    emit('user_prompt_resolved', { prompt_id, kind: 'grill_question', answer });
    emit('tool_result', { tool, category: 'read', ok: true, preview: 'ok' });
  }

  ask(first);
  const panel = within(await screen.findByRole('region', { name: '需求确认' }));
  expect(panel.getByText(first.context_note)).toBeTruthy();
  expect(screen.getAllByText(first.question)).toHaveLength(1);
  expect(queryComposerContent()).toBeNull();
  for (const name of firstAnswer.selected) fireEvent.click(panel.getByRole('checkbox', { name }));
  fireEvent.change(panel.getByRole('textbox'), { target: { value: ` ${firstAnswer.custom} ` } });
  http.mockResolvedValueOnce(ok({ message: '临时不可用' }, 503));
  fireEvent.click(panel.getByText('提交并继续'));
  await screen.findByText(/提交失败.*临时不可用/);
  expect(panel.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
  expect(panel.getByDisplayValue(firstAnswer.custom)).toBeTruthy();
  expect(screen.queryByText('你的回答')).toBeNull();

  // The SSE channel can deliver an answer and the next question before the HTTP reply.
  let acknowledge!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise((resolve) => (acknowledge = resolve)));
  fireEvent.click(panel.getByText('提交并继续'));
  expect(panel.getByText('提交中…').hasAttribute('disabled')).toBe(true);
  resolve(first.prompt_id, firstAnswer);
  ask(second);
  await screen.findByText(second.question);
  acknowledge(ok({ ok: true, prompt_id: first.prompt_id }));
  const next = within(screen.getByRole('region', { name: '需求确认' }));
  const weekly = next.getByRole<HTMLInputElement>('radio', { name: '每周' });
  await waitFor(() => expect(weekly.disabled).toBe(false));
  expect(screen.queryByText(/提交失败/)).toBeNull();
  expect(weekly.checked).toBe(false);
  expect(next.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
  expect(next.getByText('提交并继续').hasAttribute('disabled')).toBe(true);
  expect(activityRows(tool)).toHaveLength(1);

  http.mockResolvedValueOnce(ok({ ok: true, prompt_id: second.prompt_id }));
  fireEvent.click(weekly);
  fireEvent.click(next.getByText('提交并继续'));
  await waitFor(() => expect(getComposerText()).toBe(draft));
  const posts = http.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    [answerUrl, { prompt_id: first.prompt_id, answer: firstAnswer }],
    [answerUrl, { prompt_id: first.prompt_id, answer: firstAnswer }],
    [answerUrl, { prompt_id: second.prompt_id, answer: secondAnswer }],
  ]);
  resolve(second.prompt_id, secondAnswer);
  function checkAnswers() {
    const rows = activityRows(tool);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText(first.question)).toBeTruthy();
    expect(within(rows[0]).getByText('地区 · 商品 · 仅展示前十')).toBeTruthy();
    expect(within(rows[1]).getByText(second.question)).toBeTruthy();
    expect(within(rows[1]).getByText('每周', { selector: '.bih-answered div' })).toBeTruthy();
    expect(screen.getAllByText('已回答')).toHaveLength(2);
  }
  await waitFor(checkAnswers);
  const calls = [
    { tool, ...first, answer: firstAnswer, error: false },
    { tool, ...second, answer: secondAnswer, error: false },
  ];
  emit('done', { status: 'ok', assistant_message: '已确认', tool_calls: calls });
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
  const history = [{ role: 'assistant', job_id: runningJob.job_id, content: '已确认', tool_calls: calls }];
  view.rerender(<StreamingChatPanel key="reopened" {...options} chatHistory={history} />);
  checkAnswers();
  expect(getComposerText()).toBe(draft);
  expect(screen.queryByRole('region', { name: '需求确认' })).toBeNull();
});

test('terminal approvals use the composer, separate permit and reject, and retain command results after refresh', async () => {
  const emit = mockJobStream();
  const view = render(<StreamingChatPanel {...options} activeJob={runningJob} />);
  const draft = '稍后对比上月数据';
  setComposerText(draft);
  const tool = 'terminal_run';
  const command = `echo ${'sales/'.repeat(50)}actual`;
  const rejected = 'echo budget';
  const feedback = '这次只看实际值';
  async function ask(approval_id: string, command: string) {
    emit('tool_start', { tool, command, category: 'exec', args_preview: JSON.stringify({ command }).slice(0, 240) });
    emit('approval_required', {
      approval: {
        approval_id,
        tool_name: tool,
        category: 'exec',
        summary: '运行终端命令（系统用户权限）',
        args: { command },
        diff_preview: command,
      },
    });
    const panel = await screen.findByRole('region', { name: '操作审批' });
    expect(panel.closest('.cdx-composer-box')).toBeTruthy();
    expect(panel.querySelector('pre')?.textContent).toBe(command);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(queryComposerContent()).toBeNull();
    expect(within(panel).getByText('确认选择').hasAttribute('disabled')).toBe(true);
    const row = within(activityRows(tool).at(-1)!);
    expect(row.getByText('待审批')).toBeTruthy();
    expect(row.getByText(command)).toBeTruthy();
    return within(panel);
  }

  const first = await ask('approval-1', command);
  fireEvent.click(first.getByRole('radio', { name: '允许一次' }));
  expect(http).toHaveBeenCalledTimes(1);
  http.mockResolvedValueOnce(ok({ ok: true }));
  fireEvent.click(first.getByText('确认选择'));
  await waitFor(() => expect(getComposerText()).toBe(draft));
  expect(http).toHaveBeenLastCalledWith(
    '/api/approvals/approval-1',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision: 'allow_once', feedback: '' }) }),
  );
  emit('approval_resolved', { approval_id: 'approval-1', decision: 'allow_once', feedback: '' });
  await screen.findByText('执行中');
  expect(screen.queryByText('成功')).toBeNull();
  const success = { tool, exit_code: 0, output: '实际值为 1234', truncated: false };
  emit('tool_result', { ...success, ok: true });
  await screen.findByText('退出码 0');
  const second = await ask('approval-2', rejected);
  fireEvent.click(second.getByRole('radio', { name: '拒绝' }));
  fireEvent.change(second.getByLabelText('拒绝意见'), { target: { value: ` ${feedback} ` } });
  http.mockResolvedValueOnce(ok({ ok: true }));
  fireEvent.click(second.getByText('确认选择'));
  await waitFor(() => expect(getComposerText()).toBe(draft));
  expect(http).toHaveBeenLastCalledWith(
    '/api/approvals/approval-2',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision: 'reject', feedback }) }),
  );
  emit('approval_resolved', { approval_id: 'approval-2', decision: 'reject', feedback });
  emit('tool_result', { tool, ok: false, exit_code: null, message: '用户拒绝了执行。' });

  function checkResults() {
    const rows = activityRows(tool);
    expect(rows).toHaveLength(2);
    const [ran, refused] = rows.map((row) => within(row));
    expect(ran.getByText(command)).toBeTruthy();
    expect(ran.getByText('成功')).toBeTruthy();
    expect(ran.getByText('允许一次')).toBeTruthy();
    expect(ran.getByText('退出码 0')).toBeTruthy();
    expect(ran.getByText(success.output)).toBeTruthy();
    expect(refused.getByText(rejected)).toBeTruthy();
    expect(refused.getByText('已拒绝')).toBeTruthy();
    expect(refused.getByText(`审批意见：${feedback}`)).toBeTruthy();
    expect(refused.queryByText(/退出码|成功|命令输出/)).toBeNull();
  }
  await waitFor(checkResults);
  const calls = [
    { ...success, command, decision: 'allow_once', error: false },
    { tool, command: rejected, decision: 'reject', feedback, error: true, exit_code: null },
  ];
  emit('done', { status: 'ok', assistant_message: '已核对', tool_calls: calls });
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
  const history = [{ role: 'assistant', job_id: runningJob.job_id, content: '已核对', tool_calls: calls }];
  view.rerender(<StreamingChatPanel {...options} chatHistory={history} />);
  checkResults();
});

test('live preview markdown renders headings, bold and inline code, and in-flow card mentions serialize cleanly', async () => {
  setCanvas({
    pid: 'pid',
    documentId: 'doc1',
    byId: {
      w1: { id: 'w1', type: 'chart', title: '成交趋势图', span: 6 },
    },
  });
  const view = render(<StreamingChatPanel {...options} documentId="doc1" />);
  const mdText = '# 重点分析\n请检查 **转化率** 和 `gmv` 指标\n';
  setComposerText(mdText, mdText.length);
  expect(document.querySelector('.cm-md-h1')).toBeTruthy();
  expect(document.querySelector('.cm-md-bold')).toBeTruthy();
  expect(document.querySelector('.cm-md-code')).toBeTruthy();

  // Right-click card reference inserts an inline pill right at the caret (no external chip bar)
  setComposerText('请重点优化', '请重点优化'.length);
  setCanvas({ target: 'w1', targetSubcard: { id: 'sub1', title: '首单转化', summary: '首单转化' } });
  await waitFor(() => expect(document.querySelector('.cm-tok-card')).toBeTruthy());
  expect(document.querySelector('.bih-ref-chips')).toBeNull();
  expect(document.querySelector('.cm-tok-card')?.textContent).toContain('成交趋势图 › 首单转化');

  // Inject one-click @file ref from right-pane file viewer
  view.rerender(
    <StreamingChatPanel
      {...options}
      documentId="doc1"
      pendingFileRef={{ path: 'docs/caliber.md', seq: 1 }}
      onConsumeFileRef={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByLabelText('移除引用 docs/caliber.md')).toBeTruthy());

  // Submitting serializes @[卡片:...] -> @... while preserving structured target_widget_id & file_refs
  http.mockResolvedValueOnce(ok({ message: 'intercepted' }, 400));
  pressComposerKey('Enter');
  await screen.findByText('intercepted');
  const sent = http.mock.calls.find(([url]) => url.endsWith('/agent/start'));
  const body = JSON.parse(String(sent?.[1]?.body));
  expect(body.target_widget_id).toBe('w1');
  expect(body.file_refs).toEqual(['docs/caliber.md']);
  expect(body.message).toContain('@成交趋势图 › 首单转化');
  expect(body.message).toContain('@docs/caliber.md');
  expect(body.message).not.toContain('@[卡片:');
});

test('an unsuccessful terminal command is not shown as successful, even before a final model reply', async () => {
  const emit = mockJobStream();
  render(<StreamingChatPanel {...options} activeJob={runningJob} permissionMode="full" />);
  const tool = 'terminal_run';
  emit('tool_start', { tool, command: 'exit 7', category: 'exec' });
  await screen.findByText('执行中');
  emit('tool_result', { tool, ok: false, exit_code: 7, output: 'No rows', truncated: true });
  await screen.findByText('失败');
  expect(screen.getByText('退出码 7')).toBeTruthy();
  expect(screen.getByText('命令输出（仅保留末尾）')).toBeTruthy();
  expect(screen.getByText('No rows').closest('details')?.open).toBe(true);
  expect(screen.queryByText('成功')).toBeNull();
  emit('done');
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalledOnce());
});

test('switching starter tasks keeps the draft and never sends it', () => {
  render(<StreamingChatPanel {...options} skills={[{ name: 'gap' }, { name: 'dashboard' }]} />);
  setComposerText('对比本月销售额');
  fireEvent.click(screen.getByRole('button', { name: '看板草图' }));
  expect(getComposerText()).toBe('/dashboard 对比本月销售额');
  fireEvent.click(screen.getByRole('button', { name: '对比差异' }));
  expect(getComposerText()).toBe('/gap 对比本月销售额');
  expect(document.activeElement).toBe(getComposerContent());
  expect(http).not.toHaveBeenCalled();
});

test('return to the latest message after reading older replies', () => {
  const { container } = render(
    <StreamingChatPanel {...options} chatHistory={[{ role: 'assistant', content: '最近一次回复' }]} />,
  );
  const feed = container.querySelector<HTMLElement>('.cdx-chat-scroll')!;
  Object.defineProperties(feed, { scrollHeight: { value: 800 }, clientHeight: { value: 200 } });
  fireEvent.scroll(feed, { target: { scrollTop: 40 } });
  fireEvent.click(screen.getByRole('button', { name: '回到最新消息' }));
  expect(feed.scrollTop).toBe(800);
  expect(screen.queryByRole('button', { name: '回到最新消息' })).toBeNull();
});

test('one mounted composer keeps independent drafts and inline references across sessions', () => {
  const other = { ...session, session_id: 'other' };
  sessionStorage.setItem('bih:draft:pid:other', 'review @sales.csv');
  sessionStorage.setItem('bih:draft:pid:other:refs', JSON.stringify(['sales.csv']));
  const view = render(<StreamingChatPanel {...options} />);
  const content = getComposerContent();
  setComposerText('draft A');
  view.rerender(<StreamingChatPanel {...options} session={other} />);
  expect(getComposerContent()).toBe(content);
  expect(getComposerText()).toBe('review @sales.csv');
  expect(screen.getByLabelText('移除引用 sales.csv')).toBeTruthy();
  pressComposerKey('z', { ctrlKey: true });
  expect(getComposerText()).toBe('review @sales.csv');
  setComposerText('draft B');
  view.rerender(<StreamingChatPanel {...options} />);
  expect(getComposerText()).toBe('draft A');
  expect(sessionStorage.getItem('bih:draft:pid:other')).toBe('draft B');
});

test('a new-chat draft survives ordinary navigation, without sharing text with the opened chat', () => {
  const draft = { ...session, session_id: 'new' };
  const view = render(<StreamingChatPanel {...options} session={draft} />);
  setComposerText('not sent');
  view.rerender(<StreamingChatPanel {...options} />);
  expect(getComposerText()).toBe('');
  setComposerText('other chat');
  view.rerender(<StreamingChatPanel {...options} session={draft} />);
  expect(getComposerText()).toBe('not sent');
});

test('a late start response cannot attach an old job or clear another chat with identical text', async () => {
  let finish!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = render(<StreamingChatPanel {...options} />);
  setComposerText('same');
  pressComposerKey('Enter');
  view.rerender(<StreamingChatPanel {...options} session={{ ...session, session_id: 'other' }} />);
  setComposerText('same');
  finish(ok({ job: { job_id: 'stale' } }));
  await waitFor(() => expect(options.onTurnFinished).toHaveBeenCalled());
  expect(getComposerText()).toBe('same');
  expect(sessionStorage.getItem('bih:draft:pid:sid')).toBeNull();
  expect(http.mock.calls.some(([url]) => url.includes('/agent/stream'))).toBe(false);
});

test('uploaded images stay with the originating draft during session switches', async () => {
  const view = render(<StreamingChatPanel {...options} />);
  const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(['image'], 'sales.png', { type: 'image/png' });
  http.mockResolvedValueOnce(ok({ asset: { asset_id: 'sales', filename: 'sales.png', url: '/img/sales' } }));
  fireEvent.change(input, { target: { files: [file] } });
  const label = '移除附件 sales.png';
  await screen.findByLabelText(label);
  view.rerender(<StreamingChatPanel {...options} session={{ ...session, session_id: 'notes' }} />);
  expect(screen.queryByLabelText(label)).toBeNull();
  view.rerender(<StreamingChatPanel {...options} />);
  expect(screen.getByLabelText(label)).toBeTruthy();
});

test('queued turns carry the dashboard filters in force when the user submitted', async () => {
  mockRunningSession();
  setCanvas({ filters: { region: 'west' } });
  render(<StreamingChatPanel {...options} activeJob={runningJob} defaultSendMode="queue" documentId="board-a" />);
  await screen.findByRole('button', { name: '停止生成' });
  setComposerText('只看这个区域');
  pressComposerKey('Enter');
  await waitFor(() => expect(getComposerText()).toBe(''));
  const queue = http.mock.calls.find(([url]) => url === sessionPath + '/queue');
  expect(JSON.parse(String(queue?.[1]?.body))).toMatchObject({
    document_id: 'board-a',
    active_global_filters: { region: 'west' },
  });
});

test.each(['queue', 'steer'] as const)('a delayed %s acknowledgement clears only the submitted draft', async (mode) => {
  mockRunningSession();
  const view = render(<StreamingChatPanel {...options} activeJob={runningJob} defaultSendMode={mode} />);
  await screen.findByRole('button', { name: '停止生成' });
  let finish!: (r: Response) => void;
  http.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  setComposerText('same');
  pressComposerKey('Enter');
  expect(http.mock.calls.some(([url]) => url === sessionPath + '/' + mode)).toBe(true);
  view.rerender(<StreamingChatPanel {...options} session={{ ...session, session_id: 'other' }} />);
  setComposerText('same');
  finish(ok({ ok: true }));
  await waitFor(() => expect(sessionStorage.getItem('bih:draft:pid:sid')).toBeNull());
  expect(getComposerText()).toBe('same');
});
