// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ContextRing } from './ContextRing';

const usage = {
  model_ref: 'p::large',
  used_tokens: 41_000,
  max_tokens: 80_000,
  max_tokens_source: 'provider' as const,
  usage_pct: 51.3,
  auto_compact_threshold: 70,
  message_count: 7,
};
const ring = () => screen.getByRole('button', { name: /上下文窗口/ });
const panel = () => screen.getByRole('dialog', { name: '上下文窗口' });
const compact = () => within(panel()).getByRole('button', { name: '手动压缩' }) as HTMLButtonElement;

afterEach(cleanup);

test('only the ring appears in the toolbar; details and compression require separate actions', () => {
  const onCompactClick = vi.fn();
  render(<ContextRing usage={usage} busy={false} onCompactClick={onCompactClick} />);
  expect(ring().textContent).toBe('');
  expect(ring().querySelector('svg')).toBeTruthy();
  expect(ring().getAttribute('aria-expanded')).toBe('false');
  expect(ring().title).toContain('51.3%');
  expect(ring().title).not.toContain('压缩');
  fireEvent.click(ring());
  expect(onCompactClick).not.toHaveBeenCalled();
  expect(ring().getAttribute('aria-controls')).toBe(panel().id);
  expect(panel().textContent).toContain('剩余约 48.7%');
  expect(panel().textContent).toContain('已使用41,000 tokens');
  expect(panel().textContent).toContain('可用39,000 tokens');
  expect(panel().textContent).toContain('窗口容量80,000 tokens');
  expect(panel().textContent).toContain('窗口容量由服务商提供');
  expect(panel().textContent).toContain('70% 时自动压缩');
  expect(within(panel()).getByRole('meter').getAttribute('aria-valuenow')).toBe('51.3');
  fireEvent.click(compact());
  expect(onCompactClick).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(ring());
});

test('inspection stays available while busy, live usage updates and remaining tokens never become negative', () => {
  const onCompactClick = vi.fn();
  const view = render(<ContextRing usage={usage} busy onCompactClick={onCompactClick} />);
  fireEvent.click(ring());
  expect(compact().disabled).toBe(true);
  fireEvent.click(compact());
  expect(onCompactClick).not.toHaveBeenCalled();
  view.rerender(
    <ContextRing usage={{ ...usage, used_tokens: 86_000, usage_pct: 100 }} busy onCompactClick={onCompactClick} />,
  );
  expect(panel().textContent).toContain('已用约 100%');
  expect(panel().textContent).toContain('可用0 tokens');
  expect(ring().getAttribute('data-tone')).toBe('warning');
  view.rerender(<ContextRing usage={usage} busy={false} onCompactClick={onCompactClick} />);
  expect(compact().disabled).toBe(false);
});

test('an uncalculated draft does not pretend to be empty, and switching models uses the selected capacity', () => {
  const model = { id: 'p::other', contextWindow: 100_000, contextWindowConfigured: true };
  const props = { model, busy: false, onCompactClick: vi.fn() };
  const view = render(<ContextRing {...props} usage={null} />);
  fireEvent.click(ring());
  expect(panel().textContent).toContain('使用量尚未计算');
  expect(panel().textContent).toContain('100,000 tokens');
  expect(panel().textContent).not.toContain('0%');
  expect(screen.queryByRole('meter')).toBeNull();
  view.rerender(<ContextRing {...props} usage={usage} />);
  expect(panel().textContent).toContain('已用约 41%');
  expect(panel().textContent).toContain('窗口容量为手动配置');
  view.rerender(<ContextRing {...props} model={{ ...model, id: usage.model_ref }} usage={usage} />);
  expect(panel().textContent).toContain('已用约 51.3%');
  expect(panel().textContent).toContain('窗口容量由服务商提供');
});

test('Escape restores focus; the close button and outside interactions dismiss without starting compression', () => {
  const onCompactClick = vi.fn();
  render(
    <>
      <ContextRing usage={null} busy={false} onCompactClick={onCompactClick} />
      <button>外部按钮</button>
    </>,
  );
  fireEvent.click(ring());
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭详情' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(ring());
  fireEvent.click(ring());
  fireEvent.click(screen.getByRole('button', { name: '关闭详情' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(ring());
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(ring());
  fireEvent.focusIn(screen.getByText('外部按钮'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(onCompactClick).not.toHaveBeenCalled();
});
