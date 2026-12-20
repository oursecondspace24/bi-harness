// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { apiFetch } from '../platform/bridge';
import type { PageSpec, WidgetSpec } from '../types';
import { clearCanvas, initCanvas, refreshViews, useCanvas } from './canvasStore';

vi.mock('../platform/bridge', () => ({ embedded: undefined, apiFetch: vi.fn(), apiUrl: (url: string) => url }));
const http = vi.mocked(apiFetch);
const state = useCanvas.getState;
const ok = (value: unknown) => new Response(JSON.stringify(value));
const gap: WidgetSpec = {
  id: 'gap',
  type: 'data_table',
  title: '差异',
  query: { view: 'actual', sql_query: 'SELECT a.n - b.n AS gap FROM actual a JOIN "Budget" b USING (region)' },
};
const page: PageSpec = {
  version: 1,
  project_id: 'p',
  title: '合成数据',
  template: 'monitor',
  theme: 'exec_brief',
  global_filters: [],
  insights: {},
  widgets: [
    gap,
    {
      ...gap,
      id: 'other',
      query: { view: 'sales', sql_query: 'WITH budget AS (SELECT * FROM sales) SELECT * FROM budget' },
    },
    { ...gap, id: 'plain', query: { view: 'actual' } },
    { ...gap, id: 'extra', query: { view: 'cost', extra_views: ['fees'] } },
    { ...gap, id: 'spark', type: 'kpi_strip', query: { view: 'cost' }, items: [{ sparkline_view: 'daily' }] },
    { id: 'note', type: 'insight_markdown', title: '说明' },
  ],
};
let emit: (names: string[]) => void;
class Stream {
  onmessage?: (event: { data: string }) => void;
  constructor() {
    emit = (names) =>
      this.onmessage?.({ data: JSON.stringify({ cursor: 2, events: [{ kind: 'datasets', names }], history: {} }) });
  }
  close() {}
}
function start() {
  vi.stubGlobal('EventSource', Stream);
  initCanvas(
    {
      project_id: 'p',
      document_id: 'board',
      page,
      revisions: {},
      metadata_revision: 'm',
      change_cursor: 1,
      history: {},
    },
    vi.fn(),
  );
}
const queries = () => http.mock.calls.slice(1).map(([url]) => url);
const path = (id: string) => `/api/projects/p/documents/board/widgets/${id}/query`;
afterEach(() => {
  clearCanvas();
  vi.unstubAllGlobals();
  http.mockReset();
});

test('dataset SSE refreshes an undeclared JOIN dependency without requerying a CTE of the same name', async () => {
  http
    .mockResolvedValueOnce(
      ok({
        results: {
          gap: { widget_id: 'gap', rows: [{ gap: 4 }], referenced_views: ['actual', 'Budget'] },
          other: { widget_id: 'other', referenced_views: ['sales'] },
        },
      }),
    )
    .mockResolvedValueOnce(ok({ widget_id: 'gap', rows: [{ gap: 6 }], referenced_views: ['actual', 'Budget'] }));
  start();
  await waitFor(() => expect(state().loading.size).toBe(0));
  emit(['budget']);
  await waitFor(() => expect(state().cursor).toBe(2));
  expect(queries()).toEqual([path('gap')]);
  await waitFor(() => expect(state().results.gap.rows).toEqual([{ gap: 6 }]));
});

test('custom SQL on a legacy server falls back conservatively while known extra and sparkline views stay targeted', async () => {
  http
    .mockResolvedValueOnce(
      ok({
        results: {
          gap: { widget_id: 'gap', rows: [{ gap: 4 }] },
          other: { widget_id: 'other', referenced_views: ['sales'] },
        },
      }),
    )
    .mockImplementation(async () => ok({ rows: [] }));
  start();
  await waitFor(() => expect(state().loading.size).toBe(0));
  refreshViews(new Set());
  expect(queries()).toEqual([]);
  refreshViews(new Set(['FEES', 'Daily']));
  expect(queries()).toEqual([path('gap'), path('extra'), path('spark')]);
  await waitFor(() => expect(state().loading.size).toBe(0));
});

test('a dataset update arriving before initial results cannot be overwritten by older bulk rows', async () => {
  let finish!: (data: Response) => void;
  http
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockImplementation(async (url) => {
      if (url === path('gap'))
        return ok({ widget_id: 'gap', rows: [{ gap: 9 }], referenced_views: ['actual', 'budget'] });
      return ok({ widget_id: 'other', rows: [], referenced_views: ['sales'] });
    });
  start();
  emit(['budget']);
  await waitFor(() => expect(state().results.gap?.rows).toEqual([{ gap: 9 }]));
  expect(queries()).toEqual([path('gap'), path('other')]);
  finish(ok({ results: { gap: { widget_id: 'gap', rows: [{ gap: 1 }] } } }));
  await waitFor(() => expect(state().loading.size).toBe(0));
  expect(state().results.gap.rows).toEqual([{ gap: 9 }]);
  refreshViews(new Set(['unrelated']));
  expect(queries()).toEqual([path('gap'), path('other')]);
});
