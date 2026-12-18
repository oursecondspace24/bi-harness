import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type ClipboardEvent as ReactClipboardEvent,
} from 'react';
import { Compartment, EditorState, Prec, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  placeholder as cmPlaceholder,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';

export interface CardMentionInfo {
  widgetId: string;
  title: string;
  subcardTitle?: string | null;
}

export interface ComposerConfig {
  knownCommands: ReadonlySet<string>;
  leadingOnlyCommands: ReadonlySet<string>;
  knownFiles: ReadonlySet<string>;
  card: CardMentionInfo | null;
  capturingShot: boolean;
  onCaptureShot?: () => void;
  onRemoveCard?: () => void;
  onRemoveFile?: (filePath: string) => void;
}

export interface MarkdownComposerHandle {
  focus: () => void;
  getValue: () => string;
  getSelection: () => { start: number; end: number };
  setSelection: (start: number, end?: number) => void;
  replaceRange: (from: number, to: number, insert: string, nextCaret?: number) => void;
  insertAtCursor: (insert: string) => void;
}

export interface MarkdownComposerProps {
  value: string;
  placeholder?: string;
  ariaLabel?: string;
  darkTheme?: boolean;
  knownCommands: ReadonlySet<string>;
  leadingOnlyCommands: ReadonlySet<string>;
  knownFiles: ReadonlySet<string>;
  card: CardMentionInfo | null;
  capturingShot?: boolean;
  onChange: (value: string, cursor: number) => void;
  onCursorChange?: (cursor: number) => void;
  onKeyDown?: (e: KeyboardEvent, handle: MarkdownComposerHandle) => boolean | void;
  onPasteImage?: (e: ReactClipboardEvent<HTMLDivElement>) => void;
  onCaptureShot?: () => void;
  onRemoveCard?: () => void;
  onRemoveFile?: (filePath: string) => void;
}

// Keep offsets aligned with backend prompt token boundaries.
export function maskLiteralSpans(text: string): string {
  const literal = /(`+|~{3,})[\s\S]*?(?:\1|$)|(?:https?|ftp|file):\/\/[^\s，。；！？]+/gi;
  return text.replace(literal, (part) => '\0'.repeat(part.length));
}

export function isSlashInPath(prefix: string): boolean {
  if (/(?:^|\b)(?:https?|ftp|file|mailto|[a-z]):$/i.test(prefix)) return true;
  return /[\p{Script=Han}。]$/u.test(prefix) && /[/\\@][^\s，。；！？]*$/u.test(prefix);
}

export function formatFileMention(filePath: string): string {
  return /\s/.test(filePath) ? `@"${filePath}"` : `@${filePath}`;
}

export function formatCardMention(card: CardMentionInfo): string {
  const label = card.subcardTitle ? `${card.title} › ${card.subcardTitle}` : card.title;
  return `@[卡片:${label.replace(/[\]\r\n]/g, '')}]`;
}

export interface TokenSpan {
  from: number;
  to: number;
  kind: 'slash' | 'file' | 'card';
  value: string;
}

const SLASH_PATTERN =
  /(^|[\s([{,，:：;；!?！？。]|\p{Script=Han})(\/[\p{L}\p{N}_.-]+)(?<!\.)(?=$|[\s)\]},!?:;，：；！？。]|\.(?![\p{L}\p{N}_.-]))/gu;

const CARD_PATTERN = /@\[卡片:([^\]\r\n]+)\]/g;

export function findSlashTokens(
  text: string,
  knownCommands: ReadonlySet<string>,
  leadingOnlyCommands: ReadonlySet<string>,
): TokenSpan[] {
  const prose = maskLiteralSpans(text);
  const out: TokenSpan[] = [];
  for (const match of prose.matchAll(SLASH_PATTERN)) {
    const cmd = match[2].toLowerCase();
    if (!knownCommands.has(cmd)) continue;
    const from = match.index! + match[1].length;
    const prefix = prose.slice(0, from);
    if (isSlashInPath(prefix) || (leadingOnlyCommands.has(cmd) && prefix.trim())) continue;
    out.push({ from, to: from + match[2].length, kind: 'slash', value: match[2] });
  }
  return out;
}

export function findCardTokens(text: string): TokenSpan[] {
  const prose = maskLiteralSpans(text);
  const out: TokenSpan[] = [];
  for (const match of prose.matchAll(CARD_PATTERN)) {
    const from = match.index!;
    out.push({ from, to: from + match[0].length, kind: 'card', value: match[1] });
  }
  return out;
}

export function findInlineFileTokens(text: string, knownFiles: ReadonlySet<string>): TokenSpan[] {
  if (!knownFiles.size) return [];
  const prose = maskLiteralSpans(text);
  const out: TokenSpan[] = [];
  // Sort longest paths first so parent dirs never shadow deeper file paths.
  const sorted = [...knownFiles].sort((a, b) => b.length - a.length);
  const occupied: Array<[number, number]> = [];
  const overlaps = (a: number, b: number) => occupied.some(([s, e]) => a < e && b > s);

  for (const filePath of sorted) {
    const token = formatFileMention(filePath);
    let idx = prose.indexOf(token);
    while (idx !== -1) {
      const end = idx + token.length;
      const before = idx > 0 ? prose[idx - 1] : '';
      const after = end < prose.length ? prose[end] : '';
      const validBefore = !before || !/[A-Za-z0-9_.]/.test(before);
      const validAfter =
        !after || /[\s)\]},.!?:;，。：；！？、]/.test(after) || token.endsWith('"');
      if (validBefore && validAfter && !overlaps(idx, end)) {
        occupied.push([idx, end]);
        out.push({ from: idx, to: end, kind: 'file', value: filePath });
      }
      idx = prose.indexOf(token, idx + 1);
    }
  }
  return out.sort((a, b) => a.from - b.from);
}

export function extractInlineFileRefs(text: string, knownFiles: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const tok of findInlineFileTokens(text, knownFiles)) {
    if (!seen.has(tok.value)) {
      seen.add(tok.value);
      ordered.push(tok.value);
    }
  }
  return ordered;
}

/** Convert composer raw markdown (with inline @[卡片:...] markers) into clean prompt text preserving exact flow. */
export function serializeComposerMessage(text: string): string {
  return text.replace(CARD_PATTERN, (_m, label: string) => `@${label}`).trim();
}

export function upsertCardMentionInText(text: string, card: CardMentionInfo | null, caret?: number): { text: string; caret: number } {
  const existing = findCardTokens(text);
  if (!card) {
    if (!existing.length) return { text, caret: caret ?? text.length };
    let next = text;
    let nextCaret = caret ?? text.length;
    for (let i = existing.length - 1; i >= 0; i--) {
      const { from, to } = existing[i];
      const eatSpace = next[to] === ' ' ? 1 : 0;
      next = next.slice(0, from) + next.slice(to + eatSpace);
      if (nextCaret > from) nextCaret = Math.max(from, nextCaret - (to - from + eatSpace));
    }
    return { text: next, caret: nextCaret };
  }
  const marker = formatCardMention(card);
  if (existing.length) {
    const first = existing[0];
    let next = text.slice(0, first.from) + marker + text.slice(first.to);
    // Remove any duplicate card markers if pasted
    for (let i = existing.length - 1; i >= 1; i--) {
      const shift = marker.length - (first.to - first.from);
      const f = existing[i].from + shift;
      const t = existing[i].to + shift;
      next = next.slice(0, f) + next.slice(t);
    }
    return { text: next, caret: first.from + marker.length };
  }
  const pos = Math.max(0, Math.min(caret ?? text.length, text.length));
  const needsLead = pos > 0 && !/[\s([{,，:：;；]/.test(text[pos - 1]);
  const needsTrail = pos >= text.length || !/[\s)\]},.!?:;，。：；！？]/.test(text[pos]);
  const insert = (needsLead ? ' ' : '') + marker + (needsTrail ? ' ' : '');
  const next = text.slice(0, pos) + insert + text.slice(pos);
  return { text: next, caret: pos + insert.length };
}

class FileTokenWidget extends WidgetType {
  constructor(
    readonly filePath: string,
    readonly onRemove?: (filePath: string) => void,
  ) {
    super();
  }
  eq(other: FileTokenWidget): boolean {
    return other.filePath === this.filePath;
  }
  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-tok-file';
    span.dataset.bihToken = 'file';
    span.dataset.filePath = this.filePath;
    span.title = this.filePath;

    const icon = document.createElement('span');
    icon.className = 'cm-tok-prefix';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '@';

    const label = document.createElement('span');
    label.className = 'cm-tok-label';
    const base = this.filePath.split(/[/\\]/).filter(Boolean).pop() || this.filePath;
    label.textContent = base;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'cm-tok-x';
    removeBtn.setAttribute('aria-label', `移除引用 ${this.filePath}`);
    removeBtn.title = `移除引用 ${this.filePath}`;
    removeBtn.textContent = '×';
    removeBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    removeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const pos = view.posAtDOM(span);
      const doc = view.state.doc.toString();
      const raw = formatFileMention(this.filePath);
      const start = doc.lastIndexOf(raw, pos + raw.length);
      if (start >= 0 && start <= pos + 2) {
        const end = start + raw.length;
        const eatSpace = doc[end] === ' ' ? 1 : 0;
        view.dispatch({
          changes: { from: start, to: end + eatSpace, insert: '' },
          selection: { anchor: start },
        });
      }
      this.onRemove?.(this.filePath);
      view.focus();
    });

    span.append(icon, label, removeBtn);
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

class CardTokenWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly capturing: boolean,
    readonly onCapture?: () => void,
    readonly onRemove?: () => void,
  ) {
    super();
  }
  eq(other: CardTokenWidget): boolean {
    return other.label === this.label && other.capturing === this.capturing;
  }
  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-tok-card';
    span.dataset.bihToken = 'card';
    span.title = `已引用看板卡片：${this.label}`;

    const icon = document.createElement('span');
    icon.className = 'cm-tok-prefix';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = '@';

    const text = document.createElement('span');
    text.className = 'cm-tok-label';
    text.textContent = this.label;

    const shotBtn = document.createElement('button');
    shotBtn.type = 'button';
    shotBtn.className = 'cm-tok-shot';
    shotBtn.disabled = this.capturing;
    shotBtn.title = `截取「${this.label}」的 PNG 附图`;
    shotBtn.textContent = this.capturing ? '截图中…' : '附带截图';
    shotBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    shotBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.onCapture?.();
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'cm-tok-x';
    removeBtn.setAttribute('aria-label', `解除引用 ${this.label}`);
    removeBtn.title = '解除引用';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    removeBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const doc = view.state.doc.toString();
      const cards = findCardTokens(doc);
      if (cards.length) {
        const { from, to } = cards[0];
        const eatSpace = doc[to] === ' ' ? 1 : 0;
        view.dispatch({
          changes: { from, to: to + eatSpace, insert: '' },
          selection: { anchor: from },
        });
      }
      this.onRemove?.();
      view.focus();
    });

    span.append(icon, text, shotBtn, removeBtn);
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

const setConfigEffect = StateEffect.define<ComposerConfig>();

const configField = StateField.define<ComposerConfig>({
  create: () => ({
    knownCommands: new Set(),
    leadingOnlyCommands: new Set(),
    knownFiles: new Set(),
    card: null,
    capturingShot: false,
  }),
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setConfigEffect)) return eff.value;
    }
    return value;
  },
});

function buildAtomicTokens(state: EditorState): DecorationSet {
  const cfg = state.field(configField);
  const text = state.doc.toString();
  const entries: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const tok of findCardTokens(text)) {
    entries.push({
      from: tok.from,
      to: tok.to,
      deco: Decoration.replace({
        widget: new CardTokenWidget(tok.value, cfg.capturingShot, cfg.onCaptureShot, cfg.onRemoveCard),
      }),
    });
  }
  const cardRanges = entries.map((e) => [e.from, e.to] as const);
  for (const tok of findInlineFileTokens(text, cfg.knownFiles)) {
    if (cardRanges.some(([s, e]) => tok.from < e && tok.to > s)) continue;
    entries.push({
      from: tok.from,
      to: tok.to,
      deco: Decoration.replace({
        widget: new FileTokenWidget(tok.value, cfg.onRemoveFile),
      }),
    });
  }

  entries.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let lastTo = -1;
  for (const e of entries) {
    if (e.from < lastTo) continue;
    builder.add(e.from, e.to, e.deco);
    lastTo = e.to;
  }
  return builder.finish();
}

const atomicTokensField = StateField.define<DecorationSet>({
  create: buildAtomicTokens,
  update(prev, tr) {
    if (tr.docChanged || tr.effects.some((e) => e.is(setConfigEffect))) {
      return buildAtomicTokens(tr.state);
    }
    return prev;
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of((view) => view.state.field(f)),
  ],
});

function buildLiveMarkdownDecos(view: EditorView): DecorationSet {
  const state = view.state;
  const cfg = state.field(configField);
  const text = state.doc.toString();
  const sel = state.selection.main;
  const cursorLine = state.doc.lineAt(sel.head).number;
  const anchorLine = state.doc.lineAt(sel.anchor).number;
  const minLine = Math.min(cursorLine, anchorLine);
  const maxLine = Math.max(cursorLine, anchorLine);
  const lineHasCaret = (pos: number) => {
    const ln = state.doc.lineAt(pos).number;
    return ln >= minLine && ln <= maxLine;
  };
  const rangeHasCaret = (from: number, to: number) => sel.from <= to && sel.to >= from;

  const lineDecos: Array<{ from: number; deco: Decoration }> = [];
  const inlineDecos: Array<{ from: number; to: number; deco: Decoration }> = [];

  // 1. Slash command inline badges (never shift document flow)
  for (const tok of findSlashTokens(text, cfg.knownCommands, cfg.leadingOnlyCommands)) {
    inlineDecos.push({
      from: tok.from,
      to: tok.to,
      deco: Decoration.mark({
        class: 'cm-tok-slash',
        attributes: { 'data-bih-token': 'slash', title: `快捷指令 ${tok.value}` },
      }),
    });
  }

  // 2. Live Preview Markdown decorations via Lezer syntaxTree
  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;
        if (name === 'ATXHeading1' || name === 'ATXHeading2' || name === 'ATXHeading3') {
          const line = state.doc.lineAt(node.from);
          const cls = name === 'ATXHeading1' ? 'cm-md-h1' : name === 'ATXHeading2' ? 'cm-md-h2' : 'cm-md-h3';
          lineDecos.push({ from: line.from, deco: Decoration.line({ class: cls }) });
          if (!lineHasCaret(node.from)) {
            const mark = node.node.getChild('HeaderMark');
            if (mark) {
              const hideTo = state.doc.sliceString(mark.to, mark.to + 1) === ' ' ? mark.to + 1 : mark.to;
              inlineDecos.push({ from: mark.from, to: hideTo, deco: Decoration.replace({}) });
            }
          }
        } else if (name === 'Blockquote') {
          const startL = state.doc.lineAt(node.from).number;
          const endL = state.doc.lineAt(node.to).number;
          for (let ln = startL; ln <= endL; ln++) {
            lineDecos.push({ from: state.doc.line(ln).from, deco: Decoration.line({ class: 'cm-md-quote' }) });
          }
        } else if (name === 'QuoteMark') {
          if (!lineHasCaret(node.from)) {
            const hideTo = state.doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
            inlineDecos.push({ from: node.from, to: hideTo, deco: Decoration.replace({}) });
          }
        } else if (name === 'FencedCode') {
          const startL = state.doc.lineAt(node.from).number;
          const endL = state.doc.lineAt(node.to).number;
          for (let ln = startL; ln <= endL; ln++) {
            lineDecos.push({ from: state.doc.line(ln).from, deco: Decoration.line({ class: 'cm-md-codeblock' }) });
          }
        } else if (name === 'ListMark') {
          inlineDecos.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-md-listmark' }) });
        } else if (name === 'StrongEmphasis') {
          inlineDecos.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-md-bold' }) });
          if (!rangeHasCaret(node.from, node.to)) {
            for (const m of node.node.getChildren('EmphasisMark')) {
              inlineDecos.push({ from: m.from, to: m.to, deco: Decoration.replace({}) });
            }
          }
        } else if (name === 'Emphasis') {
          inlineDecos.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-md-italic' }) });
          if (!rangeHasCaret(node.from, node.to)) {
            for (const m of node.node.getChildren('EmphasisMark')) {
              inlineDecos.push({ from: m.from, to: m.to, deco: Decoration.replace({}) });
            }
          }
        } else if (name === 'Strikethrough') {
          inlineDecos.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-md-strike' }) });
          if (!rangeHasCaret(node.from, node.to)) {
            for (const m of node.node.getChildren('StrikethroughMark')) {
              inlineDecos.push({ from: m.from, to: m.to, deco: Decoration.replace({}) });
            }
          }
        } else if (name === 'InlineCode') {
          inlineDecos.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-md-code' }) });
          if (!rangeHasCaret(node.from, node.to)) {
            for (const m of node.node.getChildren('CodeMark')) {
              inlineDecos.push({ from: m.from, to: m.to, deco: Decoration.replace({}) });
            }
          }
        } else if (name === 'Link') {
          inlineDecos.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-md-link' }) });
        }
      },
    });
  }

  // Merge sorted ranges safely (line decorations must come at their exact start pos)
  const all: Array<{ from: number; to: number; isLine: boolean; deco: Decoration }> = [
    ...lineDecos.map((d) => ({ from: d.from, to: d.from, isLine: true, deco: d.deco })),
    ...inlineDecos.map((d) => ({ from: d.from, to: d.to, isLine: false, deco: d.deco })),
  ];
  all.sort((a, b) => a.from - b.from || (a.isLine === b.isLine ? a.to - b.to : a.isLine ? -1 : 1));

  // Deduplicate identical line decorations and skip overlapping replace decorations
  const builder = new RangeSetBuilder<Decoration>();
  const seenLines = new Set<string>();
  let lastReplaceEnd = -1;
  for (const item of all) {
    if (item.isLine) {
      const k = `${item.from}:${(item.deco.spec as { class?: string }).class || ''}`;
      if (seenLines.has(k)) continue;
      seenLines.add(k);
      builder.add(item.from, item.from, item.deco);
    } else {
      const isReplace = item.deco.spec.inclusive === false || item.deco.spec.widget !== undefined || !item.deco.spec.class;
      if (isReplace && item.from < lastReplaceEnd) continue;
      if (item.to > item.from) {
        builder.add(item.from, item.to, item.deco);
        if (isReplace) lastReplaceEnd = Math.max(lastReplaceEnd, item.to);
      }
    }
  }
  return builder.finish();
}

const liveMarkdownPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLiveMarkdownDecos(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.transactions.some((tr) => tr.effects.some((e) => e.is(setConfigEffect)))
      ) {
        this.decorations = buildLiveMarkdownDecos(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

const composerBaseTheme = EditorView.theme({
  '&': { outline: 'none' },
  '&.cm-focused': { outline: 'none' },
  '.cm-content': { outline: 'none' },
  '.cm-content:focus': { outline: 'none' },
  '.cm-content:focus-visible': { outline: 'none' },
});

export const MarkdownComposer = forwardRef<MarkdownComposerHandle, MarkdownComposerProps>(function MarkdownComposer(
  {
    value,
    placeholder = '和BI Harness一起工作',
    ariaLabel = '消息输入框',
    darkTheme = false,
    knownCommands,
    leadingOnlyCommands,
    knownFiles,
    card,
    capturingShot = false,
    onChange,
    onCursorChange,
    onKeyDown,
    onPasteImage,
    onCaptureShot,
    onRemoveCard,
    onRemoveFile,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompRef = useRef(new Compartment());
  const callbacksRef = useRef({
    onChange,
    onCursorChange,
    onKeyDown,
    onCaptureShot,
    onRemoveCard,
    onRemoveFile,
    knownCommands,
    leadingOnlyCommands,
    knownFiles,
    card,
    capturingShot,
  });
  callbacksRef.current = {
    onChange,
    onCursorChange,
    onKeyDown,
    onCaptureShot,
    onRemoveCard,
    onRemoveFile,
    knownCommands,
    leadingOnlyCommands,
    knownFiles,
    card,
    capturingShot,
  };

  const makeHandle = (): MarkdownComposerHandle => ({
    focus: () => {
      viewRef.current?.focus();
    },
    getValue: () => viewRef.current?.state.doc.toString() ?? value,
    getSelection: () => {
      const sel = viewRef.current?.state.selection.main;
      return sel ? { start: sel.from, end: sel.to } : { start: value.length, end: value.length };
    },
    setSelection: (start: number, end = start) => {
      const v = viewRef.current;
      if (!v) return;
      const len = v.state.doc.length;
      const a = Math.max(0, Math.min(start, len));
      const b = Math.max(0, Math.min(end, len));
      v.dispatch({ selection: { anchor: a, head: b } });
    },
    replaceRange: (from: number, to: number, insert: string, nextCaret?: number) => {
      const v = viewRef.current;
      if (!v) return;
      const len = v.state.doc.length;
      const f = Math.max(0, Math.min(from, len));
      const t = Math.max(f, Math.min(to, len));
      const anchor = nextCaret !== undefined ? nextCaret : f + insert.length;
      v.dispatch({
        changes: { from: f, to: t, insert },
        selection: { anchor: Math.max(0, Math.min(anchor, len - (t - f) + insert.length)) },
      });
      v.focus();
    },
    insertAtCursor: (insert: string) => {
      const v = viewRef.current;
      if (!v) return;
      const sel = v.state.selection.main;
      v.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: sel.from + insert.length },
      });
      v.focus();
    },
  });

  useImperativeHandle(ref, makeHandle);

  // Mount CodeMirror 6 instance once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const handle = makeHandle();

    const state = EditorState.create({
      doc: value,
      extensions: [
        history(),
        markdown(),
        EditorView.lineWrapping,
        cmPlaceholder(placeholder),
        configField,
        atomicTokensField,
        liveMarkdownPlugin,
        composerBaseTheme,
        themeCompRef.current.of(EditorView.theme({}, { dark: darkTheme })),
        EditorView.contentAttributes.of({
          'aria-label': ariaLabel,
          'data-placeholder': placeholder,
        }),
        Prec.highest(
          EditorView.domEventHandlers({
            keydown: (event, view) => {
              // During IME composition, never intercept with CodeMirror keymaps or submit (let browser commit IME natively)
              if (event.isComposing || event.keyCode === 229) {
                return true;
              }
              // Handle atomic backspace on /command tokens right before caret
              if (
                event.key === 'Backspace' &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey
              ) {
                const sel = view.state.selection.main;
                if (sel.empty) {
                  const doc = view.state.doc.toString();
                  const caret = sel.head;
                  const trailingSpace = doc[caret - 1] === ' ';
                  const tokenEnd = trailingSpace ? caret - 1 : caret;
                  const slashes = findSlashTokens(
                    doc,
                    callbacksRef.current.knownCommands,
                    callbacksRef.current.leadingOnlyCommands,
                  );
                  const hit = slashes.find((t) => t.to === tokenEnd);
                  if (hit) {
                    event.preventDefault();
                    view.dispatch({
                      changes: { from: hit.from, to: caret, insert: '' },
                      selection: { anchor: hit.from },
                    });
                    return true;
                  }
                }
              }
              const handled = callbacksRef.current.onKeyDown?.(event, handle);
              if (handled) {
                event.preventDefault();
                return true;
              }
              return false;
            },
          }),
        ),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          const head = update.state.selection.main.head;
          if (update.docChanged) {
            const nextDoc = update.state.doc.toString();
            // If a card token was deleted via Backspace/Cut, sync removal upward
            const hadCard = findCardTokens(update.startState.doc.toString()).length > 0;
            const hasCard = findCardTokens(nextDoc).length > 0;
            if (hadCard && !hasCard) {
              callbacksRef.current.onRemoveCard?.();
            }
            callbacksRef.current.onChange(nextDoc, head);
          } else if (update.selectionSet) {
            callbacksRef.current.onCursorChange?.(head);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    // Sync initial config immediately
    view.dispatch({
      effects: setConfigEffect.of({
        knownCommands: callbacksRef.current.knownCommands,
        leadingOnlyCommands: callbacksRef.current.leadingOnlyCommands,
        knownFiles: callbacksRef.current.knownFiles,
        card: callbacksRef.current.card,
        capturingShot: callbacksRef.current.capturingShot,
        onCaptureShot: () => callbacksRef.current.onCaptureShot?.(),
        onRemoveCard: () => callbacksRef.current.onRemoveCard?.(),
        onRemoveFile: (fp) => callbacksRef.current.onRemoveFile?.(fp),
      }),
    });

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync controlled `value` into CodeMirror when changed externally (e.g. clear on send, session switch, draft load)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      const len = value.length;
      const nextHead = cur === '' && len > 0 ? len : Math.min(view.state.selection.main.head, len);
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: value },
        selection: { anchor: nextHead },
      });
    }
  }, [value]);

  // Sync token configuration & callbacks without recreating the editor
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: setConfigEffect.of({
        knownCommands,
        leadingOnlyCommands,
        knownFiles,
        card,
        capturingShot,
        onCaptureShot: () => callbacksRef.current.onCaptureShot?.(),
        onRemoveCard: () => callbacksRef.current.onRemoveCard?.(),
        onRemoveFile: (fp) => callbacksRef.current.onRemoveFile?.(fp),
      }),
    });
  }, [knownCommands, leadingOnlyCommands, knownFiles, card, capturingShot]);

  // Sync dark theme compartment
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompRef.current.reconfigure(EditorView.theme({}, { dark: darkTheme })),
    });
  }, [darkTheme]);

  return (
    <div
      ref={hostRef}
      className="cdx-composer-input bih-md-composer"
      onPaste={(e) => onPasteImage?.(e)}
    />
  );
});
