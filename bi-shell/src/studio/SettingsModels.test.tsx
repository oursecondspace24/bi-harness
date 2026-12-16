// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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

test('the first manual refresh is a draft until save; its catalog is still selectable after reopening', async () => {
  const catalog = [
    { id: 'alpha', label: 'Alpha', efforts: ['low', 'high'], vision: false, context_window: 96000 },
    { id: 'beta', label: 'Beta' },
  ];
  let saved = false;
  const status = { ...configured, model: 'alpha', manual: { ...configured.manual, model: 'alpha', custom_models: [] } };
  http.mockImplementation(async (url) => {
    if (url === '/api/llm/providers')
      return ok({ providers: saved ? [{
        id: 'manual',
        name: '默认 API',
        models: ['alpha', 'beta'],
        display_names: { alpha: 'Alpha', beta: 'Beta' },
        advertised_windows: { alpha: 96000 },
        context_windows: { alpha: 96000 },
      }] : [] });
    if (url === '/api/llm/models') return ok({ models: catalog });
    if (url === '/api/llm/config') {
      saved = true;
      return ok(status);
    }
    throw Error(`Unexpected request: ${url}`);
  });
  const view = render(<Page initial={empty} />);
  fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: configured.manual.base_url } });
  fireEvent.change(screen.getByLabelText('API Key / Auth Token'), { target: { value: 'synthetic' } });
  click('刷新模型');
  await screen.findByText('已获取 2 个可用模型');
  expect(model().textContent).toBe('Alpha (alpha)');
  expect(body('config')).toHaveLength(0);
  click('保存模型配置');
  await screen.findByText('服务商 · 96,000 tokens');
  expect(body('config')[0].discovered_models).toEqual(catalog);
  view.unmount();
  render(<Page initial={status} />);
  await screen.findByText('默认 API · 2');
  fireEvent.click(model());
  fireEvent.click(screen.getByRole('option', { name: 'Beta (beta)' }));
  expect(model().textContent).toBe('Beta (beta)');
  expect(body('models')).toHaveLength(1);
});

test('changing an unsaved connection discards its preview before saving', async () => {
  render(<Page initial={empty} />);
  fireEvent.change(screen.getByLabelText('API Key / Auth Token'), { target: { value: 'synthetic' } });
  click('刷新模型');
  await screen.findByText('已获取 1 个可用模型');
  fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'http://new.test' } });
  http.mockResolvedValueOnce(ok(configured));
  click('保存模型配置');
  await screen.findByText('模型与 API 配置已保存');
  expect(body('config')[0]).not.toHaveProperty('discovered_models');
});

test('refreshing a changed endpoint selects a valid default without overriding custom input', async () => {
  render(<Page initial={configured} />);
  await screen.findByText('Example · 1');
  fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://replacement.test' } });
  fireEvent.change(screen.getByLabelText('API Key / Auth Token'), { target: { value: 'synthetic-key' } });
  fireEvent.change(screen.getByLabelText('自定义模型 ID'), { target: { value: 'custom-id' } });
  click('刷新模型');
  await screen.findByText('已获取 1 个可用模型');
  expect(model().textContent).toBe('manual-remote');
  click('测试连通');
  await screen.findByText(/连通成功/);
  expect(body('test')[0].model).toBe('custom-id');
});

test('a later refresh from the provider list updates the same dropdown and supports raw ID search', async () => {
  let count = 0;
  http.mockImplementation(async (url) => {
    const id = `remote-${url === '/api/llm/models' ? ++count : count}`;
    const label = `Choice ${count}`;
    if (url === '/api/llm/providers') {
      const manual = { id: 'manual', name: 'API', models: ['manual-one', id], display_names: { [id]: label } };
      return ok({ providers: [manual] });
    }
    if (url === '/api/llm/models') return ok({ models: [{ id, label }] });
    throw Error(`Unexpected request: ${url}`);
  });
  render(<Page initial={configured} />);
  await screen.findByText('API · 2');
  click('刷新模型');
  await screen.findByText('API / Choice 1');
  click('刷新');
  await screen.findByText('API / Choice 2');
  fireEvent.change(screen.getByLabelText('搜索模型或服务商'), { target: { value: 'REMOTE-2' } });
  expect(screen.getByText('API / Choice 2')).toBeTruthy();
  expect(screen.queryByText('API / manual-one')).toBeNull();
  fireEvent.click(model());
  expect(screen.getByRole('option', { name: 'Choice 2 (remote-2)' })).toBeTruthy();
  expect(screen.queryByRole('option', { name: /remote-1/ })).toBeNull();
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

const savedProvider = {
  ...provider,
  protocol: 'openai',
  base_url: 'https://saved.example/v1/',
  model: 'sample',
  models: ['another', 'sample'],
};
const discovered = [
  { id: 'fast', label: 'Fast', vision: false },
  { id: 'deep', label: 'Deep', efforts: ['low', 'high'], context_window: 180000 },
];
function mockProviderEditor() {
  http.mockImplementation(async (url, init) => {
    if (url === '/api/llm/config') return ok(named);
    if (url === '/api/llm/providers' && init?.method === 'POST') return ok({ id: provider.id });
    if (url === '/api/llm/providers') return ok({ providers: [savedProvider] });
    if (url === '/api/llm/models') return ok({ models: discovered });
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<Page initial={named} />);
}

test('a new provider discovers models only on request and saves the selected ID plus capabilities', async () => {
  mockProviderEditor();
  await screen.findByText('Example · 2');
  click('添加服务商');
  const form = within(screen.getByRole('dialog', { name: '添加服务商' }));
  const refresh = form.getByRole('button', { name: '刷新模型' });
  const connection = { base_url: 'https://draft.example/v1', protocol: 'anthropic', api_key: 'draft-only' };
  fireEvent.change(form.getByLabelText('服务商名称'), { target: { value: 'Draft' } });
  fireEvent.change(form.getByLabelText('API Base URL'), { target: { value: connection.base_url } });
  fireEvent.click(form.getByRole('combobox', { name: '服务商接口协议' }));
  fireEvent.click(form.getByRole('option', { name: 'Anthropic' }));
  expect(refresh.hasAttribute('disabled')).toBe(true);
  fireEvent.change(form.getByLabelText('API Key'), { target: { value: connection.api_key } });
  expect(body('models')).toEqual([]);
  fireEvent.click(refresh);
  fireEvent.click(await form.findByRole('combobox', { name: '服务商默认模型' }));
  fireEvent.click(form.getByRole('option', { name: 'Deep (deep)' }));
  expect(body('models')).toEqual([connection]);
  expect(body('providers')).toEqual([]);
  expect((form.getByLabelText('默认模型 ID') as HTMLInputElement).value).toBe('deep');
  fireEvent.click(form.getByRole('button', { name: '保存服务商' }));
  await screen.findByText('服务商已添加');
  expect(body('providers')).toEqual([{ ...connection, name: 'Draft', model: 'deep', discovered_models: discovered }]);
  expect(body('config')).toEqual([]);
});

test('editing a named provider preserves its ID and never echoes or overwrites a blank credential', async () => {
  mockProviderEditor();
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const form = within(screen.getByRole('dialog', { name: '编辑服务商' }));
  expect((form.getByLabelText('API Key') as HTMLInputElement).value).toBe('');
  expect((form.getByLabelText('API Base URL') as HTMLInputElement).value).toBe(savedProvider.base_url);
  expect((form.getByLabelText('默认模型 ID') as HTMLInputElement).value).toBe('sample');
  fireEvent.change(form.getByLabelText('服务商名称'), { target: { value: 'Renamed' } });
  fireEvent.click(form.getByRole('button', { name: '刷新模型' }));
  await form.findByText(/已获取 2 个模型/);
  expect(body('models')).toEqual([{ provider_id: provider.id }]);
  fireEvent.change(form.getByLabelText('默认模型 ID'), { target: { value: 'deep' } });
  fireEvent.click(form.getByRole('button', { name: '保存服务商' }));
  await screen.findByText('服务商已更新');
  expect(body('providers')).toEqual([
    {
      id: provider.id,
      name: 'Renamed',
      protocol: savedProvider.protocol,
      base_url: savedProvider.base_url,
      model: 'deep',
      discovered_models: discovered,
    },
  ]);
});

test('editing only a name preserves the exact endpoint and cached models without discovery', async () => {
  mockProviderEditor();
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const form = within(screen.getByRole('dialog', { name: '编辑服务商' }));
  expect(form.getByRole('combobox', { name: '服务商默认模型' }).textContent).toBe(savedProvider.model);
  fireEvent.change(form.getByLabelText('服务商名称'), { target: { value: 'Renamed' } });
  fireEvent.click(form.getByRole('button', { name: '保存服务商' }));
  await screen.findByText('服务商已更新');
  expect(body('models')).toEqual([]);
  expect(body('providers')).toEqual([
    { id: provider.id, name: 'Renamed', base_url: savedProvider.base_url, protocol: 'openai', model: 'sample' },
  ]);
});

test('changing a draft connection invalidates old model discovery and requires an explicit key to refresh', async () => {
  mockProviderEditor();
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }));
  const form = within(screen.getByRole('dialog', { name: '编辑服务商' }));
  const refresh = form.getByRole('button', { name: '刷新模型' });
  const base_url = 'https://other.example/v1';
  fireEvent.change(form.getByLabelText('API Base URL'), { target: { value: base_url } });
  fireEvent.click(refresh);
  expect(body('models')).toEqual([]);
  fireEvent.change(form.getByLabelText('API Key'), { target: { value: 'new-only' } });
  fireEvent.click(refresh);
  await form.findByText(/已获取 2 个模型/);
  expect(body('models')).toEqual([{ protocol: 'openai', base_url, api_key: 'new-only' }]);
  expect((form.getByLabelText('默认模型 ID') as HTMLInputElement).value).toBe('fast');
  fireEvent.change(form.getByLabelText('API Key'), { target: { value: 'replacement' } });
  expect(form.queryByRole('combobox', { name: '服务商默认模型' })).toBeNull();
  fireEvent.change(form.getByLabelText('默认模型 ID'), { target: { value: 'another' } });
  fireEvent.click(form.getByRole('button', { name: '保存服务商' }));
  await screen.findByText('服务商已更新');
  expect(body('providers')[0].api_key).toBe('replacement');
  expect(body('providers')[0]).not.toHaveProperty('discovered_models');
});

test('saved manual and named profiles can become the default without editing either connection', async () => {
  const manual = { id: 'manual', name: '默认 API', models: ['manual-one'] };
  const env = { id: 'default', name: '环境变量', models: ['env-one'] };
  let current = configured;
  http.mockImplementation(async (url, init) => {
    if (url === '/api/llm/config') {
      if (init?.method === 'POST')
        current = JSON.parse(String(init.body)).preferred_provider === provider.id ? named : configured;
      return ok(current);
    }
    if (url === '/api/llm/providers') return ok({ providers: [manual, savedProvider, env] });
    throw new Error(`Unexpected request: ${url}`);
  });
  render(<Page initial={configured} />);
  await screen.findByText('Example · 2');
  const defaultButton = () => screen.getByRole('button', { name: '设为默认' });
  expect(defaultButton().parentElement?.textContent).toContain('Example');
  fireEvent.click(defaultButton());
  await screen.findByText('已将「Example」设为默认服务商');
  expect(screen.getByText('当前默认：Example · sample · openai')).toBeTruthy();
  expect(defaultButton().parentElement?.textContent).toContain('默认 API');
  fireEvent.click(defaultButton());
  await screen.findByText('已将「默认 API」设为默认服务商');
  expect(screen.getByText('当前默认：自定义 API · manual-one · openai')).toBeTruthy();
  expect(body('config')).toEqual([{ preferred_provider: provider.id }, { preferred_provider: manual.id }]);
  expect(body('providers')).toEqual([]);
  expect(body('models')).toEqual([]);
});
