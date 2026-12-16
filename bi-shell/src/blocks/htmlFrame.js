// Runs inside the sandbox before the dashboard author's HTML. No ambient host access.
(() => {
  const channel = new MessageChannel();
  const port = channel.port1;
  const listeners = new Map();
  const pending = new Map();
  let id = 0;
  let canReference = false;
  let autoSubcardSeq = 0;
  const MAX_CAPTURE_HEIGHT = 4800;
  const MAX_RASTER_AREA = 12_000_000;
  const MAX_RASTER_DIM = 8192;
  const MAX_PNG_B64 = 14 * 1024 * 1024;
  const HOLD_DELAY_MS = 520;
  const HOLD_MOVE_TOLERANCE_PX = 9;
  const MENU_VISIBLE_MS = 6500;
  const INTERACTIVE_SELECTOR =
    'button, a, input, select, textarea, summary, [role="tab"], [role="button"], [role="menuitem"], [contenteditable], [data-bih-ref-ui]';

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
    getNode: (nodeId) => call('node', { id: nodeId }),
    getData: (nodeId) => call('data', { id: nodeId }),
    query: (query, filters) => call('query', { query, filters }),
    getModel: () => call('model'),
    writeDataset: (name, rows, revision) => call('dataset', { name, rows, revision }),
    upsertView: (name, sql, revision) => call('view', { name, sql, revision }),
    updateNode: (nodeId, patch, revision) => call('update', { id: nodeId, patch, revision }),
    createNode: (spec, revision) => call('create', { spec, revision }),
    editTree: (action, nodeId, options) => call('tree', { ...options, action, id: nodeId }),
    getFilters: () => call('filters'),
    setFilters: (filters) => call('setFilters', { filters }),
    setHeight: (px) => {
      const n = Math.round(Number(px));
      if (Number.isFinite(n) && n >= 120) {
        port.postMessage({ op: 'height', height: Math.min(n, 24000) });
      }
    },
    emit: (event, detail) => call('emit', { event, detail }),
    on,
  });

  function safePixelRatio(width, height, requested) {
    const base = Math.max(0.5, Math.min(2, Number(requested) || 2));
    if (!width || !height) return 1;
    const dimCap = MAX_RASTER_DIM / Math.max(width, height);
    const areaCap = Math.sqrt(MAX_RASTER_AREA / (width * height));
    const cap = Math.min(base, dimCap, areaCap);
    for (const step of [2, 1.5, 1]) {
      if (step <= cap + 1e-6) return step;
    }
    return Math.max(0.45, Math.floor(cap * 100) / 100);
  }

  function decodeSvgUrl(svgText) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      let blobUrl = '';
      const cleanup = () => {
        if (blobUrl) {
          try {
            URL.revokeObjectURL(blobUrl);
          } catch {}
          blobUrl = '';
        }
      };
      img.onload = () => {
        cleanup();
        resolve(img);
      };
      img.onerror = (err) => {
        cleanup();
        reject(err || new Error('svg-decode-failed'));
      };
      try {
        blobUrl = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' }));
        img.src = blobUrl;
      } catch {
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
      }
    });
  }

  function drawCropBanner(ctx, width, height, fullHeight, ratio) {
    const barH = Math.max(24, Math.round(28 * ratio));
    const grad = ctx.createLinearGradient(0, Math.max(0, height - barH * 2.2), 0, height);
    grad.addColorStop(0, 'rgba(255,255,255,0)');
    grad.addColorStop(0.55, 'rgba(248,250,252,0.88)');
    grad.addColorStop(1, 'rgba(241,245,249,0.98)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, Math.max(0, height - barH * 2.2), width, barH * 2.2);
    ctx.fillStyle = '#475569';
    ctx.font = `600 ${Math.max(11, Math.round(12 * ratio))}px system-ui, -apple-system, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`已截取可见区域（完整高度 ${Math.round(fullHeight)}px）`, width / 2, height - barH / 2);
  }

  function findElementBySubcardId(subcardId) {
    if (!subcardId) return null;
    try {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(subcardId) : subcardId.replace(/"/g, '\\"');
      return (
        document.querySelector(`[data-bih-subcard="${escaped}"]`) ||
        document.querySelector(`[data-bih-auto-subcard="${escaped}"]`)
      );
    } catch {
      return null;
    }
  }

  async function captureElement(target, opts = {}) {
    await document.fonts?.ready;
    const isBody = target === document.body;
    const rect = target.getBoundingClientRect();
    const rawWidth = Math.max(1, Math.ceil(isBody ? Math.max(innerWidth, target.scrollWidth) : rect.width));
    const rawHeight = Math.max(1, Math.ceil(isBody ? Math.max(innerHeight, target.scrollHeight) : rect.height));
    const reqHeight = Number(opts.cropHeight);
    const maxH = Number.isFinite(reqHeight) && reqHeight > 0 ? Math.min(MAX_CAPTURE_HEIGHT, reqHeight) : MAX_CAPTURE_HEIGHT;
    const cropped = rawHeight > maxH;
    const captureHeight = cropped ? Math.ceil(maxH) : rawHeight;
    const reqTop = Number(opts.cropTop);
    const cropTop = cropped && Number.isFinite(reqTop) && reqTop > 0 ? Math.min(Math.round(reqTop), Math.max(0, rawHeight - captureHeight)) : 0;

    const toSvg = window.htmlToImage?.toSvg;
    const toPng = window.htmlToImage?.toPng;
    const filter = (el) => !(el instanceof Element && el.hasAttribute('data-bih-ref-ui'));

    let ratio = safePixelRatio(rawWidth, captureHeight, opts.pixelRatio || 2);
    const styleOverride = {
      margin: '0',
      ...(cropTop ? { transform: `translateY(-${cropTop}px)`, transformOrigin: 'top left' } : {}),
    };

    if (typeof toSvg === 'function') {
      const svgDataUrl = await toSvg(target, {
        width: rawWidth,
        height: captureHeight,
        skipFonts: true,
        backgroundColor: '#ffffff',
        style: styleOverride,
        filter,
      });
      const comma = svgDataUrl.indexOf(',');
      const svgXml = comma >= 0 ? decodeURIComponent(svgDataUrl.slice(comma + 1)) : svgDataUrl;
      const img = await decodeSvgUrl(svgXml);

      for (let attempt = 0; attempt < 3; attempt++) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(rawWidth * ratio));
        canvas.height = Math.max(1, Math.round(captureHeight * ratio));
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no-canvas-ctx');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        if (cropped) drawCropBanner(ctx, canvas.width, canvas.height, rawHeight, ratio);
        const png = canvas.toDataURL('image/png');
        if (png.startsWith('data:image/png;base64,')) {
          if (png.length <= MAX_PNG_B64 || attempt === 2) {
            return { png, cropped, fullHeight: rawHeight };
          }
        }
        ratio = Math.max(0.45, Math.round(ratio * 0.7 * 100) / 100);
      }
    }

    if (typeof toPng === 'function') {
      const png = await toPng(target, {
        pixelRatio: ratio,
        width: rawWidth,
        height: captureHeight,
        skipFonts: true,
        backgroundColor: '#ffffff',
        style: styleOverride,
        filter,
      });
      return { png, cropped, fullHeight: rawHeight };
    }
    throw new Error('capture-unavailable');
  }

  function cleanText(raw, limit) {
    return String(raw || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit);
  }

  function extractTitle(el) {
    const attrTitle = el.getAttribute('data-bih-title') || el.getAttribute('aria-label');
    if (attrTitle && cleanText(attrTitle, 80)) return cleanText(attrTitle, 80);
    const heading = el.querySelector(
      'h1, h2, h3, h4, .card-t, .kpi-t, .kpi-head, .sec-t, .title, legend, summary',
    );
    if (heading) {
      const clone = heading.cloneNode(true);
      clone.querySelectorAll?.('button, .tip, .badge, [data-bih-ref-ui]').forEach((n) => n.remove());
      const t = cleanText(clone.textContent, 64);
      if (t) return t;
    }
    return '';
  }

  function extractSummary(el) {
    const parts = [];
    let total = 0;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (total < 640 && walker.nextNode()) {
      const node = walker.currentNode;
      const parentEl = node.parentElement;
      if (!parentEl || parentEl.closest('script, style, noscript, [hidden], [data-bih-ref-ui], dialog:not([open])')) {
        continue;
      }
      const txt = cleanText(node.textContent, 160);
      if (!txt) continue;
      parts.push(txt);
      total += txt.length + 1;
    }
    return parts.join(' ').slice(0, 640);
  }

  function isExcludedAutoContainer(el) {
    if (!el || el === document.body || el === document.documentElement) return true;
    const id = (el.id || '').toLowerCase();
    if (['main', 'app', 'root', 'topbar', 'controls', 'filters'].includes(id)) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/\b(topbar|controls|filters|wrap|page|container|tabs|sec-tabs)\b/i.test(cls)) return true;
    const rect = el.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 40) return true;
    return false;
  }

  function resolveSubcard(startEl) {
    if (!(startEl instanceof Element)) return null;
    const explicit = startEl.closest('[data-bih-subcard]');
    if (explicit) {
      const subId = cleanText(explicit.getAttribute('data-bih-subcard'), 120);
      if (subId) {
        return {
          el: explicit,
          info: {
            id: subId,
            title: extractTitle(explicit) || subId,
            summary: extractSummary(explicit),
          },
        };
      }
    }
    const candidates =
      'section[aria-label], article, [class~="card"], [class~="kpi"], [class*="kpi-card"], [class*="chart-card"], [class*="metric-card"], [role="region"][aria-label]';
    let cur = startEl.closest(candidates);
    while (cur) {
      if (!isExcludedAutoContainer(cur)) {
        const title = extractTitle(cur);
        if (title) {
          let autoId = cur.getAttribute('data-bih-auto-subcard');
          if (!autoId) {
            autoId = (cur.id && cleanText(cur.id, 60)) || `subcard_${++autoSubcardSeq}`;
            cur.setAttribute('data-bih-auto-subcard', autoId);
          }
          return {
            el: cur,
            info: {
              id: autoId,
              title,
              summary: extractSummary(cur),
            },
          };
        }
      }
      cur = cur.parentElement ? cur.parentElement.closest(candidates) : null;
    }
    return null;
  }

  let activeMenu = null;
  let activeHighlight = null;
  let menuTimer = 0;

  function clearRefUi() {
    if (menuTimer) {
      clearTimeout(menuTimer);
      menuTimer = 0;
    }
    if (activeMenu) {
      activeMenu.remove();
      activeMenu = null;
    }
    if (activeHighlight) {
      activeHighlight.remove();
      activeHighlight = null;
    }
  }

  function ensureRefStyles() {
    if (document.getElementById('bih-ref-ui-style')) return;
    const style = document.createElement('style');
    style.id = 'bih-ref-ui-style';
    style.setAttribute('data-bih-ref-ui', '');
    style.textContent = `
      .bih-sub-highlight {
        position: fixed;
        pointer-events: none;
        z-index: 2147483640;
        border: 2px solid #2563eb;
        border-radius: 10px;
        background: rgba(37, 99, 235, 0.05);
        box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
        transition: opacity .12s ease;
      }
      .bih-sub-menu {
        position: fixed;
        z-index: 2147483645;
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 156px;
        max-width: 260px;
        padding: 5px;
        background: #ffffff;
        color: #1e293b;
        border: 1px solid #cbd5e1;
        border-radius: 10px;
        box-shadow: 0 10px 28px rgba(15, 23, 42, 0.18);
        font: 12.5px/1.4 system-ui, -apple-system, sans-serif;
      }
      .bih-sub-menu-head {
        padding: 4px 8px 5px;
        font-size: 11px;
        font-weight: 600;
        color: #64748b;
        border-bottom: 1px solid #e2e8f0;
        margin-bottom: 2px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bih-sub-menu button {
        appearance: none;
        border: 0;
        background: transparent;
        color: #0f172a;
        text-align: left;
        padding: 6px 8px;
        border-radius: 6px;
        font: 500 12.5px/1.35 system-ui, -apple-system, sans-serif;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .bih-sub-menu button:hover {
        background: #eff6ff;
        color: #1d4ed8;
      }
      .bih-sub-menu button:disabled {
        opacity: 0.55;
        cursor: wait;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function openRefMenu(match, anchorX, anchorY, fromHold) {
    clearRefUi();
    ensureRefStyles();

    const targetEl = match ? match.el : document.body;
    if (match) {
      const r = targetEl.getBoundingClientRect();
      const box = document.createElement('div');
      box.className = 'bih-sub-highlight';
      box.setAttribute('data-bih-ref-ui', '');
      box.style.left = `${Math.max(0, r.left - 2)}px`;
      box.style.top = `${Math.max(0, r.top - 2)}px`;
      box.style.width = `${Math.max(0, r.width + 4)}px`;
      box.style.height = `${Math.max(0, r.height + 4)}px`;
      document.body.appendChild(box);
      activeHighlight = box;
    }

    const menu = document.createElement('div');
    menu.className = 'bih-sub-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-bih-ref-ui', '');

    const head = document.createElement('div');
    head.className = 'bih-sub-menu-head';
    head.textContent = match ? `子卡片 · ${match.info.title}` : '当前 HTML 卡片';
    menu.appendChild(head);

    const btnRef = document.createElement('button');
    btnRef.type = 'button';
    btnRef.setAttribute('role', 'menuitem');
    btnRef.textContent = match ? '引用此子卡片' : '引用此卡片';

    const btnShot = document.createElement('button');
    btnShot.type = 'button';
    btnShot.setAttribute('role', 'menuitem');
    btnShot.textContent = '引用并截图';

    const submit = async (withScreenshot) => {
      const subcard = match ? match.info : null;
      if (!withScreenshot) {
        clearRefUi();
        port.postMessage({ op: 'reference', subcard, withScreenshot: false });
        return;
      }
      btnRef.disabled = true;
      btnShot.disabled = true;
      btnShot.textContent = '正在截图…';
      clearRefUi();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      try {
        const cap = await captureElement(targetEl, { pixelRatio: 2 });
        port.postMessage({
          op: 'reference',
          subcard,
          withScreenshot: true,
          png: cap.png,
          cropped: cap.cropped,
          fullHeight: cap.fullHeight,
        });
      } catch (err) {
        port.postMessage({
          op: 'reference',
          subcard,
          withScreenshot: true,
          captureError: String(err),
        });
      }
    };

    btnRef.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void submit(false);
    });
    btnShot.addEventListener('click', (ev) => {
      ev.stopPropagation();
      void submit(true);
    });

    menu.appendChild(btnRef);
    menu.appendChild(btnShot);
    document.body.appendChild(menu);
    activeMenu = menu;

    const mw = menu.offsetWidth || 176;
    const mh = menu.offsetHeight || 96;
    let x = anchorX;
    let y = anchorY;
    if (fromHold && match) {
      const r = targetEl.getBoundingClientRect();
      x = r.right - mw - 8;
      y = r.top + 8;
    }
    x = Math.max(8, Math.min(x, Math.max(8, innerWidth - mw - 8)));
    y = Math.max(8, Math.min(y, Math.max(8, innerHeight - mh - 8)));
    menu.style.left = `${Math.round(x)}px`;
    menu.style.top = `${Math.round(y)}px`;

    menuTimer = setTimeout(() => clearRefUi(), MENU_VISIBLE_MS);
  }

  // Right-click reference inside HtmlCard (keeps native copy when text is selected).
  addEventListener(
    'contextmenu',
    (e) => {
      if (!canReference) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable], [data-bih-ref-ui]')) {
        return;
      }
      const sel = window.getSelection?.()?.toString().trim();
      if (sel) return;
      e.preventDefault();
      e.stopPropagation();
      const match = resolveSubcard(e.target);
      openRefMenu(match, e.clientX, e.clientY, false);
    },
    true,
  );

  // Option/Alt + Click quick trigger.
  addEventListener(
    'click',
    (e) => {
      if (activeMenu && !(e.target instanceof Element && e.target.closest('[data-bih-ref-ui]'))) {
        clearRefUi();
      }
      if (canReference && e.altKey && e.button === 0) {
        if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable], [data-bih-ref-ui]')) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        const match = resolveSubcard(e.target);
        openRefMenu(match, e.clientX, e.clientY, false);
        return;
      }
      if (e.target instanceof Element && e.target.closest?.('a[href]')) e.preventDefault();
    },
    true,
  );

  // Press-and-hold 520ms trigger for trackpad/touch.
  let holdState = null;
  let suppressNextClick = false;
  function cancelHold() {
    if (holdState) {
      clearTimeout(holdState.timer);
      holdState = null;
    }
  }
  addEventListener(
    'pointerdown',
    (e) => {
      if (activeMenu && !(e.target instanceof Element && e.target.closest('[data-bih-ref-ui]'))) {
        clearRefUi();
      }
      if (!canReference || e.isPrimary === false || e.button > 0 || e.altKey) return;
      if (!(e.target instanceof Element) || e.target.closest(INTERACTIVE_SELECTOR)) return;
      cancelHold();
      const target = e.target;
      const startX = e.clientX;
      const startY = e.clientY;
      const pointerId = e.pointerId;
      holdState = {
        pointerId,
        startX,
        startY,
        fired: false,
        timer: setTimeout(() => {
          if (!holdState || holdState.pointerId !== pointerId) return;
          holdState.fired = true;
          suppressNextClick = true;
          setTimeout(() => {
            suppressNextClick = false;
          }, 500);
          const match = resolveSubcard(target);
          openRefMenu(match, startX, startY, true);
        }, HOLD_DELAY_MS),
      };
    },
    true,
  );
  addEventListener(
    'pointermove',
    (e) => {
      if (!holdState || e.pointerId !== holdState.pointerId) return;
      if (Math.hypot(e.clientX - holdState.startX, e.clientY - holdState.startY) > HOLD_MOVE_TOLERANCE_PX) {
        cancelHold();
      }
    },
    true,
  );
  addEventListener(
    'pointerup',
    (e) => {
      if (holdState && e.pointerId === holdState.pointerId) cancelHold();
    },
    true,
  );
  addEventListener(
    'pointercancel',
    () => cancelHold(),
    true,
  );
  addEventListener(
    'click',
    (e) => {
      if (!suppressNextClick) return;
      if (e.target instanceof Element && e.target.closest('[data-bih-ref-ui]')) return;
      suppressNextClick = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
  addEventListener('scroll', () => clearRefUi(), true);

  port.onmessage = async ({ data }) => {
    if (data.capture) {
      clearRefUi();
      try {
        const targetEl = data.subcardId ? findElementBySubcardId(data.subcardId) || document.body : document.body;
        const cap = await captureElement(targetEl, {
          pixelRatio: data.pixelRatio,
          cropTop: data.cropTop,
          cropHeight: data.cropHeight,
        });
        port.postMessage({
          capture: data.capture,
          png: cap.png,
          cropped: cap.cropped,
          fullHeight: cap.fullHeight,
        });
      } catch (err) {
        port.postMessage({ capture: data.capture, error: String(err) });
      }
    } else if (data.event === '__bih_config') {
      canReference = Boolean(data.detail?.canReference);
      if (!canReference) clearRefUi();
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
      if (e.key === 'Escape') {
        if (activeMenu) {
          clearRefUi();
          return;
        }
        port.postMessage({ op: 'exit' });
      }
    },
    true,
  );
  parent.postMessage({ type: 'bih-card-ready' }, '*', [channel.port2]);
})();
