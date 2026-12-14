import { useEffect, useRef, useState } from 'react';
import { Slider, Switch } from '../components/ui';
import { IconSettings } from '../components/Icons';
import type { Session } from './Harness';

export type ModelChoice = { id: string; label: string; efforts?: string[] };
const labels: Record<string, string> = {
  default: '默认',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};
const supported = (model?: ModelChoice) => ['default', ...(model?.efforts || [])];

export function modelLabel(choice?: ModelChoice, ref = '') {
  if (!choice) return ref ? `${ref.split('::').at(-1)} · 不可用` : '配置模型';
  const [provider, ...name] = choice.label.split(' / ');
  return name.length ? `${name.join(' / ')} · ${provider}` : choice.label;
}

export function EffortSlider({
  model,
  value,
  set,
  caption = '思考强度',
}: {
  model?: ModelChoice;
  value?: string;
  set: (level: string) => void;
  caption?: string;
}) {
  const levels = supported(model);
  const effective = value && levels.includes(value) ? value : 'default';
  const [drag, move] = useState<string>();
  const moving = useRef(false);
  const current = drag || effective;
  return (
    <div className="bih-effort">
      <div>
        <b>{caption}</b>
        <span>{levels.length > 1 ? labels[current] : '模型默认'}</span>
      </div>
      {levels.length > 1 && (
        <>
          <Slider
            min={0}
            max={levels.length - 1}
            step={1}
            value={levels.indexOf(current)}
            aria-label={caption}
            aria-valuetext={labels[current]}
            onPointerDown={(e) => {
              moving.current = true;
              e.currentTarget.setPointerCapture?.(e.pointerId);
            }}
            onChange={(e) => {
              const next = levels[Number(e.target.value)];
              if (moving.current) move(next);
              else set(next);
            }}
            onPointerUp={(e) => {
              const next = levels[Number(e.currentTarget.value)];
              moving.current = false;
              move(undefined);
              if (next !== effective) set(next);
            }}
            onPointerCancel={() => {
              moving.current = false;
              move(undefined);
            }}
          />
          <div className="bih-effort-ticks">
            {levels.map((level) => (
              <button type="button" key={level} aria-pressed={level === current} onClick={() => set(level)}>
                {labels[level]}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

type Role = 'planner' | 'executor' | 'worker';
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
  choose: (id: string, role: Role) => Promise<void>;
  settings: () => void;
}) {
  const [open, toggle] = useState(false);
  const [q, search] = useState('');
  const [role, tab] = useState<Role>('planner');
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const main = session?.planner || models[0]?.id || '';
  const inherited = role === 'worker' && session?.orchestrate ? session.executor || main : main;
  const selected = role === 'planner' ? main : session?.[role] || inherited;
  const current = models.find((m) => m.id === selected);
  const model = models.find((m) => m.id === main);
  const field = role === 'planner' ? 'effort' : role === 'executor' ? 'executor_effort' : 'worker_effort';
  const level = session?.effort && supported(model).includes(session.effort) ? session.effort : 'default';
  const items = models.filter((m) => (m.label + ' ' + m.id).toLowerCase().includes(q.trim().toLowerCase()));
  useEffect(() => {
    if (!open) return;
    function close(e: Event) {
      if (!wrap.current?.contains(e.target as Node)) toggle(false);
    }
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('focusin', close, true);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('focusin', close, true);
    };
  }, [open]);
  useEffect(() => {
    if (open) options.current?.querySelector('[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open, role]);
  const change = (r: Role) => {
    tab(r);
    search('');
  };
  return (
    <div
      className="bih-model-wrap"
      ref={wrap}
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          toggle(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        className="bih-model-trigger"
        ref={trigger}
        aria-label="切换模型与思考强度"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={modelLabel(model, main)}
        onClick={() => {
          if (!models.length) {
            settings();
            return;
          }
          change('planner');
          toggle(!open);
        }}
      >
        <span>{modelLabel(model, main)}</span>
        {model && <small>{labels[level]}</small>}
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="bih-model-menu" role="dialog" aria-label="模型与思考强度">
          <div className="bih-model-tabs">
            {(
              [
                ['planner', '主模型'],
                ['executor', '执行'],
                ['worker', '子任务'],
              ] as const
            ).map(([key, text]) => (
              <button key={key} type="button" aria-pressed={role === key} onClick={() => change(key)}>
                {text}
              </button>
            ))}
            <button
              type="button"
              title="管理模型与服务商"
              onClick={() => {
                toggle(false);
                settings();
              }}
            >
              <IconSettings size={15} />
            </button>
          </div>
          {role === 'executor' && (
            <label className="bih-model-setting">
              启用编排 · 由主模型规划
              <Switch checked={!!session?.orchestrate} onChange={(e) => patch({ orchestrate: e.target.checked })} />
            </label>
          )}
          {role === 'worker' && <small>确认 /swarm 分工时可再单独调整。</small>}
          <EffortSlider
            key={field + selected}
            model={current}
            value={session?.[field]}
            set={(v) => patch({ [field]: v })}
          />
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
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && items[0]) {
                e.preventDefault();
                void choose(items[0].id, role);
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
            {role !== 'planner' && !q && (
              <button type="button" aria-pressed={!session?.[role]} onClick={() => void choose('', role)}>
                <span>{role === 'worker' && session?.orchestrate ? '跟随执行模型' : '跟随主模型'}</span>
                {!session?.[role] && '✓'}
              </button>
            )}
            {items.map((m) => {
              const active = role === 'planner' ? main === m.id : session?.[role] === m.id;
              return (
                <button
                  type="button"
                  key={m.id}
                  title={m.id}
                  aria-pressed={active}
                  onClick={() => void choose(m.id, role)}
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
