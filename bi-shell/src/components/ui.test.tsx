// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Checkbox, Combobox, DatePicker, Dialog, Dropdown, Radio, Select, Slider, Switch } from './ui';
import { StudioDesign } from '../studio/StudioDesign';
import { UnifiedSettingsModal } from '../studio/UnifiedSettingsModal';
import { BoardDialog, ModelCenter } from '../studio/Harness';
import { apiFetch } from '../platform/bridge';

vi.mock('../platform/bridge', () => ({ apiFetch: vi.fn(), confirmAction: vi.fn(), isTauriRuntime: () => false }));
const http = vi.mocked(apiFetch);
const ok = (data: unknown) => new Response(JSON.stringify(data));
beforeEach(() => {
  http.mockReset();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('keyboard selection skips disabled options and submits exact values', () => {
  const change = vi.fn();
  const { container } = render(
    <form>
      <Select name="source" onChange={change} aria-label="来源">
        <option value="a">销售</option>
        <option value="b" disabled>
          不可用
        </option>
        <option value="c">目标</option>
      </Select>
    </form>,
  );
  const trigger = screen.getByRole('combobox', { name: '来源' });
  fireEvent.click(trigger);
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(trigger.textContent).toBe('目标');
  expect(new FormData(container.querySelector('form')!).get('source')).toBe('c');
  expect(change.mock.calls[0][0].target.value).toBe('c');
  expect(screen.queryByRole('listbox')).toBeNull();
});

test('search menu stays in active dialog, escape dismisses only the menu', () => {
  const close = vi.fn();
  render(
    <Dialog open title="选择模型" onClose={close}>
      <Combobox aria-label="模型">
        <option value="1">普通</option>
        <option value="2">推理</option>
      </Combobox>
    </Dialog>,
  );
  fireEvent.click(screen.getByRole('combobox'));
  const query = within(screen.getByRole('dialog')).getByRole('searchbox');
  fireEvent.change(query, { target: { value: '推理' } });
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.keyDown(query, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  expect(screen.queryByRole('listbox')).toBeNull();
});

test('calendar keeps local ISO dates across month boundaries and leap years', () => {
  const onChange = vi.fn();
  render(<DatePicker value="2024-02-28" onChange={onChange} />);
  fireEvent.click(screen.getByRole('button'));
  fireEvent.keyDown(screen.getByLabelText('2024-02-28'), { key: 'ArrowRight' });
  expect(document.activeElement).toBe(screen.getByLabelText('2024-02-29'));
  fireEvent.click(screen.getByLabelText('2024-02-29'));
  expect(onChange.mock.calls[0][0].target.value).toBe('2024-02-29');
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('custom menus and form controls retain keyboard and label semantics', () => {
  const click = vi.fn();
  render(
    <>
      <Dropdown label="操作">
        <button onClick={click}>插入</button>
        <button>编辑</button>
      </Dropdown>
      <label>
        选择
        <Checkbox />
      </label>
      <label>
        自动
        <Switch />
      </label>
      <label>
        默认
        <Radio />
      </label>
      <label>
        字号
        <Slider defaultValue={14} />
      </label>
    </>,
  );
  fireEvent.click(screen.getByText('操作'));
  fireEvent.click(screen.getByText('插入'));
  expect(click).toHaveBeenCalledOnce();
  expect(screen.queryByText('插入')).toBeNull();
  for (const role of ['checkbox', 'switch', 'radio']) {
    const field = screen.getByRole(role) as HTMLInputElement;
    fireEvent.click(field);
    expect(field.checked).toBe(true);
  }
  expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('14');
});

const props = {
  open: true,
  projectId: 'demo',
  onClose: vi.fn(),
  llmStatus: null,
  onLlmSaved: vi.fn(),
  layout: {
    left_panel: 'files' as const,
    left_width: 254,
    left_open: true,
    right_panel: 'files' as const,
    right_width: 312,
    right_open: false,
    last_project_id: 'demo',
  },
  updateLayout: vi.fn(),
};

test('settings is a separate page, theme is independent from board theme, reset restores layout', async () => {
  http.mockResolvedValueOnce(ok({ settings: {} }));
  const { container } = render(
    <StudioDesign>
      <UnifiedSettingsModal {...props} initialSection="layout" />
    </StudioDesign>,
  );
  const provider = container.querySelector<HTMLElement>('[data-pd-root]')!;
  expect(screen.getByText('重置外观').getAttribute('data-pd-component')).toBe('Button');
  expect(screen.getByRole('slider', { name: '界面字号' }).dataset.pdComponent).toBe('Slider');
  expect(screen.getByRole('switch', { name: '展开左侧项目列表' }).dataset.pdComponent).toBe('Switch');
  fireEvent.click(screen.getByRole('radio', { name: '紧凑' }));
  expect(provider.dataset.pdDensity).toBe('compact');
  fireEvent.click(screen.getByLabelText('青绿'));
  fireEvent.change(screen.getByRole('slider', { name: '界面字号' }), { target: { value: '17' } });
  expect(provider.style.getPropertyValue('--pd-base-font-size')).toBe('17px');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '深色' }));
  expect(document.documentElement.dataset.uiTheme).toBe('dark');
  expect(provider.dataset.pdMode).toBe('dark');
  expect(provider.style.getPropertyValue('--pd-dark-accent')).toBe('#6ed6c7');
  expect(document.documentElement.dataset.theme).toBeUndefined();
  fireEvent.click(screen.getByText('重置分栏'));
  expect(props.updateLayout).toHaveBeenCalledWith(
    expect.objectContaining({ left_width: 254, right_open: false, preview_width: 668 }),
  );
  fireEvent.click(screen.getByText('权限与执行'));
  expect(await screen.findByRole('heading', { name: '全局默认权限' })).toBeTruthy();
});

test('skill install defaults to global, stages the source and requires explicit confirmation', async () => {
  const operations: unknown[] = [];
  http.mockImplementation(async (url, opts) => {
    if (url === '/api/settings/global') return ok({ settings: {} });
    if (url.startsWith('/api/skills/manage')) return ok({ skills: [] });
    operations.push([url, JSON.parse(String(opts?.body))]);
    if (url === '/api/skills/preview')
      return ok({ token: 'ticket', scope: 'user', name: 'gap-example', scripts: ['check.py'] });
    return ok({ ok: true });
  });
  render(<UnifiedSettingsModal {...props} initialSection="skills" />);
  fireEvent.change(screen.getByLabelText('安装来源'), { target: { value: '/tmp/mock-skill' } });
  fireEvent.click(screen.getByText('预览安装'));
  await screen.findByText(/check.py/);
  expect(operations).toEqual([
    ['/api/skills/preview', { source: '/tmp/mock-skill', scope: 'user', project_id: 'demo' }],
  ]);
  fireEvent.click(screen.getByText('确认安装'));
  await screen.findByText('已安装 /gap-example');
  expect(operations[1]).toEqual(['/api/skills/install', { token: 'ticket' }]);
});

test('board saving sends only the selected datasets and the original revision', async () => {
  const complete = vi.fn();
  http.mockResolvedValueOnce(ok({ document_id: 'doc' }));
  render(
    <BoardDialog
      action="save"
      project="p"
      legacy={false}
      close={vi.fn()}
      onComplete={complete}
      board={{
        document_id: 'doc',
        title: '销售',
        revision: 'rev',
        path: '',
        datasets: ['sales', 'target'],
        selected_datasets: ['sales'],
        can_refresh: true,
        dirty: true,
      }}
    />,
  );
  expect((screen.getByLabelText('target') as HTMLInputElement).checked).toBe(false);
  fireEvent.click(screen.getByText('保存文件'));
  await waitFor(() => expect(complete).toHaveBeenCalledOnce());
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toEqual({
    revision: 'rev',
    path: '销售.bihx',
    datasets: ['sales'],
  });
});

test('manual model effort override is scoped to a provider and model', async () => {
  const provider = { id: 'p', name: 'Example', models: ['sample'], efforts: { sample: ['low'] } };
  http.mockImplementation(async (url) =>
    url === '/api/llm/providers' ? ok({ providers: [provider] }) : ok({ ok: true }),
  );
  render(<ModelCenter />);
  fireEvent.click(await screen.findByText('思考强度'));
  fireEvent.click(screen.getByLabelText(/自动识别/));
  fireEvent.click(screen.getByLabelText(/最高/));
  fireEvent.click(screen.getByText('保存'));
  await screen.findByText(/已更新此模型/);
  const call = http.mock.calls.find(([url]) => url === '/api/llm/efforts');
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ ref: 'p::sample', levels: ['low', 'max'] });
});
