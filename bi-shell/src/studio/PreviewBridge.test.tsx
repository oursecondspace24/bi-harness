// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { authorizePreview, computeSafePixelRatio, PreviewBridge, runPreview, usePreviewChat } from './PreviewBridge';
import { setCanvas } from './canvasStore';

const attach = vi.fn();
function Preview({ session = 's' }: { session?: string }) {
  usePreviewChat('p', session, 'd', attach);
  return (
    <div className="st-dashboard">
      <PreviewBridge />
      <section data-widget-id="one">
        <button data-editor-only data-preview-action="click">
          editor
        </button>
        <section data-widget-id="two">
          <button data-preview-action="click">safe action</button>
          <input data-preview-action="fill" type="text" />
        </section>
      </section>
    </div>
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('executes only claimed commands on the named card, never its editor or child controls, then revokes on session switch', async () => {
  setCanvas({
    pid: 'p',
    documentId: 'd',
    page: {} as never,
    byId: { one: {} as never, two: {} as never },
  });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as never);
  let target = 'one';
  const api = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes('/claim/')
            ? { tool: 'preview_click', widget_id: target, valid_for_ms: 20000, cursor: 0 }
            : { ok: true },
        ),
      ),
  );
  vi.stubGlobal('fetch', api);
  const mounted = render(<Preview />);
  const clicked = vi.fn();
  for (const el of mounted.container.querySelectorAll('button')) el.addEventListener('click', clicked);
  const scope = {
    project_id: 'p',
    session_id: 's',
    document_id: 'd',
    job_id: 'j',
  };
  const ev = { ...scope, request_id: '1' };
  await runPreview(ev);
  expect(api).not.toHaveBeenCalled();
  await authorizePreview('a', scope);
  await runPreview(ev);
  expect(clicked).not.toHaveBeenCalled();
  target = 'two';
  await runPreview({ ...ev, request_id: '2' });
  expect(clicked).toHaveBeenCalledOnce();
  mounted.rerender(<Preview session="other" />);
  await runPreview({ ...ev, request_id: '3' });
  expect(clicked).toHaveBeenCalledOnce();
  expect(api.mock.calls.at(-1)?.[0]).toBe('/api/preview/revoke');
});

it('waits for the latest canvas patch and fills only a marked local input', async () => {
  setCanvas({ pid: 'p', documentId: 'd', page: {} as never, byId: { one: {} as never, two: {} as never }, cursor: 0 });
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as never);
  const api = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes('/claim/')
            ? { tool: 'preview_fill', widget_id: 'two', value: 'East', cursor: 4, valid_for_ms: 20000 }
            : { ok: true },
        ),
      ),
  );
  vi.stubGlobal('fetch', api);
  const mounted = render(<Preview />);
  const scope = { project_id: 'p', session_id: 's', document_id: 'd', job_id: 'j' };
  await authorizePreview('a', scope);
  const request = runPreview({ ...scope, request_id: '1' });
  const field = mounted.container.querySelector('input')!;
  expect(field.value).toBe('');
  setCanvas({ cursor: 4 });
  await request;
  expect(field.value).toBe('East');
  expect(api.mock.calls.at(-1)?.[0]).toBe('/api/preview/complete/1');
});

it('scales screenshot pixelRatio safely below WebKit 16.7M canvas limit for tall cards', () => {
  expect(computeSafePixelRatio(800, 600, 2)).toBe(2);
  const tallRatio = computeSafePixelRatio(1280, 4800, 2);
  expect(tallRatio).toBeLessThan(2);
  expect(Math.round(1280 * tallRatio) * Math.round(4800 * tallRatio)).toBeLessThanOrEqual(12_000_000);
  const hugeRatio = computeSafePixelRatio(2400, 4800, 2);
  expect(Math.round(2400 * hugeRatio) * Math.round(4800 * hugeRatio)).toBeLessThanOrEqual(12_000_000);
});
