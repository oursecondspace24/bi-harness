import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Session } from './Harness';

export type ModelChoice = {
  id: string;
  label: string;
  efforts?: string[];
  effortUnverified?: boolean;
  defaultEffort?: string;
};
const labels: Record<string, string> = {
  default: '默认',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};
const menuLabels: Record<string, string> = {
  default: '默认',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '最高 (max)',
};
const supported = (model?: ModelChoice) => ['default', ...(model?.efforts || [])];

export function effectiveEffort(model: ModelChoice | undefined, requested = 'default') {
  if (!model || model.efforts === undefined) return requested;
  return model.efforts.includes(requested) ? requested : model.defaultEffort || 'default';
}

export function modelLabel(choice?: ModelChoice, ref = '') {
  if (!choice) return ref ? `${ref.split('::').at(-1)} · 不可用` : '配置模型';
  const [provider, ...name] = choice.label.split(' / ');
  return name.length ? `${name.join(' / ')} · ${provider}` : choice.label;
}

export function ComposerPicker({
  session,
  models,
  patch,
  choose,
  settings,
}: {
  session?: Session;
  models: ModelChoice[];
  patch: (changes: Partial<Session>) => void;
  choose: (id: string) => Promise<void>;
  settings: () => void;
}) {
  const [open, toggle] = useState(false);
  const [quick, showQuick] = useState(false);
  const quickButton = useRef<HTMLButtonElement>(null);
  const quickList = useRef<HTMLDivElement>(null);
  const description = useId();
  const [effortOpen, setEffortOpen] = useState(false);
  const [q, search] = useState('');
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const main = session?.planner || models[0]?.id || '';
  const model = models.find((m) => m.id === main);
  const level = session?.effort && supported(model).includes(session.effort) ? session.effort : 'default';
  const preferred = model?.defaultEffort || 'default';
  const effective = effectiveEffort(model, level);
  const items = models.filter((m) => (m.label + ' ' + m.id).toLowerCase().includes(q.trim().toLowerCase()));
  const close = useCallback(() => {
    toggle(false);
    showQuick(false);
    setEffortOpen(false);
  }, []);
  useEffect(() => {
    if (!open && !quick) return;
    function dismiss(e: Event) {
      if (!wrap.current?.contains(e.target as Node)) close();
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
    };
  }, [open, quick, close]);
  useEffect(() => {
    if (open) options.current?.querySelector('[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  useEffect(() => {
    if (quick) quickList.current?.querySelector<HTMLElement>('[aria-checked=true], button:only-of-type')?.focus();
  }, [quick]);
  const effortOptions = (
    <div
      className="bih-effort-options"
      role="menu"
      aria-label="选择思考强度"
      onKeyDown={(e) => {
        if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
        const buttons = Array.from(e.currentTarget.querySelectorAll('button'));
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        buttons[(i + buttons.length + (e.key === 'ArrowUp' ? -1 : 1)) % buttons.length]?.focus();
      }}
    >
      {model?.effortUnverified && <small>服务商未声明档位。可手动试选，接口拒绝时会提示。</small>}
      {model?.efforts?.length ? (
        supported(model).map((effort) => (
          <button
            type="button"
            role="menuitemradio"
            aria-checked={level === effort}
            key={effort}
            onClick={() => {
              patch({ effort });
              setEffortOpen(false);
              if (quick) {
                close();
                quickButton.current?.focus();
              }
            }}
          >
            <span>
              {effort === 'default' && preferred !== 'default'
                ? `跟随设置 · ${menuLabels[preferred] || labels[preferred]}`
                : menuLabels[effort] || labels[effort]}
            </span>
            {level === effort && <span aria-hidden="true">✓</span>}
          </button>
        ))
      ) : (
        <>
          <small>该模型没有可用档位。将使用模型默认值。</small>
          <button
            type="button"
            onClick={() => {
              close();
              settings();
            }}
          >
            配置该模型的可用档位
          </button>
        </>
      )}
    </div>
  );
  return (
    <div
      className="bih-model-wrap"
      ref={wrap}
      onKeyDown={(e) => {
        if ((open || quick) && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
          (quick ? quickButton : trigger).current?.focus();
        }
      }}
    >
      <button
        type="button"
        className="bih-model-trigger"
        ref={trigger}
        aria-label="切换模型与思考强度"
        aria-describedby={model ? description : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={modelLabel(model, main)}
        onClick={() => {
          if (!models.length) {
            settings();
            return;
          }
          if (open) {
            close();
            return;
          }
          showQuick(false);
          search('');
          toggle(true);
        }}
      >
        <span>{modelLabel(model, main)}</span>
        {model && (
          <small className="sr-only" id={description}>
            当前思考强度为{labels[effective]}
          </small>
        )}
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {model && (
        <button
          type="button"
          ref={quickButton}
          className="bih-effort-quick"
          title="切换思考强度"
          aria-label={`切换思考强度，当前${labels[effective]}`}
          aria-expanded={quick}
          aria-haspopup="menu"
          onClick={() => {
            toggle(false);
            setEffortOpen(false);
            showQuick(!quick);
          }}
        >
          <span>思考 ·</span>
          {labels[effective]}
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="m4 6 4 4 4-4"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      )}
      {quick && model && (
        <div ref={quickList} className="bih-model-menu bih-effort-popup">
          <strong>思考强度</strong>
          {effortOptions}
        </div>
      )}
      {open && (
        <div className="bih-model-menu" role="dialog" aria-label="模型与思考强度">
          <div className="bih-effort-menu">
            <button
              type="button"
              className="bih-effort-trigger"
              aria-expanded={effortOpen}
              aria-haspopup="menu"
              onClick={() => setEffortOpen((value) => !value)}
            >
              <span>
                <b>思考强度</b>
                <small>{supported(model).length > 1 ? labels[effective] : '模型默认'}</small>
              </span>
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d={effortOpen ? 'm4 10 4-4 4 4' : 'm4 6 4 4 4-4'}
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            {effortOpen && effortOptions}
          </div>
          <div className="bih-model-menu-heading">
            <b>当前模型 · {models.length}</b>
            <button
              type="button"
              title="管理模型与服务商"
              onClick={() => {
                close();
                settings();
              }}
            >
              管理服务商
            </button>
          </div>
          <input
            type="search"
            placeholder="搜索模型或服务商"
            aria-label="搜索模型或服务商"
            value={q}
            onChange={(e) => search(e.target.value)}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                options.current?.querySelector('button')?.focus();
              }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && items[0]) {
                e.preventDefault();
                close();
                trigger.current?.focus();
                void choose(items[0].id);
              }
            }}
          />
          <div
            className="bih-model-options"
            ref={options}
            onKeyDown={(e) => {
              if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
              const buttons = Array.from(options.current?.querySelectorAll('button') || []);
              const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
              e.preventDefault();
              buttons[(i + buttons.length + (e.key === 'ArrowUp' ? -1 : 1)) % buttons.length]?.focus();
            }}
          >
            {items.map((m) => {
              const active = main === m.id;
              return (
                <button
                  type="button"
                  key={m.id}
                  title={m.id}
                  aria-pressed={active}
                  onClick={() => {
                    close();
                    trigger.current?.focus();
                    void choose(m.id);
                  }}
                >
                  <span>{modelLabel(m)}</span>
                  {active && '✓'}
                </button>
              );
            })}
            {!items.length && <small>未找到匹配模型</small>}
          </div>
        </div>
      )}
    </div>
  );
}
