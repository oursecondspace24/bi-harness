// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveEChartsCustomOption } from '../runtime/echartsGuard';
import { escapeHtml, renderSafeMarkdownInto, safeHref, safeImageSrc } from '../runtime/sanitize';
import { THEME_PALETTES } from '../themes/tokens';
import { isLocalEndpoint } from './Harness';
import { BoardDisplay } from './BoardDisplay';
import { clearCanvas, setCanvas } from './canvasStore';

vi.mock('../platform/bridge', async (original) => ({
  ...(await original<typeof import('../platform/bridge')>()),
  apiFetch: vi.fn(),
  apiUrl: (p: string) => p,
}));

afterEach(() => {
  cleanup();
  clearCanvas();
  vi.clearAllMocks();
});

describe('0.2.10 frontend security helpers', () => {
  test('escapeHtml escapes markup and quotes', () => {
    expect(escapeHtml(`<img src=x onerror="alert('1')">&`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;',
    );
  });

  test('safeHref allows only safe schemes and safeImageSrc blocks arbitrary external URLs', () => {
    expect(safeHref('https://example.com/report')).toBe('https://example.com/report');
    expect(safeHref('mailto:bi@example.com')).toBe('mailto:bi@example.com');
    expect(safeHref('#section-1')).toBe('#section-1');
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeHref('//evil.example/phish')).toBeNull();

    const sha = 'a'.repeat(64);
    expect(safeImageSrc(`assets/${sha}.png`)).toBe(`assets/${sha}.png`);
    expect(safeImageSrc('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(safeImageSrc('/api/projects/p/assets/a.png')).toBeNull();
    expect(safeImageSrc('data:image/svg+xml,<svg onload=alert(1)>')).toBeNull();
    expect(safeImageSrc('https://tracker.evil/pixel.png')).toBeNull();
    expect(safeImageSrc('javascript:alert(1)')).toBeNull();
  });

  test('renderSafeMarkdownInto keeps safe links and preserves text when stripping dangerous links', async () => {
    const el = document.createElement('div');
    await renderSafeMarkdownInto(
      el,
      'Read [Safe Docs](https://example.com/docs) and [Click Me](javascript:alert(1)) <script>alert(2)</script>',
    );
    expect(el.querySelector('script')).toBeNull();
    const links = Array.from(el.querySelectorAll('a'));
    expect(links.some((a) => a.getAttribute('href') === 'https://example.com/docs')).toBe(true);
    expect(links.some((a) => (a.getAttribute('href') || '').includes('javascript:'))).toBe(false);
    expect(el.textContent).toContain('Safe Docs');
    expect(el.textContent).toContain('Click Me');
  });

  test('echartsGuard blocks HTML in tooltip formatter, javascript links, and prototype keys', () => {
    const theme = THEME_PALETTES.exec_brief;
    expect(() =>
      resolveEChartsCustomOption({ tooltip: { formatter: '<img src=x onerror=alert(1)>' } }, theme),
    ).toThrow();

    expect(() =>
      resolveEChartsCustomOption({ title: { text: 'Sales', link: 'javascript:alert(1)' } }, theme),
    ).toThrow();

    const ctorResolved = resolveEChartsCustomOption(
      { series: [{ color: '$token.constructor' }] },
      theme,
    ) as { series: Array<{ color: unknown }> };
    expect(typeof ctorResolved.series[0].color).toBe('string');
    expect(ctorResolved.series[0].color).toBe('$token.constructor');

    const protoPayload = JSON.parse('{"__proto__": {"polluted": true}}');
    expect(() => resolveEChartsCustomOption(protoPayload, theme)).toThrow();

    const valid = resolveEChartsCustomOption(
      {
        title: { text: 'Revenue', link: 'https://example.com' },
        tooltip: { formatter: '{b}: {c}' },
        series: [{ type: 'bar', itemStyle: { color: '$token.accent' }, data: [1, 2] }],
      },
      theme,
    ) as { series: Array<{ itemStyle: { color: string } }> };
    expect(valid.series[0].itemStyle.color).toBe(theme.tokens.accent);
  });

  test('isLocalEndpoint distinguishes local/LAN LLM servers from remote cloud APIs', () => {
    expect(isLocalEndpoint('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLocalEndpoint('http://localhost:1234/v1')).toBe(true);
    expect(isLocalEndpoint('http://192.168.1.20:8000/v1')).toBe(true);
    expect(isLocalEndpoint('https://api.openai.com/v1')).toBe(false);
    expect(isLocalEndpoint('')).toBe(false);
  });

  test('BoardDisplay shows a dismissible notice banner instead of blanking a loaded page', () => {
    const pid = 'demo';
    const did = 'a'.repeat(32);
    setCanvas({
      pid,
      documentId: did,
      page: {
        title: 'Revenue Board',
        theme: 'exec_brief',
        global_filters: [],
        sections: [],
        widgets: [],
      } as never,
      results: {},
      filters: {},
      notice: '网络瞬时波动，正在重连',
    });

    render(<BoardDisplay projectId={pid} documentId={did} />);
    expect(screen.getByText('网络瞬时波动，正在重连')).toBeTruthy();
    expect(screen.queryByText('无法加载看板')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByText('网络瞬时波动，正在重连')).toBeNull();
  });
});
