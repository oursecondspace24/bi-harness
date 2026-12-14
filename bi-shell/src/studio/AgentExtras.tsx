import { useEffect, useRef, useState } from 'react';
import { renderSafeMarkdownInto } from '../runtime/sanitize';
import { setCanvas, useCanvas } from './canvasStore';
import type { WidgetSpec } from '../types';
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
export function useMentions(input: string, setInput: (s: string) => void) {
  const widgets = useCanvas((s) => s.page?.widgets);
  const target = useCanvas((s) =>
    s.target ? s.byId[s.target] || s.page?.widgets.find((w) => w.id === s.target) : undefined,
  );
  const editor = useRef<HTMLTextAreaElement>(null);
  const [cursor, moveCursor] = useState(0);
  const [index, setIndex] = useState(0);
  const mention = input.slice(0, cursor).match(/@([^@\n]*)$/);
  const suggestions = mention
    ? (widgets || [])
        .filter((w) =>
          `${w.title} ${w.id} ${w.section_title || ''} ${w.section}`.toLowerCase().includes(mention[1].toLowerCase()),
        )
        .slice(0, 8)
    : [];
  const pick = (w: WidgetSpec) => {
    setCanvas({ target: w.id, selected: w.id });
    if (mention) setInput(input.slice(0, mention.index) + input.slice(cursor));
    setIndex(0);
    moveCursor(0);
    editor.current?.focus();
  };
  const popup = suggestions.length > 0 && (
    <div className="cdx-slash-menu" aria-label="引用组件">
      {suggestions.map((w, i) => (
        <button
          key={w.id}
          className={`cdx-slash-item ${index === i ? 'active' : ''}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => pick(w)}
        >
          <b>{w.title}</b>
          <span>
            {w.section_title || w.section} · {w.id}
          </span>
        </button>
      ))}
    </div>
  );
  function key(e: React.KeyboardEvent) {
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
    if (e.key === 'Escape') {
      moveCursor(0);
      return true;
    }
    return false;
  }
  return { widgets, target, editor, moveCursor, key, popup };
}
