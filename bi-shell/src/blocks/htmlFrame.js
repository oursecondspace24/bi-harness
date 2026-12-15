// Runs inside the sandbox before the dashboard author's HTML. No ambient host access.
(() => {
  const channel = new MessageChannel();
  const port = channel.port1;
  const listeners = new Map();
  const pending = new Map();
  let id = 0;
  const call = (op, args = {}) =>
    new Promise((resolve, reject) => {
      const seq = ++id;
      pending.set(seq, { resolve, reject });
      port.postMessage({ seq, op, args });
    });
  const on = (event, fn) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event)?.delete(fn);
  };
  window.bih = Object.freeze({
    getBoard: () => call('board'),
    getNode: (id) => call('node', { id }),
    getData: (id) => call('data', { id }),
    query: (query, filters) => call('query', { query, filters }),
    getModel: () => call('model'),
    writeDataset: (name, rows, revision) => call('dataset', { name, rows, revision }),
    upsertView: (name, sql, revision) => call('view', { name, sql, revision }),
    updateNode: (id, patch, revision) => call('update', { id, patch, revision }),
    createNode: (spec, revision) => call('create', { spec, revision }),
    editTree: (action, id, options) => call('tree', { ...options, action, id }),
    getFilters: () => call('filters'),
    setFilters: (filters) => call('setFilters', { filters }),
    emit: (event, detail) => call('emit', { event, detail }),
    on,
  });
  const toPng = window.htmlToImage.toPng;
  port.onmessage = async ({ data }) => {
    if (data.capture) {
      try {
        await document.fonts.ready;
        const png = await toPng(document.body, {
          pixelRatio: data.pixelRatio,
          width: innerWidth,
          height: innerHeight,
          skipFonts: true,
        });
        port.postMessage({ capture: data.capture, png });
      } catch {
        port.postMessage({ capture: data.capture });
      }
    } else if (data.event) {
      for (const fn of listeners.get(data.event) || []) fn(data.detail);
    } else {
      const job = pending.get(data.seq);
      pending.delete(data.seq);
      if (!job) return;
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data.value);
    }
  };
  addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') port.postMessage({ op: 'exit' });
    },
    true,
  );
  addEventListener(
    'click',
    (e) => {
      if (e.target.closest?.('a[href]')) e.preventDefault();
    },
    true,
  );
  parent.postMessage({ type: 'bih-card-ready' }, '*', [channel.port2]);
})();
