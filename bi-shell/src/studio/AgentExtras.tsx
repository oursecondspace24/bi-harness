import { useEffect, useRef, useState } from 'react';
import { renderSafeMarkdownInto, safeHref } from '../runtime/sanitize';
import { isTauriRuntime, openExternalUrl } from '../platform/bridge';
import { path, request, setCanvas, useCanvas } from './canvasStore';
import { IconFile, IconFolder } from '../components/Icons';

export function Message({ value }: { value: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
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
  }, [value]);
  return (
    <div
      className="chat-markdown"
      ref={ref}
      onClick={(e) => {
        if (!isTauriRuntime()) return;
        const anchor = (e.target as HTMLElement | null)?.closest('a');
        const href = safeHref(anchor?.getAttribute('href'));
        if (href && !href.startsWith('#')) {
          e.preventDefault();
          void openExternalUrl(href);
        }
      }}
    />
  );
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
export function useMentions(projectId: string, input: string, setInput: (s: string) => void, draftKey: string) {
  const target = useCanvas((s) =>
    s.target ? s.byId[s.target] || s.page?.widgets.find((w) => w.id === s.target) : undefined,
  );
  const editor = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [cursor, moveCursor] = useState(0);
  const [index, setIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [paths, setPaths] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [fileRefs, setFileRefs] = useState<string[]>(() => draftRefs(draftKey));
  useEffect(() => {
    if (fileRefs.length) sessionStorage.setItem(draftKey + ':refs', JSON.stringify(fileRefs));
    else sessionStorage.removeItem(draftKey + ':refs');
  }, [draftKey, fileRefs]);
  const mention = input.slice(0, cursor).match(/(?<![A-Za-z0-9_.])@([^\s@\n]*)$/u);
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
  function pick(item: Suggestion) {
    if (!mention) return;
    if (fileRefs.length >= 32) {
      setError('最多引用 32 个文件或目录');
      return;
    } else setFileRefs((prev) => [...new Set([...prev, item.path])]);
    const pos = mention.index ?? 0;
    const next = input.slice(0, pos) + input.slice(cursor);
    setInput(next);
    setIndex(0);
    setDismissedAt(null);
    moveCursor(pos);
    editor.current?.focus();
    requestAnimationFrame(() => {
      if (editor.current?.value === next) editor.current.setSelectionRange(pos, pos);
    });
  }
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
  function key(e: React.KeyboardEvent) {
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
  return { target, editor, cursor, moveCursor, key, popup, fileRefs, setFileRefs, mentionActive };
}
