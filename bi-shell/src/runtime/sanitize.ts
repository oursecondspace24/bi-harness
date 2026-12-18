import { marked } from 'marked';

const ALLOWED_ELEMENTS = [
  'a',
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'code',
  'pre',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'blockquote',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'hr',
  'span',
];
const ALLOWED_ATTRS = ['class', 'href', 'title', 'target', 'rel'];

const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|#)/i;
const SAFE_IMAGE_SRC_RE = /^(?:data:image\/(?:png|webp|jpeg|gif|avif);base64,[A-Za-z0-9+/=\s]+|assets\/[a-f0-9]{64}\.[a-z0-9]{1,8})$/i;

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_HREF_RE.test(trimmed)) return null;
  if (/[\u0000-\u001f]/.test(trimmed)) return null;
  return trimmed;
}

export function safeImageSrc(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return SAFE_IMAGE_SRC_RE.test(trimmed) ? trimmed : null;
}

type DOMPurifyLike = {
  sanitize: (dirty: string, cfg: Record<string, unknown>) => string;
};

let domPurifyPromise: Promise<DOMPurifyLike> | null = null;
let domPurifySync: DOMPurifyLike | null = null;
const markdownHtmlCache = new Map<string, string>();
const MAX_MD_CACHE = 400;

function loadDOMPurify(): Promise<DOMPurifyLike> {
  domPurifyPromise ??= import('dompurify').then((mod) => {
    const inst = (mod.default ?? mod) as unknown as DOMPurifyLike;
    domPurifySync = inst;
    return inst;
  });
  return domPurifyPromise;
}

// Warm up DOMPurify eagerly so subsequent session switches render Markdown synchronously without blank-frame flash.
void loadDOMPurify();

function hardenLinksHtml(cleanHtml: string): string {
  if (typeof document === 'undefined') return cleanHtml;
  const box = document.createElement('div');
  box.innerHTML = cleanHtml;
  hardenLinks(box);
  return box.innerHTML;
}

export function renderSafeMarkdownSync(markdown: string): string | null {
  const key = markdown || '';
  const hit = markdownHtmlCache.get(key);
  if (hit !== undefined) return hit;
  if (!domPurifySync) return null;
  const rawHtml = marked.parse(key, { async: false, gfm: true, breaks: true });
  if (typeof rawHtml !== 'string') return null;
  const clean = domPurifySync.sanitize(rawHtml, {
    ALLOWED_TAGS: [...ALLOWED_ELEMENTS, '#text'],
    ALLOWED_ATTR: ALLOWED_ATTRS,
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math'],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    KEEP_CONTENT: true,
  });
  const hardened = hardenLinksHtml(clean);
  if (markdownHtmlCache.size >= MAX_MD_CACHE) {
    const first = markdownHtmlCache.keys().next().value;
    if (first !== undefined) markdownHtmlCache.delete(first);
  }
  markdownHtmlCache.set(key, hardened);
  return hardened;
}

function hardenLinks(container: HTMLElement): void {
  for (const anchor of Array.from(container.querySelectorAll('a'))) {
    const clean = safeHref(anchor.getAttribute('href'));
    if (!clean) {
      anchor.replaceWith(document.createTextNode(anchor.textContent || ''));
      continue;
    }
    anchor.setAttribute('href', clean);
    if (clean.startsWith('#')) {
      anchor.removeAttribute('target');
      anchor.removeAttribute('rel');
    } else {
      anchor.setAttribute('target', '_blank');
      anchor.setAttribute('rel', 'noopener noreferrer');
    }
  }
}

/**
 * Render Markdown safely via DOMPurify / native Sanitizer API with strict link-scheme enforcement.
 * Preserves inner text when disallowed links or tags are stripped.
 */
export async function renderSafeMarkdownInto(
  el: HTMLElement,
  markdown: string,
  isCancelled?: () => boolean,
): Promise<void> {
  const rawHtml = await marked.parse(markdown || '', { async: true, gfm: true, breaks: true });
  if (isCancelled?.()) return;
  const DOMPurify = await loadDOMPurify();
  if (isCancelled?.()) return;
  const clean = DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS: [...ALLOWED_ELEMENTS, '#text'],
    ALLOWED_ATTR: ALLOWED_ATTRS,
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math'],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    KEEP_CONTENT: true,
  });
  if (isCancelled?.()) return;
  el.innerHTML = clean;
  hardenLinks(el);
}
