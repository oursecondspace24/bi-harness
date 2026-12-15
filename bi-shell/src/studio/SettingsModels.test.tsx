// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PublicLLMStatus } from '../types';
import { apiFetch } from '../platform/bridge';
import { SettingsModels } from './SettingsModels';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn(), confirmAction: async () => true }));
const http = vi.mocked(apiFetch);
const ok = (data: unknown) => new Response(JSON.stringify(data));
const provider = { id: 'a'.repeat(32), name: 'Example', models: ['sample'] };
const empty: PublicLLMStatus = {
  configured: false,
  active_source: null,
  mode: 'manual',
  protocol: 'openai',
  model: '',
  manual: { base_url: '', has_api_key: false, key_hint: '', protocol: 'openai', model: '', custom_models: [] },
};
const named: PublicLLMStatus = {
  ...empty,
  configured: true,
  active_source: provider.id,
  model: 'sample',
};
const configured: PublicLLMStatus = {
  ...empty,
  configured: true,
  active_source: 'manual',
  model: 'manual-one',
  manual: {
    base_url: 'https://manual.example/v1',
    has_api_key: true,
    key_hint: '••••••••',
    protocol: 'openai',
    model: 'manual-one',
    custom_models: ['manual-two'],
  },
};
const body = (endpoint: string) =>
  http.mock.calls
    .filter(([url, init]) => url === `/api/llm/${endpoint}` && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)));
const click = (text: string) => fireEvent.click(screen.getByText(text));
const model = () => screen.getByRole('combobox', { name: '默认模型' });
const probe = () => ok({ ok: true, model: 'sample', protocol: 'openai', latency_ms: 11 });
function Page({ initial }: { initial: PublicLLMStatus }) {
  const [status, save] = useState(initial);
  return <SettingsModels llmStatus={status} onLlmSaved={save} />;
}
beforeEach(() => {
  http.mockReset();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  http.mockImplementation(async (url) => {
    if (url === '/api/llm/providers') return ok({ providers: [provider] });
    if (url === '/api/llm/test') return probe();
    if (url === '/api/llm/benchmark') return ok({ ttft_ms: 5, latency_ms: 12, tokens_per_sec: 3, at: 1 });
    if (url === '/api/llm/models') return ok({ models: [{ id: 'manual-remote', label: 'manual-remote' }] });
    throw new Error(`Unexpected request: ${url}`);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('a named provider remains the default without exposing a second Claude API mode', async () => {
  const onLlmSaved = vi.fn();
  const { rerender } = render(<SettingsModels llmStatus={null} onLlmSaved={onLlmSaved} />);
  rerender(<SettingsModels llmStatus={named} onLlmSaved={onLlmSaved} />);
  await screen.findByText('当前默认：Example · sample · openai');
  expect((screen.getByLabelText('自定义服务商') as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByText('Claude Code 本地 API')).toBeNull();
  expect(screen.queryByText('保存模型配置')).toBeNull();
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')).toEqual([{ provider_id: provider.id, model: 'sample' }]);
  fireEvent.click(screen.getByLabelText('Example / sample'));
  fireEvent.click(screen.getByText(/测试选中模型/));
  await screen.findByText(/首字 5 ms/);
  expect(body('benchmark')).toEqual([{ ref: `${provider.id}::sample` }]);
  click('自定义 API');
  expect((screen.getByText('测试连通') as HTMLButtonElement).disabled).toBe(true);
});

test('model refresh, connection testing and API save share one integrated editor', async () => {
  render(<Page initial={configured} />);
  await screen.findByText('Example · 1');
  expect(model().textContent).toBe('manual-one');
  click('刷新模型');
  await screen.findByText('已获取 1 个可用模型');
  expect(body('models')).toEqual([{ provider_id: 'manual', model: 'manual-one' }]);
  fireEvent.click(model());
  fireEvent.click(screen.getByRole('option', { name: 'manual-remote' }));
  fireEvent.change(screen.getByLabelText('API Key / Auth Token'), { target: { value: 'synthetic-key' } });
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')).toEqual([
    {
      mode: 'manual',
      protocol: 'openai',
      model: 'manual-remote',
      base_url: 'https://manual.example/v1',
      api_key: 'synthetic-key',
    },
  ]);
  http.mockResolvedValueOnce(ok({ ...configured, model: 'manual-remote' }));
  click('保存模型配置');
  await screen.findByText('模型与 API 配置已保存');
  expect(body('config')).toEqual([
    {
      mode: 'manual',
      protocol: 'openai',
      model: 'manual-remote',
      base_url: 'https://manual.example/v1',
      api_key: 'synthetic-key',
    },
  ]);
});

test('model settings do not expose Claude Code API discovery or import controls', async () => {
  render(<SettingsModels llmStatus={configured} onLlmSaved={vi.fn()} />);
  await screen.findByText('Example · 1');
  expect(screen.queryByText('读取并保存')).toBeNull();
  expect(screen.queryByText('Claude Code 本地 API')).toBeNull();
  expect(screen.queryByText(/读取本地.*API|从 Claude Code.*读取/i)).toBeNull();
});

test('adding or removing the only profile refreshes the active default without reopening settings', async () => {
  let exists = false;
  http.mockImplementation(async (url, init) => {
    if (url === '/api/llm/config') return ok(exists ? named : empty);
    if (url === '/api/llm/providers' && init?.method === 'POST') {
      exists = !JSON.parse(String(init.body)).remove;
      return ok({ ok: true });
    }
    if (url === '/api/llm/providers') return ok({ providers: exists ? [provider] : [] });
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<Page initial={empty} />);
  click('添加服务商');
  fireEvent.submit(screen.getByText('保存服务商').closest('form')!);
  await screen.findByText('当前默认：Example · sample · openai');
  click('移除');
  await screen.findByText(/尚未配置默认接口/);
  expect(screen.queryByText('自定义服务商')).toBeNull();
});

test('model effort overrides remain scoped to a provider and model', async () => {
  const providerWithEffort = {
    id: provider.id,
    name: 'Example',
    models: ['sample'],
    efforts: { sample: ['low'] },
  };
  http.mockImplementation(async (url) =>
    url === '/api/llm/providers' ? ok({ providers: [providerWithEffort] }) : ok({ ok: true }),
  );
  render(<SettingsModels llmStatus={empty} onLlmSaved={vi.fn()} />);
  fireEvent.click(await screen.findByText('思考强度'));
  fireEvent.click(screen.getByLabelText(/自动识别/));
  fireEvent.click(screen.getByLabelText(/最高/));
  fireEvent.click(screen.getByText('保存'));
  await screen.findByText(/已更新此模型/);
  const call = http.mock.calls.find(([url]) => url === '/api/llm/efforts');
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ ref: `${provider.id}::sample`, levels: ['low', 'max'] });
});

test('context window capacity can be configured per provider model', async () => {
  const providerWithWindow = {
    ...provider,
    context_windows: { sample: 128_000 },
    context_window_overrides: {},
  };
  http.mockImplementation(async (url, init) => {
    if (url === '/api/llm/providers') return ok({ providers: [providerWithWindow] });
    if (url === '/api/llm/context-windows' && init?.method === 'POST') return ok({ status: 'ok' });
    return ok({ ok: true });
  });
  render(<SettingsModels llmStatus={empty} onLlmSaved={vi.fn()} />);
  await screen.findByText('Example · 1');
  expect(screen.getByText('估算 · 128,000 tokens')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '设置上下文窗口 Example / sample' }));
  expect(screen.getByText(/128,000 tokens · 按模型名称估算/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('上下文窗口容量（tokens）'), { target: { value: '1000000' } });
  fireEvent.click(screen.getByText('保存窗口'));
  await screen.findByText('已保存模型上下文窗口');
  const call = http.mock.calls.find(
    ([url, init]) => url === '/api/llm/context-windows' && init?.method === 'POST',
  );
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ ref: `${provider.id}::sample`, tokens: 1_000_000 });
});
