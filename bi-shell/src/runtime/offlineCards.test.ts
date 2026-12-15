import { expect, test } from 'vitest';
import type { PageSpec } from '../types';
import { editOffline } from './offlineCards';

const page: PageSpec = {
  version: 1,
  template: 'monitor',
  theme: 'exec_brief',
  project_id: 'synthetic',
  title: '年度收入',
  global_filters: [],
  insights: {},
  widgets: [
    { id: 'report', type: 'text', title: '费用' },
    { id: 'heading', type: 'card', hero_card: true, title: '年度收入', style: { padding: 24 } },
  ],
};

test('offline header edits keep the card and page text in sync and leave the archive intact', () => {
  const patch = { title: '季度收入', subtitle: '实际与预算', style: { margin: 12 } };
  const result = editOffline(page, 'update', { id: 'heading', patch });
  expect(result.page.title).toBe(patch.title);
  expect(result.page.subtitle).toBe(patch.subtitle);
  expect(result.page.widgets[1]).toMatchObject({ ...patch, style: { margin: 12, padding: 24 } });
  expect(result.page.widgets[0]).toBe(page.widgets[0]);
  expect(page.widgets[1].title).toBe('年度收入');
  expect(page.title).toBe('年度收入');
});

test('offline scripts cannot disguise or restructure the fixed header', () => {
  for (const action of ['move', 'copy', 'delete'])
    expect(() => editOffline(page, 'tree', { id: 'heading', action })).toThrow();
  expect(() => editOffline(page, 'update', { id: 'report', patch: { hero_card: true } })).toThrow();
  expect(() => editOffline(page, 'tree', { id: 'report', action: 'move', parent_id: 'heading' })).toThrow();
  expect(() => editOffline(page, 'update', { id: 'heading', patch: { title: '' } })).toThrow();
});
