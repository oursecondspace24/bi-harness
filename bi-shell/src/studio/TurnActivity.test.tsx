// @vitest-environment jsdom
import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { ToolFeed, updateTools } from './TurnActivity';

afterEach(cleanup);

test('SQL and skill arguments are visible without expanding details during execution and after a reply', () => {
  const command = 'SELECT ' + '1 + '.repeat(100) + '2';
  let steps = updateTools([], { type: 'tool_start', tool: 'skill_load', command: 'gap' });
  steps = updateTools(steps, { type: 'tool_result', tool: 'skill_load', ok: true });
  steps = updateTools(steps, { type: 'tool_start', tool: 'sql_run', command });
  const { container, rerender } = render(<ToolFeed tools={steps} live />);
  const sql = within(container.querySelector<HTMLElement>('[data-tool="sql_run"]')!);
  expect(screen.getByText('gap').closest('details')).toBeNull();
  expect(sql.getByText(command).closest('details')).toBeNull();
  expect(sql.getByText('执行中')).toBeTruthy();
  steps = updateTools(steps, {
    type: 'tool_result',
    tool: 'sql_run',
    ok: true,
    row_count: 5,
    truncated: true,
    elapsed_ms: 12,
  });
  rerender(<ToolFeed tools={steps} live />);
  expect(sql.getByText('仅返回前 5 行')).toBeTruthy();
  expect(sql.getByText('12 ms')).toBeTruthy();
  expect(sql.getByText('成功')).toBeTruthy();
  rerender(<ToolFeed tools={[{ tool: 'sql_run', command, row_count: 0, error: false }]} />);
  expect(screen.getByText(command)).toBeTruthy();
  expect(screen.getByText('返回 0 行')).toBeTruthy();
});

test('Python errors expose the failing script and exit code; legacy missing arguments are not fabricated', () => {
  render(
    <ToolFeed
      tools={[
        { tool: 'py_run_file', command: 'forecast.py', error: true, exit_code: 2, output: 'bad input' },
        { tool: 'sql_run', error: true, message: 'no data source' },
      ]}
    />,
  );
  expect(screen.getByText('forecast.py')).toBeTruthy();
  expect(screen.getByText('退出码 2')).toBeTruthy();
  expect(screen.getByText('bad input').closest('details')?.open).toBe(true);
  expect(screen.getByText('未记录命令内容')).toBeTruthy();
  expect(screen.getByText('no data source')).toBeTruthy();
});

test('timeouts never blame the user, including saved pre-timeout records', () => {
  let steps = updateTools([], { type: 'tool_start', tool: 'sql_run', command: 'SELECT 42' });
  steps = updateTools(steps, { type: 'approval_required', approval: { approval_id: 'a' } });
  steps = updateTools(steps, { type: 'approval_resolved', approval_id: 'a', decision: 'timeout' });
  const { rerender } = render(<ToolFeed tools={steps} live />);
  expect(screen.getByText('审批超时')).toBeTruthy();
  expect(screen.queryByText('执行中')).toBeNull();
  rerender(
    <ToolFeed
      tools={[
        {
          tool: 'terminal_run',
          command: 'echo hello',
          decision: 'reject',
          error: true,
          feedback: '审批超时（超过 5 分钟未响应），已自动取消执行。',
          message: '用户拒绝了执行。',
        },
      ]}
    />,
  );
  expect(screen.getByText('审批超时')).toBeTruthy();
  expect(screen.getByText('echo hello')).toBeTruthy();
  expect(screen.queryByText(/拒绝|审批意见/)).toBeNull();
  rerender(
    <ToolFeed tools={[{ tool: 'terminal_run', command: 'echo hello', decision: 'reject', feedback: '先等等' }]} />,
  );
  expect(screen.getByText('已拒绝')).toBeTruthy();
  expect(screen.getByText('审批意见：先等等')).toBeTruthy();
});
