// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StudioCanvas, cardPlacement } from './StudioCanvas';
import { clearCanvas, setCanvas, useCanvas } from './canvasStore';
import type { PageSpec, WidgetSpec } from '../types';

const outer: WidgetSpec = { id: 'outer', type: 'card', title: 'Parent', style: { padding: 0, margin: 8 } };
const inner: WidgetSpec = { id: 'inner', type: 'layout', title: 'Container', parent_id: 'outer', layout: 'stack' };
const child: WidgetSpec = { id: 'child', type: 'text', title: 'Leaf', parent_id: 'inner', text: 'Click here' };
const aside: WidgetSpec = { id: 'aside', type: 'text', title: 'Outside' };
const input: WidgetSpec = { id: 'filter', type: 'input', title: 'Search', parent_id: 'outer', input_type: 'text' };
const page: PageSpec = {
  project_id: 'p',
  version: 1,
  template: 'monitor',
  theme: 'exec_brief',
  title: 'Sales',
  global_filters: [],
  insights: {},
  widgets: [outer, aside, inner, child, input],
};
const props = { inspect: vi.fn(), reference: vi.fn(), catalog: vi.fn(), custom: {} };
const node = (id: string) => document.querySelector<HTMLElement>(`[data-widget-id="${id}"]`)!;
beforeEach(() => {
  setCanvas({ pid: 'p', page, byId: Object.fromEntries(page.widgets.map((w) => [w.id, w])) });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  Element.prototype.scrollIntoView ??= vi.fn();
});
afterEach(() => {
  cleanup();
  clearCanvas();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
test('raw view shares the interactive tree without editor chrome or duplicate ids', () => {
  setCanvas({ editing: true, focus: true, selected: 'outer', loading: new Set(['child']) });
  render(<StudioCanvas {...props} />);
  expect(document.querySelectorAll('[data-widget-id]')).toHaveLength(5);
  expect(
    document.querySelector('[data-editor-only],.studio-frame,.frame-tools,.canvas-tools,.bih-loading-badge'),
  ).toBeNull();
  expect(node('outer').contains(node('inner'))).toBe(true);
  expect(node('outer').style.padding).toBe('0px');
  expect(node('outer').style.margin).toBe('8px');
  expect(node('child').style.margin).toBe('');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'north' } });
  expect(useCanvas.getState().filters).toEqual({ filter: 'north' });
});
test('editing selects deepest card; breadcrumb selects descendants even with no padding', () => {
  render(<StudioCanvas {...props} />);
  fireEvent.click(screen.getByText('Click here'));
  expect(useCanvas.getState().selected).toBeNull();
  fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
  fireEvent.click(screen.getByText('Click here'));
  expect(useCanvas.getState().selected).toBe('child');
  expect(node('outer').classList.contains('chosen')).toBe(false);
  expect(document.querySelectorAll('.frame-tools')).toHaveLength(1);
  fireEvent.click(screen.getByText('@ 引用'));
  expect(props.reference).toHaveBeenCalledWith(child);
  const path = screen.getByRole('navigation', { name: '卡片路径' });
  fireEvent.click(within(path).getByText('Parent'));
  expect(useCanvas.getState().selected).toBe('outer');
  expect(node('child').classList.contains('in-selection')).toBe(true);
  expect(node('inner').classList.contains('in-selection')).toBe(true);
  expect(node('aside').classList.contains('in-selection')).toBe(false);
  fireEvent.click(screen.getByText('完成编辑'));
  expect(document.querySelector('.frame-tools')).toBeNull();
});
test('unavailable data replaces only the disconnected child, not its siblings', () => {
  render(<StudioCanvas {...props} />);
  act(() => setCanvas({ results: { child: { widget_id: 'child', kind: 'missing', error: '待重连：销售表' } } }));
  expect(within(node('child')).getByText('待重连：销售表')).toBeDefined();
  expect(screen.getByText('Outside')).toBeDefined();
  expect(screen.getByRole('textbox')).toBeDefined();
});

test('drop edges sort siblings while the center nests cards only in containers', () => {
  const at = (clientY: number, target: WidgetSpec) =>
    cardPlacement(
      {
        activatorEvent: new MouseEvent('mousedown', { clientY }),
        delta: { x: 0, y: 0 },
        over: {
          id: target.id,
          disabled: false,
          data: { current: {} },
          rect: { top: 20, left: 0, right: 100, bottom: 120, width: 100, height: 100 },
        },
      },
      target,
    );
  expect(at(25, outer)).toBe('before');
  expect(at(69, outer)).toBe('inside');
  expect(at(115, outer)).toBe('after');
  expect(at(69, child)).toBe('before');
  expect(at(79, child)).toBe('after');
});
