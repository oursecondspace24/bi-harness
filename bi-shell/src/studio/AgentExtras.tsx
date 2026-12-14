import { useEffect, useRef, useState } from 'react';
import { renderSafeMarkdownInto } from '../runtime/sanitize';
import { path, request, setCanvas, useCanvas } from './canvasStore';
import { IconFile, IconFolder, IconLayoutGrid } from '../components/Icons';

export function Message({ value }: { value: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const box = document.createElement('div');
    let stale = false;
    void renderSafeMarkdownInto(box, value)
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
  return <div className="chat-markdown" ref={ref} />;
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
  const widgets = useCanvas((s) => s.page?.widgets);
  const target = useCanvas((s) =>
    s.target ? s.byId[s.target] || s.page?.widgets.find((w) => w.id === s.target) : undefined,
  );
  const editor = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [cursor, moveCursor] = useState(0);
  const [index, setIndex] = useState(0);
  const [paths, setPaths] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [fileRefs, setFileRefs] = useState<string[]>(() => draftRefs(draftKey));
  useEffect(() => {
    if (fileRefs.length) sessionStorage.setItem(draftKey + ':refs', JSON.stringify(fileRefs));
    else sessionStorage.removeItem(draftKey + ':refs');
  }, [draftKey, fileRefs]);
  const mention = input.slice(0, cursor).match(/(?<![\w.])@([^@\n]*)$/u);
  const query = mention?.[1];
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
  const components: Suggestion[] = mention
    ? (widgets || [])
        .filter((w) =>
          `${w.title} ${w.id} ${w.section_title || ''} ${w.section}`.toLowerCase().includes(mention[1].toLowerCase()),
        )
        .slice(0, 6)
        .map((w) => ({
          kind: 'widget',
          name: w.title || w.id,
          path: w.id,
          note: [w.section_title || w.section, w.id].filter(Boolean).join(' · '),
        }))
    : [];
  const suggestions = [...components, ...paths.filter((item) => !fileRefs.includes(item.path))];
  useEffect(() => {
    list.current?.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
  }, [index]);
  function pick(item: Suggestion) {
    if (!mention) return;
    if (item.kind === 'widget') setCanvas({ target: item.path, selected: item.path });
    else if (fileRefs.length >= 32) {
      setError('最多引用 32 个文件或目录');
      return;
    } else setFileRefs((prev) => [...new Set([...prev, item.path])]);
    const pos = mention.index ?? 0;
    setInput(input.slice(0, pos) + input.slice(cursor));
    setIndex(0);
    moveCursor(pos);
    editor.current?.focus();
    requestAnimationFrame(() => editor.current?.setSelectionRange(pos, pos));
  }
  const popup = mention && (
    <div ref={list} className="cdx-slash-menu bih-mentions" role="listbox" aria-label="引用组件、文件或目录">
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
          {item.kind === 'widget' ? <IconLayoutGrid /> : item.kind === 'dir' ? <IconFolder /> : <IconFile />}
          <b>{item.name}</b>
          <span>{item.note || item.path}</span>
        </button>
      ))}
      {error && <small role="alert">{error}</small>}
      {!suggestions.length && !error && <small>{loading ? '搜索文件和目录…' : '没有匹配的组件或路径'}</small>}
    </div>
  );
  function key(e: React.KeyboardEvent) {
    if (!mention) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      moveCursor(0);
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
  return { widgets, target, editor, moveCursor, key, popup, fileRefs, setFileRefs };
}
