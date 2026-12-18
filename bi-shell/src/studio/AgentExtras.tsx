import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { renderSafeMarkdownInto, renderSafeMarkdownSync, safeHref } from '../runtime/sanitize';
import { isTauriRuntime, openExternalUrl } from '../platform/bridge';
import { path, request, useCanvas } from './canvasStore';
import { IconFile, IconFolder } from '../components/Icons';
import {
  extractInlineFileRefs,
  findInlineFileTokens,
  formatFileMention,
  type MarkdownComposerHandle,
} from './MarkdownComposer';

export function Message({ value }: { value: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const syncHtml = useMemo(() => renderSafeMarkdownSync(value), [value]);

  useEffect(() => {
    if (syncHtml !== null) return;
    const el = ref.current;
    if (!el) return;
    const box = document.createElement('div');
    let stale = false;
    void renderSafeMarkdownInto(box, value, () => stale)
      .then(() => {
        if (!stale) el.replaceChildren(...box.childNodes);
      })
      .catch(() => {
        if (!stale) el.textContent = value;
      });
    return () => {
      stale = true;
    };
  }, [value, syncHtml]);

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isTauriRuntime()) return;
    const anchor = (e.target as HTMLElement | null)?.closest('a');
    const href = safeHref(anchor?.getAttribute('href'));
    if (href && !href.startsWith('#')) {
      e.preventDefault();
      void openExternalUrl(href);
    }
  };

  if (syncHtml !== null) {
    return <div className="chat-markdown" ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: syncHtml }} />;
  }
  return <div className="chat-markdown" ref={ref} onClick={onClick} />;
}

type Suggestion = { kind: string; name: string; path: string; note?: string };

export function draftRefs(key: string): string[] {
  try {
    const refs = JSON.parse(sessionStorage.getItem(key + ':refs') || '[]');
    return Array.isArray(refs) ? refs.filter((s) => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

export function useMentions(
  projectId: string,
  input: string,
  setInput: (s: string) => void,
  draftKey: string,
) {
  const target = useCanvas((s) =>
    s.target ? s.byId[s.target] || s.page?.widgets.find((w) => w.id === s.target) : undefined,
  );
  const editor = useRef<MarkdownComposerHandle | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const [cursor, moveCursor] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [paths, setPaths] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [knownFiles, setKnownFiles] = useState<string[]>(() => draftRefs(draftKey));

  // Sync knownFiles when switching sessions (draftKey changes) without remounting
  const lastDraftKey = useRef(draftKey);
  useEffect(() => {
    if (lastDraftKey.current !== draftKey) {
      lastDraftKey.current = draftKey;
      setKnownFiles(draftRefs(draftKey));
      setDismissedAt(null);
      setIndex(0);
    }
  }, [draftKey]);

  const knownFileSet = useMemo(() => new Set(knownFiles), [knownFiles]);
  // Live file references derived directly from the inline @tokens in document flow
  const fileRefs = useMemo(() => extractInlineFileRefs(input, knownFileSet), [input, knownFileSet]);

  useEffect(() => {
    if (fileRefs.length) sessionStorage.setItem(draftKey + ':refs', JSON.stringify(fileRefs));
    else sessionStorage.removeItem(draftKey + ':refs');
  }, [draftKey, fileRefs]);

  const setFileRefs = useCallback(
    (updater: string[] | ((prev: string[]) => string[])) => {
      setKnownFiles((prev) => (typeof updater === 'function' ? updater(prev) : updater));
    },
    [],
  );

  // Do not trigger @ mention popup when caret is inside or immediately at the end of an already-picked inline @file token
  const inlineFileTokens = useMemo(() => findInlineFileTokens(input, knownFileSet), [input, knownFileSet]);
  const insideConfirmedToken = inlineFileTokens.some((tok) => cursor > tok.from && cursor <= tok.to);
  const beforeCursor = input.slice(0, cursor);
  const mention = !insideConfirmedToken ? beforeCursor.match(/(?<![A-Za-z0-9_.])@([^\s@\n[\]]*)$/u) : null;
  const mentionIndex = mention ? (mention.index ?? 0) : null;
  const mentionActive = mention !== null && dismissedAt !== mentionIndex;
  const query = mentionActive ? mention[1] : undefined;

  useEffect(() => {
    if (mentionIndex === null || (dismissedAt !== null && dismissedAt !== mentionIndex)) {
      setDismissedAt(null);
    }
  }, [mentionIndex, dismissedAt]);

  useEffect(() => {
    setPaths([]);
    setIndex(0);
    setError('');
    setLoading(query !== undefined);
    if (query === undefined) return;
    const controller = new AbortController();
    const debounce = window.setTimeout(() => {
      void request<{ paths: Suggestion[] }>(
        path(projectId) + '/mentions?q=' + encodeURIComponent(query),
        'GET',
        undefined,
        controller.signal,
      )
        .then((d) => {
          if (!controller.signal.aborted) setPaths(d.paths || []);
        })
        .catch(() => {
          if (!controller.signal.aborted) setError('暂时无法搜索项目文件');
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 140);
    return () => {
      clearTimeout(debounce);
      controller.abort();
    };
  }, [projectId, query]);

  const suggestions = paths.filter((item) => !fileRefs.includes(item.path));
  useEffect(() => {
    list.current?.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
  }, [index]);

  const pick = useCallback(
    (item: Suggestion) => {
      if (!mention) return;
      if (fileRefs.length >= 32) {
        setError('最多引用 32 个文件或目录');
        return;
      }
      setKnownFiles((prev) => (prev.includes(item.path) ? prev : [...prev, item.path]));
      const pos = mention.index ?? 0;
      const tokenText = formatFileMention(item.path);
      const afterChar = input.charAt(cursor);
      const addSpace = !afterChar || !/[\s)\]},.!?:;，。：；！？]/.test(afterChar);
      const insertion = tokenText + (addSpace ? ' ' : '');
      const nextCaret = pos + insertion.length;
      if (editor.current) {
        editor.current.replaceRange(pos, cursor, insertion, nextCaret);
      } else {
        setInput(input.slice(0, pos) + insertion + input.slice(cursor));
      }
      setIndex(0);
      setDismissedAt(null);
      moveCursor(nextCaret);
      editor.current?.focus();
    },
    [mention, fileRefs.length, input, cursor, setInput],
  );

  const insertFileRef = useCallback(
    (filePath: string) => {
      if (!filePath.trim()) return;
      if (fileRefs.length >= 32 && !fileRefs.includes(filePath)) {
        setError('最多引用 32 个文件或目录');
        return;
      }
      setKnownFiles((prev) => (prev.includes(filePath) ? prev : [...prev, filePath]));
      const curText = editor.current?.getValue() ?? input;
      const sel = editor.current?.getSelection() ?? { start: curText.length, end: curText.length };
      const lead = sel.start > 0 && !/[\s([{,，:：;；]/.test(curText[sel.start - 1]) ? ' ' : '';
      const trail =
        sel.end >= curText.length || !/[\s)\]},.!?:;，。：；！？]/.test(curText[sel.end]) ? ' ' : '';
      const insertion = lead + formatFileMention(filePath) + trail;
      const nextCaret = sel.start + insertion.length;
      if (editor.current) {
        editor.current.replaceRange(sel.start, sel.end, insertion, nextCaret);
      } else {
        setInput(curText.slice(0, sel.start) + insertion + curText.slice(sel.end));
      }
      moveCursor(nextCaret);
      editor.current?.focus();
    },
    [fileRefs, input, setInput],
  );

  const popup = mentionActive && (
    <div ref={list} className="cdx-slash-menu bih-mentions" role="listbox" aria-label="引用文件或目录">
      {suggestions.map((item, i) => (
        <button
          key={item.kind + ':' + item.path}
          role="option"
          aria-selected={index === i}
          title={item.path}
          className={`cdx-slash-item ${index === i ? 'active' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => pick(item)}
        >
          {item.kind === 'dir' ? <IconFolder /> : <IconFile />}
          <b>{item.name}</b>
          <span>{item.note || item.path}</span>
        </button>
      ))}
      {error && <small role="alert">{error}</small>}
      {!suggestions.length && !error && <small>{loading ? '搜索项目文件和目录…' : '没有匹配的项目路径'}</small>}
    </div>
  );

  function key(e: { key: string; shiftKey: boolean; preventDefault: () => void }) {
    if (!mentionActive) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      setDismissedAt(mentionIndex);
      return true;
    }
    if (!suggestions.length) return false;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => (i + (e.key === 'ArrowUp' ? -1 : 1) + suggestions.length) % suggestions.length);
      return true;
    }
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      pick(suggestions[index] || suggestions[0]);
      return true;
    }
    return false;
  }

  return {
    target,
    editor,
    cursor,
    moveCursor,
    key,
    popup,
    fileRefs,
    knownFileSet,
    setFileRefs,
    insertFileRef,
    mentionActive,
  };
}
