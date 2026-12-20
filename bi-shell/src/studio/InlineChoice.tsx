import { Checkbox, Radio } from '@crackrammer/prism-design-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import './inline-choice.css';

export interface GrillPromptView {
  prompt_id: string;
  question: string;
  options: string[];
  allow_multi?: boolean;
  context_note?: string;
}

type Choice = { value: string; label: string; hint?: string };
type Props = {
  prompt: GrillPromptView;
  approval?: { detail?: ReactNode; decisions: Choice[]; noteLabel?: string };
  busy: boolean;
  onAnswer: (answer: { selected: string | string[]; custom?: string }) => void;
  onCancel: () => void;
};

// The composer mounts one instance per prompt ID, keeping edits on a failed submission.
export function InlineChoice({ prompt, approval, busy, onAnswer, onCancel }: Props) {
  const questionId = useId();
  const body = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const multi = !approval && !!prompt.allow_multi;
  const choices: Choice[] =
    approval?.decisions ??
    [...new Set(prompt.options.filter((option) => option.trim()))].map((label) => ({ value: label, label }));
  const showNote = !approval || !!approval.noteLabel || selected[0] === 'reject';
  const custom = showNote ? note.trim() : '';
  const ready =
    !busy && (approval ? choices.some(({ value }) => value === selected[0]) : selected.length > 0 || !!custom);
  const title = approval ? '操作审批' : '需求确认';
  const shortcut = /Mac|iPad|iPhone/.test(globalThis.navigator?.platform) ? '⌘' : 'Ctrl';

  useEffect(() => {
    // Don't steal focus from another pane if a background job asks a question.
    if (document.activeElement === document.body) body.current?.focus({ preventScroll: true });
  }, []);

  function choose(value: string) {
    if (busy) return;
    setSelected((prev) => {
      if (!multi) return [value];
      return prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value];
    });
  }

  function submit() {
    if (!ready) return;
    onAnswer({ selected: multi ? selected : selected[0] || custom, ...(custom ? { custom } : {}) });
  }

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (busy || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.shiftKey) return;
    if (e.metaKey || e.ctrlKey) {
      if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        if (!e.repeat) submit();
      }
      return;
    }
    if (
      !approval &&
      e.key === 'Enter' &&
      !(e.target instanceof HTMLTextAreaElement) &&
      !(e.target instanceof HTMLButtonElement) &&
      ready
    ) {
      e.preventDefault();
      if (!e.repeat) submit();
      return;
    }
    if (e.target instanceof HTMLTextAreaElement || !/^[1-9]$/.test(e.key)) return;
    const index = Number(e.key) - 1;
    if (!choices[index]) return;
    e.preventDefault();
    if (e.repeat) return;
    choose(choices[index].value);
    body.current?.querySelectorAll('input')[index]?.focus();
  }

  return (
    <section className="bih-inline-choice" aria-label={title} aria-busy={busy} onKeyDown={onKeyDown}>
      <div className="bih-choice-body" ref={body} tabIndex={0}>
        <div className="bih-choice-heading">
          <strong id={questionId} aria-live="polite">
            {prompt.question || title}
          </strong>
          {choices.length > 0 && <small>{approval ? '待审批' : multi ? '可多选' : '单选'}</small>}
        </div>
        {prompt.context_note && <p>{prompt.context_note}</p>}
        {typeof approval?.detail === 'string' && approval.detail ? (
          <pre tabIndex={0}>{approval.detail}</pre>
        ) : (
          approval?.detail
        )}
        {choices.length > 0 && (
          <div className="bih-choice-list" role={multi ? 'group' : 'radiogroup'} aria-labelledby={questionId}>
            {choices.map(({ value, label, hint }, i) => {
              const checked = selected.includes(value);
              const Mark = multi ? Checkbox : Radio;
              return (
                <label key={value} data-selected={checked}>
                  <kbd aria-hidden="true">{i + 1}</kbd>
                  <span>
                    {label}
                    {hint && <small id={`${questionId}-${i}`}>{hint}</small>}
                  </span>
                  <Mark
                    wrapLabel={false}
                    name={questionId}
                    aria-label={label}
                    aria-describedby={hint ? `${questionId}-${i}` : undefined}
                    checked={checked}
                    disabled={busy}
                    onChange={() => choose(value)}
                  />
                </label>
              );
            })}
          </div>
        )}
      </div>
      {showNote && (
        <textarea
          rows={1}
          disabled={busy}
          aria-label={approval?.noteLabel || (approval ? '拒绝意见' : '补充说明')}
          placeholder={
            approval?.noteLabel
              ? '可选：补充要求或修改意见'
              : approval
                ? '可选：说明拒绝原因或修改意见'
                : selected.length
                  ? '补充说明（可选）'
                  : '也可以直接输入你的回答'
          }
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      )}
      <div className="bih-choice-actions">
        <small style={{ marginRight: 'auto', fontSize: '11px', color: 'var(--ui-muted)' }}>
          {approval ? `按数字选择 · ${shortcut}+Enter 确认` : `按数字选择 · Enter 或 ${shortcut}+Enter 提交`}
        </small>
        {!approval && selected.length > 0 && (
          <button type="button" className="bih-choice-clear" disabled={busy} onClick={() => setSelected([])}>
            清除选择
          </button>
        )}
        <button type="button" disabled={busy} onClick={onCancel}>
          {approval ? '停止任务' : '取消本轮'}
        </button>
        <button
          type="button"
          disabled={!ready}
          onClick={submit}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          title={`${shortcut} + Enter`}
        >
          {busy ? '提交中…' : approval ? '确认选择' : '提交并继续'}
        </button>
      </div>
    </section>
  );
}
