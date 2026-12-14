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
const named: PublicLLMStatus = {
  configured: true,
  active_source: provider.id,
  mode: 'manual',
  protocol: 'openai',
  model: 'sample',
  claude_code: { available: false, base_url: '', default_model: '', key_hint: '', models: [] },
  manual: { base_url: '', has_api_key: false, key_hint: '', protocol: 'openai', model: '', custom_models: [] },
};
const dual: PublicLLMStatus = {
  ...named,
  active_source: 'manual',
  model: 'manual-one',
  claude_code: {
    ...named.claude_code,
    available: true,
    base_url: 'https://local.example',
    default_model: 'claude-default',
    selected_model: 'claude-picked',
    selected_protocol: 'anthropic',
    models: [{ id: 'claude-default', label: 'claude-default' }],
  },
  manual: {
    ...named.manual,
    base_url: 'https://manual.example',
    has_api_key: true,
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

test('a named default uses its provider ID for the connection test and benchmark, not the stored editor mode', async () => {
  const onLlmSaved = vi.fn();
  const { rerender } = render(<SettingsModels llmStatus={null} onLlmSaved={onLlmSaved} />);
  rerender(<SettingsModels llmStatus={named} onLlmSaved={onLlmSaved} />);
  await screen.findByText('当前默认：Example · sample · openai');
  expect((screen.getByLabelText('自定义服务商') as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByText('保存模型配置')).toBeNull();
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')).toEqual([{ provider_id: provider.id, model: 'sample' }]);
  fireEvent.click(screen.getByLabelText('Example / sample'));
  fireEvent.click(screen.getByText(/测试选中模型/));
  await screen.findByText(/首字 5 ms/);
  expect(body('benchmark')).toEqual([{ ref: `${provider.id}::sample` }]);
  click('手动配置 API');
  expect(model().textContent).not.toContain('sample');
  expect((screen.getByText('测试连通') as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByText('刷新模型') as HTMLButtonElement).disabled).toBe(true);
});

test('local and manual selections, fetched models and custom IDs remain independent across switching and saving', async () => {
  render(<Page initial={dual} />);
  await screen.findByText('Example · 1');
  expect(model().textContent).toBe('manual-one');
  click('刷新模型');
  await screen.findByText('已获取 1 个可用模型');
  expect(body('models')).toEqual([{ provider_id: 'manual', model: 'manual-one' }]);
  fireEvent.click(model());
  fireEvent.click(screen.getByRole('option', { name: 'manual-remote' }));
  click('Claude Code 本地 API');
  expect(model().textContent).toBe('claude-picked');
  expect(screen.getByText('Anthropic Messages')).toBeTruthy();
  fireEvent.click(model());
  expect(screen.queryByRole('option', { name: 'manual-remote' })).toBeNull();
  fireEvent.click(screen.getByRole('option', { name: 'claude-default' }));
  fireEvent.change(screen.getByLabelText('自定义模型 ID'), { target: { value: 'claude-new' } });
  click('手动配置 API');
  expect(model().textContent).toBe('manual-remote');
  expect(screen.getByText('OpenAI Chat Completions')).toBeTruthy();
  expect((screen.getByLabelText('自定义模型 ID') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('API Key / Auth Token'), { target: { value: 'placeholder' } });
  click('Claude Code 本地 API');
  expect(model().textContent).toBe('claude-default');
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')).toEqual([{ provider_id: 'claude', model: 'claude-new' }]);
  http.mockResolvedValueOnce(
    ok({ ...dual, active_source: 'claude_code', mode: 'claude_code', protocol: 'anthropic', model: 'claude-new' }),
  );
  click('保存模型配置');
  await screen.findByText('模型与 API 配置已保存');
  expect(body('config')).toEqual([{ mode: 'claude_code', model: 'claude-new', protocol: 'anthropic' }]);
  expect(model().textContent).toBe('claude-new');
  click('手动配置 API');
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')[1]).toEqual({
    mode: 'manual',
    model: 'manual-remote',
    protocol: 'openai',
    base_url: 'https://manual.example',
    api_key: 'placeholder',
  });
});

test('adding or removing the only profile refreshes the active default without reopening settings', async () => {
  const empty = { ...named, active_source: null, configured: false, model: '' };
  let exists = false;
  http.mockImplementation(async (url, init) => {
    if (url === '/api/llm/config') return ok(exists ? named : empty);
    if (url === '/api/llm/providers' && init?.method === 'POST') {
      exists = !JSON.parse(String(init.body)).remove;
      return ok({ ok: true });
    }
    return ok({ providers: exists ? [provider] : [] });
  });
  render(<Page initial={empty} />);
  click('添加 API 服务商');
  fireEvent.submit(screen.getByText('添加服务商').closest('form')!);
  await screen.findByText('当前默认：Example · sample · openai');
  click('移除');
  await screen.findByText(/尚未配置默认模型/);
  expect(screen.queryByText('自定义服务商')).toBeNull();
});

test('environment defaults probe the default catalog provider instead of manual', async () => {
  render(<Page initial={{ ...named, active_source: 'env' }} />);
  await screen.findByText('Example · 1');
  expect((screen.getByLabelText('环境变量') as HTMLInputElement).checked).toBe(true);
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')).toEqual([{ provider_id: 'default', model: 'sample' }]);
});
