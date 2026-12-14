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
export function Handoff({ projectId, ticket }: { projectId: string; ticket: string }) {
  const [copied, set] = useState(false);
  const fallback = useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      set(true);
    } catch {
      fallback.current?.focus();
      fallback.current?.select();
      set(false);
    }
  }
  const text = `请使用 BI Harness MCP 领取工单：patch_claim(project_id="${projectId}", ticket_id="${ticket}")。按 context 仅修改目标组件，每步用 widget_patch 带上 project_id 和 ticket_id；patch_progress 回传进度。需要确认时 patch_ask_user 逐题提问，patch_get_answer 获取回复；涉及共享逻辑时不要修改，说明影响另开任务。结束时务必 patch_finish。`;
  return (
    <div className="handoff">
      <b>交给已有 Codex 会话</b>
      <p>复制指令至已接入 BI Harness MCP 的会话。进度和问题将在这里显示。</p>
      <textarea ref={fallback} value={text} readOnly onFocus={(e) => e.target.select()} />
      <button className="cdx-btn" onClick={() => void copy()}>
        {copied ? '已复制' : '复制工单指令'}
      </button>
    </div>
  );
}
export function useMentions(input: string, setInput: (s: string) => void) {
  const widgets = useCanvas((s) => s.page?.widgets);
  const target = useCanvas((s) => s.page?.widgets.find((w) => w.id === s.target));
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
