// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { InlineChoice } from './InlineChoice';

afterEach(cleanup);

const prompt = {
  prompt_id: 'question',
  question: '用什么粒度展示？',
  context_note: '这个选项决定了看板横轴',
  options: ['按年', '按月', '按周'],
};
const approval = {
  detail: `echo "${'项目/'.repeat(200)}"\nprintf 'end'`,
  decisions: [
    { value: 'allow_once', label: '允许一次' },
    { value: 'allow_category_session', label: '本会话同类放行', hint: '仅当前会话有效' },
    { value: 'reject', label: '拒绝' },
  ],
};
const props = () => ({ onAnswer: vi.fn(), onCancel: vi.fn(), prompt, busy: false });
const radio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name });
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

test('ask_user_choice is inline, preserves the question and waits for an explicit submission', () => {
  const options = props();
  const view = render(<InlineChoice {...options} />);
  expect(view.container.contains(screen.getByRole('region', { name: '需求确认' }))).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText(prompt.context_note)).toBeTruthy();
  expect(screen.getByRole('radiogroup', { name: prompt.question })).toBeTruthy();
  expect(button('提交并继续').disabled).toBe(true);
  fireEvent.click(screen.getByText('按年'));
  fireEvent.click(radio('按月'));
  expect(radio('按年').checked).toBe(false);
  expect(radio('按月').checked).toBe(true);
  fireEvent.change(screen.getByLabelText('补充说明'), { target: { value: '  按自然月  ' } });
  expect(options.onAnswer).not.toHaveBeenCalled();
  fireEvent.click(button('提交并继续'));
  expect(options.onAnswer).toHaveBeenCalledWith({ selected: '按月', custom: '按自然月' });
});

test('single and multi-choice questions both allow a custom-only answer', () => {
  const options = props();
  const view = render(<InlineChoice key="1" {...options} />);
  fireEvent.click(radio('按月'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '按季度' } });
  fireEvent.click(button('清除选择'));
  fireEvent.click(button('提交并继续'));
  expect(options.onAnswer).toHaveBeenCalledWith({ selected: '按季度', custom: '按季度' });

  view.rerender(<InlineChoice key="2" {...options} prompt={{ ...prompt, options: [], allow_multi: true }} />);
  expect(button('提交并继续').disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '这一周' } });
  fireEvent.click(button('提交并继续'));
  expect(options.onAnswer).toHaveBeenLastCalledWith({ selected: [], custom: '这一周' });
});

test('numeric shortcuts toggle multiple choices, never intercept typed notes or submit during IME composition', () => {
  const options = props();
  render(<InlineChoice {...options} prompt={{ ...prompt, allow_multi: true }} />);
  const menu = screen.getByRole('group', { name: prompt.question });
  const input = screen.getByRole('textbox');
  for (const key of ['1', '2', '1', '3']) fireEvent.keyDown(menu, { key });
  fireEvent.keyDown(menu, { key: '3', repeat: true });
  fireEvent.keyDown(menu, { key: '2', ctrlKey: true });
  fireEvent.keyDown(input, { key: '1' });
  expect(screen.getAllByRole('checkbox', { checked: true }).map((el) => el.getAttribute('aria-label'))).toEqual([
    '按月',
    '按周',
  ]);
  fireEvent.change(input, { target: { value: ' 2026 年 ' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true, keyCode: 229 });
  expect(options.onAnswer).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(options.onAnswer).toHaveBeenCalledWith({ selected: ['按月', '按周'], custom: '2026 年' });
});

test('a pending submission retains its answer on retry, prevents multiple sends and ignores accidental cancel', () => {
  const options = props();
  const view = render(<InlineChoice {...options} />);
  fireEvent.click(radio('按月'));
  view.rerender(<InlineChoice {...options} busy />);
  expect(button('提交中…').disabled).toBe(true);
  expect(radio('按年').disabled).toBe(true);
  fireEvent.keyDown(radio('按月'), { key: 'Enter', metaKey: true });
  fireEvent.click(button('取消本轮'));
  expect(options.onAnswer).not.toHaveBeenCalled();
  expect(options.onCancel).not.toHaveBeenCalled();
  view.rerender(<InlineChoice {...options} />);
  expect(radio('按月').checked).toBe(true);
  fireEvent.click(button('取消本轮'));
  expect(options.onCancel).toHaveBeenCalledOnce();
});

test('approvals display the complete command, require an explicit decision and send its value, not the label', () => {
  const options = props();
  const view = render(<InlineChoice {...options} prompt={{ ...prompt, allow_multi: true }} approval={approval} />);
  const panel = screen.getByRole('region', { name: '操作审批' });
  expect(view.container.querySelector('pre')?.textContent).toBe(approval.detail);
  expect(screen.getByText('仅当前会话有效')).toBeTruthy();
  expect(screen.queryByText('按年')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  expect(button('确认选择').disabled).toBe(true);
  fireEvent.keyDown(panel, { key: 'Enter', metaKey: true });
  fireEvent.keyDown(panel, { key: '2' });
  expect(radio('本会话同类放行').checked).toBe(true);
  fireEvent.keyDown(radio('本会话同类放行'), { key: 'Enter' });
  expect(options.onAnswer).not.toHaveBeenCalled();
  fireEvent.click(button('确认选择'));
  expect(options.onAnswer).toHaveBeenCalledWith({ selected: 'allow_category_session' });
});

test('only rejection can include feedback; stopping is not an approval', () => {
  const options = props();
  render(<InlineChoice {...options} approval={approval} />);
  fireEvent.click(radio('拒绝'));
  const note = screen.getByRole('textbox', { name: '拒绝意见' });
  fireEvent.change(note, { target: { value: '  先检查文件  ' } });
  fireEvent.keyDown(note, { key: 'Enter', metaKey: true });
  expect(options.onAnswer).toHaveBeenCalledWith({ selected: 'reject', custom: '先检查文件' });
  fireEvent.click(radio('允许一次'));
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(button('确认选择'));
  expect(options.onAnswer).toHaveBeenLastCalledWith({ selected: 'allow_once' });
  fireEvent.click(button('停止任务'));
  expect(options.onCancel).toHaveBeenCalledOnce();
  expect(options.onAnswer).toHaveBeenCalledTimes(2);
});
