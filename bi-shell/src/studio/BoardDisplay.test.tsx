// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { apiFetch } from '../platform/bridge';
import { BoardDisplay } from './BoardDisplay';
import { useCanvas } from './canvasStore';

vi.mock('../platform/bridge', () => ({ embedded: undefined, apiFetch: vi.fn(), apiUrl: (url: string) => url }));
const http = vi.mocked(apiFetch);
const did = 'a'.repeat(32);
const snapshot = {
  project_id: 'sales',
  document_id: did,
  change_cursor: 24,
  revisions: {},
  metadata_revision: 'v1',
  page: { title: '收入差异', widgets: [], global_filters: [], theme: 'exec_brief', template: 'monitor' },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  http.mockReset();
});

test('a failed display load can be retried without binding a different board or leaving a subscription behind', async () => {
  const close = vi.fn();
  vi.stubGlobal(
    'EventSource',
    class {
      close = close;
    },
  );
  http
    .mockResolvedValueOnce(Response.json({ ...snapshot, document_id: 'b'.repeat(32) }))
    .mockResolvedValueOnce(Response.json(snapshot));
  const { unmount } = render(<BoardDisplay projectId="sales" documentId={did} />);
  await screen.findByRole('alert');
  expect(useCanvas.getState().documentId).toBe('');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(document.title).toContain('收入差异'));
  expect(useCanvas.getState().documentId).toBe(did);
  expect(http.mock.calls.map(([url]) => url)).toEqual(
    Array(2).fill('/api/projects/sales/documents/' + did + '/canvas/display'),
  );
  unmount();
  expect(close).toHaveBeenCalledTimes(1);
  expect(useCanvas.getState().page).toBeNull();
});

test('a late snapshot cannot attach a board after the display closes', async () => {
  let resolve!: (r: Response) => void;
  http.mockReturnValueOnce(
    new Promise<Response>((done) => {
      resolve = done;
    }),
  );
  const { unmount } = render(<BoardDisplay projectId="sales" documentId={did} />);
  const signal = http.mock.calls[0][1]?.signal;
  unmount();
  expect(signal?.aborted).toBe(true);
  const response = Response.json(snapshot);
  resolve(response);
  await waitFor(() => expect(response.bodyUsed).toBe(true));
  expect(useCanvas.getState().documentId).toBe('');
});
