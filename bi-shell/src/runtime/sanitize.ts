import { marked } from 'marked';

const ALLOWED_ELEMENTS = [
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
const ALLOWED_ATTRS = ['class'];

type DOMPurifyLike = {
  sanitize: (dirty: string, cfg: Record<string, unknown>) => string;
};

let domPurifyPromise: Promise<DOMPurifyLike> | null = null;

function loadDOMPurify(): Promise<DOMPurifyLike> {
  domPurifyPromise ??= import('dompurify').then((mod) => (mod.default ?? mod) as unknown as DOMPurifyLike);
  return domPurifyPromise;
}

/**
 * Render Markdown safely via native Sanitizer API (`Element.prototype.setHTML`)
 * with dynamic DOMPurify fallback matching native sanitizer semantics.
 */
export async function renderSafeMarkdownInto(el: HTMLElement, markdown: string): Promise<void> {
  const rawHtml = await marked.parse(markdown || '', { async: true, gfm: true, breaks: true });
  if ('setHTML' in Element.prototype) {
    (el as HTMLElement & { setHTML: (html: string, opts?: unknown) => void }).setHTML(rawHtml, {
      sanitizer: { elements: ALLOWED_ELEMENTS, attributes: ALLOWED_ATTRS },
    });
  } else {
    const DOMPurify = await loadDOMPurify();
    el.innerHTML = DOMPurify.sanitize(rawHtml, {
      ALLOWED_TAGS: [...ALLOWED_ELEMENTS, '#text'],
      ALLOWED_ATTR: ALLOWED_ATTRS,
      ALLOW_ARIA_ATTR: false,
      ALLOW_DATA_ATTR: false,
      KEEP_CONTENT: false,
    });
  }
}
