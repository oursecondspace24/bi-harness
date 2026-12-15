import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import './ui.css';

// Render popovers at the nearest modal boundary. A body portal would be inert when
// used from a modal, while an inline menu can be clipped by scrollable sidebars.
function Floating({
  anchor,
  children,
  close,
  className = '',
  id,
  role,
  ariaLabel,
  align = 'start',
  placement = 'auto',
}: {
  anchor: RefObject<HTMLElement | null>;
  children: ReactNode;
  close: () => void;
  className?: string;
  id?: string;
  role?: string;
  ariaLabel?: string;
  align?: 'start' | 'end';
  placement?: 'auto' | 'top' | 'bottom';
}) {
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  const trigger = anchor.current;
  useLayoutEffect(() => {
    const el = panel.current;
    if (!trigger || !el) return;
    const styles = getComputedStyle(trigger);
    for (const name of ['--ui-bg', '--ui-fg', '--ui-muted', '--ui-border', '--ui-tint', '--ui-primary']) {
      const value = styles.getPropertyValue(name);
      if (value) el.style.setProperty(name, value);
    }
    const position = () => {
      const r = trigger.getBoundingClientRect();
      const minWidth = Math.min(r.width, window.innerWidth - 16);
      el.style.minWidth = `${minWidth}px`;
      const left = align === 'end' ? r.right - el.offsetWidth : r.left;
      el.style.left = `${Math.max(8, Math.min(left, window.innerWidth - el.offsetWidth - 8))}px`;
      const below = window.innerHeight - r.bottom - 12;
      const above = r.top - 12;
      const flip =
        placement === 'top' || (placement === 'auto' && below < Math.min(el.scrollHeight + 2, 320) && above > below);
      const space = flip ? above : below;
      el.style.maxHeight = `${Math.max(48, Math.min(space, 360))}px`;
      el.style.top = `${Math.max(6, flip ? r.top - el.offsetHeight - 5 : r.bottom + 5)}px`;
    };
    position();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : undefined;
    observer?.observe(el);
    function outside(e: Event) {
      if (!el?.contains(e.target as Node) && !trigger?.contains(e.target as Node)) dismiss.current();
    }
    function key(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        dismiss.current();
        trigger?.focus();
      }
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    if (role !== 'tooltip') document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [trigger, role, align, placement]);
  if (!trigger) return null;
  return createPortal(
    <div
      id={id}
      ref={panel}
      role={role}
      aria-label={ariaLabel}
      className={`ui-floating ${className}`}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    trigger.closest('dialog[open]') || document.body,
  );
}

export function AnchoredPanel({
  anchor,
  children,
  close,
  className = '',
  id,
  role,
  ariaLabel,
  placement = 'auto',
}: {
  anchor: RefObject<HTMLElement | null>;
  children: ReactNode;
  close: () => void;
  className?: string;
  id?: string;
  role?: string;
  ariaLabel?: string;
  placement?: 'auto' | 'top' | 'bottom';
}) {
  return (
    <Floating
      anchor={anchor}
      close={close}
      className={className}
      id={id}
      role={role}
      ariaLabel={ariaLabel}
      placement={placement}
    >
      {children}
    </Floating>
  );
}

type Change = { target: { value: string }; currentTarget: { value: string } };
interface SelectProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'type' | 'value' | 'defaultValue'> {
  value?: string | number;
  defaultValue?: string | number;
  onChange?: (event: Change) => void;
  placeholder?: string;
  searchable?: boolean;
}
type Item = { value: string; label: string; disabled: boolean };
function textOf(content: ReactNode): string {
  return Children.toArray(content)
    .map((item) => (isValidElement<{ children?: ReactNode }>(item) ? textOf(item.props.children) : String(item)))
    .join('');
}
function parseChoices(content: ReactNode): Item[] {
  return Children.toArray(content).flatMap((el) => {
    if (!isValidElement<{ children?: ReactNode; value?: string | number; disabled?: boolean }>(el)) return [];
    if (el.type !== 'option') return parseChoices(el.props.children);
    const label = textOf(el.props.children);
    return [{ label, value: String(el.props.value ?? label), disabled: !!el.props.disabled }];
  });
}
const Caret = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** A single choice list with an option-compatible declaration and a form value. */
export function Select({
  value,
  defaultValue,
  children,
  onChange,
  disabled,
  className = '',
  name,
  placeholder = '请选择',
  searchable = false,
  ...props
}: SelectProps) {
  const all = useMemo(() => parseChoices(children), [children]);
  const [local, set] = useState(defaultValue);
  const [open, toggle] = useState(false),
    [q, search] = useState(''),
    [highlight, mark] = useState('');
  const anchor = useRef<HTMLButtonElement>(null);
  const id = useId();
  const choices = all.filter((a) => !q || `${a.label} ${a.value}`.toLowerCase().includes(q.trim().toLowerCase()));
  const selected = all.find((a) => a.value === String(value ?? local ?? '')) ?? all.find((a) => !a.disabled);
  const candidates = choices.filter((a) => !a.disabled);
  const active = candidates.find((a) => a.value === highlight) ?? candidates[0];
  const activeId = active ? `${id}-${choices.indexOf(active)}` : undefined;
  const close = () => toggle(false);
  const start = () => {
    search('');
    mark(selected?.value ?? '');
    toggle(true);
  };
  const choose = (item: Item) => {
    if (item.disabled) return;
    const target = { value: item.value };
    if (value === undefined) set(item.value);
    close();
    anchor.current?.focus();
    if (item.value !== String(value ?? local ?? '')) onChange?.({ target, currentTarget: target });
  };
  useEffect(() => {
    if (!open || !activeId) return;
    document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeId]);
  useEffect(() => {
    const form = anchor.current?.form;
    const reset = () => set(defaultValue);
    form?.addEventListener('reset', reset);
    return () => form?.removeEventListener('reset', reset);
  }, [defaultValue]);
  function key(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const arrow = e.key === 'ArrowUp' || e.key === 'ArrowDown';
    if (!open) {
      if (arrow) {
        e.preventDefault();
        start();
      } else if (e.key.length === 1 && e.key !== ' ') {
        e.preventDefault();
        start();
        if (searchable) search(e.key);
        else mark(all.find((i) => i.label.toLowerCase().startsWith(e.key.toLowerCase()))?.value ?? '');
      }
      return;
    }
    if (e.key === 'Tab') {
      close();
      return;
    }
    if (e.key === 'Enter' || (e.key === ' ' && !searchable)) {
      e.preventDefault();
      if (active) choose(active);
      return;
    }
    if (!candidates.length) return;
    if (arrow || (!searchable && (e.key === 'Home' || e.key === 'End'))) {
      e.preventDefault();
      const n = candidates.length;
      const index =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? n - 1
            : (candidates.indexOf(active) + (e.key === 'ArrowUp' ? -1 : 1) + n) % n;
      mark(candidates[index].value);
    } else if (!searchable && e.key.length === 1) {
      const option = candidates.find((i) => i.label.toLowerCase().startsWith(e.key.toLowerCase()));
      if (option) mark(option.value);
    }
  }
  return (
    <>
      <button
        {...props}
        type="button"
        disabled={disabled}
        className={`ui-select ${className}`}
        ref={anchor}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open && !disabled}
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? activeId : undefined}
        onClick={() => (open ? close() : start())}
        onKeyDown={key}
      >
        <span>{selected?.label || placeholder}</span>
        <Caret />
      </button>
      {name && <input type="hidden" disabled={disabled} name={name} value={selected?.value ?? ''} />}
      {open && !disabled && (
        <Floating anchor={anchor} close={close} className="ui-choice-list">
          {searchable && (
            <input
              autoFocus
              className="ui-query"
              type="search"
              aria-label="搜索选项"
              placeholder="搜索…"
              value={q}
              onChange={(e) => search(e.target.value)}
              onKeyDown={key}
            />
          )}
          <div id={id} role="listbox" aria-label={props['aria-label']}>
            {choices.map((item, i) => (
              <button
                type="button"
                role="option"
                data-value={item.value}
                key={item.value + i}
                id={`${id}-${i}`}
                tabIndex={-1}
                aria-selected={selected === item}
                disabled={item.disabled}
                data-highlight={active === item}
                onPointerMove={() => !item.disabled && mark(item.value)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(item)}
              >
                <span>{item.label}</span>
                {item === selected && <span aria-hidden="true">✓</span>}
              </button>
            ))}
            {!choices.length && <small>无匹配项</small>}
          </div>
        </Floating>
      )}
    </>
  );
}
export function Combobox(props: SelectProps) {
  return <Select {...props} searchable />;
}

export function Dropdown({
  label,
  children,
  className,
  title,
  disabled,
  align = 'end',
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
  title?: string;
  disabled?: boolean;
  align?: 'start' | 'end';
}) {
  const [open, toggle] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null),
    menu = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>('button:not(:disabled),a')?.focus();
  }, [open]);
  function key(e: KeyboardEvent) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const nodes = Array.from(menu.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a') || []);
    e.preventDefault();
    const n = nodes.length;
    if (!n) return;
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? n - 1
          : (nodes.indexOf(document.activeElement as HTMLElement) + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    nodes[next].focus();
  }
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={className || 'ui-select'}
        title={title}
        aria-label={title}
        disabled={disabled}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => toggle(!open)}
      >
        {label}
      </button>
      {open && (
        <Floating anchor={anchor} id={id} align={align} close={() => toggle(false)}>
          <div
            className="ui-dropdown"
            ref={menu}
            onKeyDown={key}
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('button,a')) toggle(false);
            }}
          >
            {children}
          </div>
        </Floating>
      )}
    </>
  );
}

type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>;
export function Switch({ className = '', ...props }: InputProps) {
  return <input {...props} className={`ui-mark ui-switch ${className}`} type="checkbox" role="switch" />;
}
export function Checkbox({ className = '', ...props }: InputProps) {
  return <input {...props} className={`ui-mark ui-checkbox ${className}`} type="checkbox" />;
}
export function Radio({ className = '', ...props }: InputProps) {
  return <input {...props} className={`ui-mark ui-radio ${className}`} type="radio" />;
}
export function Slider({ className = '', ...props }: InputProps) {
  return <input {...props} className={`ui-slider ${className}`} type="range" />;
}

function localDate(d: Date) {
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function DatePicker({
  value = '',
  onChange,
  disabled,
  className = '',
  ...props
}: {
  value?: string;
  disabled?: boolean;
  className?: string;
  onChange: (e: Change) => void;
  'aria-label'?: string;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, toggle] = useState(false);
  const [day, setDay] = useState(new Date());
  const title = useId();
  const year = day.getFullYear(),
    month = day.getMonth();
  const today = localDate(new Date());
  const count = new Date(year, month + 1, 0).getDate();
  const offset = (new Date(year, month, 1).getDay() + 6) % 7;
  function pick(value: string) {
    const target = { value };
    toggle(false);
    anchor.current?.focus();
    onChange({ target, currentTarget: target });
  }
  function shift(n: number) {
    const max = new Date(year, month + n + 1, 0).getDate();
    setDay(new Date(year, month + n, Math.min(day.getDate(), max)));
  }
  function key(e: KeyboardEvent) {
    const offset = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[e.key];
    if (offset) setDay(new Date(year, month, day.getDate() + offset));
    else if (e.key === 'PageUp' || e.key === 'PageDown') shift(e.key === 'PageUp' ? -1 : 1);
    else return;
    e.preventDefault();
  }
  useLayoutEffect(() => {
    if (open) document.getElementById(title + '-day')?.focus({ preventScroll: true });
  }, [day, open, title]);
  return (
    <>
      <button
        {...props}
        type="button"
        ref={anchor}
        disabled={disabled}
        className={`ui-select ui-date ${className}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          const parsed = new Date(`${value}T12:00:00`);
          setDay(Number.isNaN(+parsed) ? new Date() : parsed);
          toggle(!open);
        }}
      >
        <span>{value || '选择日期'}</span>
        <Caret />
      </button>
      {open && !disabled && (
        <Floating anchor={anchor} close={() => toggle(false)} className="ui-calendar">
          <div role="dialog" aria-labelledby={title} onKeyDown={key}>
            <header>
              <button type="button" aria-label="上月" onClick={() => shift(-1)}>
                ‹
              </button>
              <b id={title} aria-live="polite">
                {year} 年 {month + 1} 月
              </b>
              <button type="button" aria-label="下月" onClick={() => shift(1)}>
                ›
              </button>
            </header>
            <div className="ui-days">
              {'一二三四五六日'.split('').map((label) => (
                <small key={label}>{label}</small>
              ))}
              {Array.from({ length: count }, (_, i) => {
                const date = localDate(new Date(year, month, i + 1));
                const active = i + 1 === day.getDate();
                return (
                  <button
                    type="button"
                    key={date}
                    id={active ? title + '-day' : undefined}
                    aria-label={date}
                    aria-pressed={date === value}
                    aria-current={today === date ? 'date' : undefined}
                    tabIndex={active ? 0 : -1}
                    style={i === 0 ? { gridColumnStart: offset + 1 } : undefined}
                    onClick={() => pick(date)}
                  >
                    {i + 1}
                  </button>
                );
              })}
            </div>
            <footer>
              <button type="button" onClick={() => pick('')}>
                清除
              </button>
              <button type="button" onClick={() => pick(today)}>
                今天
              </button>
            </footer>
          </div>
        </Floating>
      )}
    </>
  );
}

export interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}
// The dialog element provides only the modal focus boundary; all chrome is styled in-app.
export function Dialog({ open, title, onClose, busy, children, footer }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      if (el.showModal) el.showModal();
      else el.open = true;
    }
    if (!open && el.open) {
      if (el.close) el.close();
      else el.open = false;
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="bih-dialog ui-dialog"
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="bih-dialog-head">
        <h2 id={id}>{title}</h2>
        <button type="button" className="ui-dismiss" aria-label="关闭弹窗" disabled={busy} onClick={onClose}>
          ×
        </button>
      </div>
      <div className="bih-dialog-body">{children}</div>
      {footer && <div className="bih-dialog-foot">{footer}</div>}
    </dialog>
  );
}
export function Tooltip({ text, children }: { text: string; children: ReactNode }) {
  const id = useId(),
    anchor = useRef<HTMLSpanElement>(null);
  const [show, toggle] = useState(false);
  return (
    <span
      ref={anchor}
      className="ui-tip-anchor"
      aria-describedby={show ? id : undefined}
      onMouseEnter={() => toggle(true)}
      onMouseLeave={() => toggle(false)}
      onFocus={() => toggle(true)}
      onBlur={() => toggle(false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') toggle(false);
      }}
    >
      {children}
      {show && (
        <Floating anchor={anchor} id={id} role="tooltip" className="ui-tip" close={() => toggle(false)}>
          {text}
        </Floating>
      )}
    </span>
  );
}
export function Toast({ children, onClose }: { children: ReactNode; onClose?: () => void }) {
  return (
    <div className="ui-toast" role="status">
      {children}
      {onClose && (
        <button type="button" className="ui-dismiss" onClick={onClose} aria-label="关闭提示">
          ×
        </button>
      )}
    </div>
  );
}
