// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StreamingChatPanel } from './StreamingChatPanel';
import { apiFetch } from '../platform/bridge';
import { ComposerPicker } from './ComposerPicker';
import { ModelCenter, models } from './Harness';
import { installCodeMirrorPolyfills, pressComposerKey, setComposerText } from './composerTestUtils';

installCodeMirrorPolyfills();

vi.mock('../platform/bridge', async (original) => ({
  ...(await original<typeof import('../platform/bridge')>()),
  apiFetch: vi.fn(),
  apiUrl: (path: string) => path,
}));
const http = vi.mocked(apiFetch);
const alias = 'gpt-6.3-astra-baidu-oneapi';
const info = { automatic: ['low', 'medium', 'high', 'xhigh'], unverified: true, default: 'default' };
const provider = {
  id: 'manual',
  name: '网关',
  models: [alias],
  efforts: { [alias]: [] },
  effort_options: { [alias]: info },
};
const patch = vi.fn();
const props = { models: models([provider]), patch, choose: vi.fn(), settings: vi.fn() };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('an unverified model can opt into effort in one menu; explicitly disabled profiles cannot', () => {
  const { rerender } = render(<ComposerPicker {...props} />);
  const trigger = screen.getByTitle('切换思考强度');
  fireEvent.click(trigger);
  expect(screen.getByText(/服务商未声明/)).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitemradio', { name: '高 (high)' }));
  expect(patch).toHaveBeenCalledWith({ effort: 'high' });
  expect(screen.queryByRole('menu')).toBeNull();
  const disabled = models([{ ...provider, effort_overrides: { [alias]: [] } }]);
  rerender(<ComposerPicker {...props} models={disabled} />);
  fireEvent.click(trigger);
  expect(screen.queryByRole('menuitemradio')).toBeNull();
  expect(screen.getByText(/没有可用档位/)).toBeTruthy();
});

test('the provider setting immediately updates a following conversation with the saved model default', async () => {
  let preferred = 'default';
  http.mockImplementation(async (url, init) => {
    if (url === '/api/llm/efforts') {
      preferred = JSON.parse(String(init?.body)).default_effort;
      return Response.json({ levels: [], default_effort: preferred });
    }
    return Response.json({
      providers: [{ ...provider, effort_options: { [alias]: { ...info, default: preferred } } }],
    });
  });
  const onProvidersLoaded = vi.fn();
  const view = render(<ModelCenter onProvidersLoaded={onProvidersLoaded} />);
  fireEvent.click(await screen.findByText('思考强度'));
  fireEvent.click(screen.getByLabelText('默认思考强度'));
  fireEvent.click(screen.getByRole('option', { name: '高 (high)' }));
  fireEvent.click(screen.getByText('保存'));
  await screen.findByText(/已更新此模型/);
  expect(preferred).toBe('high');
  view.rerender(<ComposerPicker {...props} models={models(onProvidersLoaded.mock.calls.at(-1)![0])} />);
  const trigger = screen.getByTitle('切换思考强度');
  expect(trigger.textContent).toContain('高');
  fireEvent.click(trigger);
  expect(screen.getByRole('menuitemradio', { name: '跟随设置 · 高 (high)' }).getAttribute('aria-checked')).toBe('true');
});

test.each([
  ['default', 'high'],
  ['low', 'low'],
])('queue freezes the preferred level for a %s session', async (effort, expected) => {
  http.mockImplementation(async (url) =>
    url.endsWith('/queue') ? Response.json({ id: 'next' }) : new Promise<Response>(() => {}),
  );
  const session = {
    session_id: 'sid',
    planner: 'manual::' + alias,
    effort,
    title: 'Demo',
    archived: false,
    pinned: false,
  };
  render(
    <StreamingChatPanel
      session={session}
      projectId="p"
      activeJob={{
        project_id: 'p',
        project_title: 'P',
        job_id: 'current',
        session_id: 'sid',
        document_id: '',
        status: 'running',
        command_mode: 'normal',
        user_message: 'first',
        started_at: '2026-12-16T00:00:00Z',
        step_index: 1,
        max_turns: null,
        event_count: 1,
      }}
      chatHistory={[]}
      contextUsage={null}
      permissionMode="strict"
      llmStatus={null}
      defaultSendMode="queue"
      availableModels={[{ ...props.models[0], defaultEffort: 'high' }]}
      onChangePermissionMode={vi.fn()}
      onQuickSwitchModel={vi.fn()}
      onOpenLlmSettings={vi.fn()}
      onLiveCanvasRefresh={vi.fn()}
      onTurnFinished={vi.fn()}
    />,
  );
  setComposerText('继续');
  pressComposerKey('Enter');
  await waitFor(() => expect(http.mock.calls.some(([url]) => url.endsWith('/queue'))).toBe(true));
  const call = http.mock.calls.find(([url]) => url.endsWith('/queue'))!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({ effort: expected });
});
