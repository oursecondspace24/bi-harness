import { useId, useLayoutEffect, useRef, useState } from 'react';
import { IconClose } from '../components/Icons';
import { AnchoredPanel } from '../components/ui';
import type { ContextUsage } from '../types';
import './ContextRing.css';

type WindowModel = {
  id: string;
  contextWindow?: number;
  contextWindowConfigured?: boolean;
  contextWindowAdvertised?: boolean;
};

const windowSources = {
  estimate: '窗口容量按模型名称估算',
  provider: '窗口容量由服务商提供',
  override: '窗口容量为手动配置',
};
const tokens = new Intl.NumberFormat('zh-CN');
const circumference = 2 * Math.PI * 7;

export function ContextRing({
  usage,
  model,
  busy,
  onCompactClick,
}: {
  usage: ContextUsage | null;
  model?: WindowModel;
  busy: boolean;
  onCompactClick: () => void;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (open) closeButton.current?.focus({ preventScroll: true });
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  // A draft can switch models before an updated overview arrives. The in-flight
  // usage from a running task, on the other hand, already has its own capacity.
  const selected = model?.id !== usage?.model_ref && model?.contextWindow ? model : undefined;
  const capacity = selected?.contextWindow || usage?.max_tokens || 0;
  const source = selected
    ? selected.contextWindowConfigured
      ? 'override'
      : selected.contextWindowAdvertised
        ? 'provider'
        : 'estimate'
    : (usage?.max_tokens_source ?? 'estimate');
  const used = usage ? Math.max(0, usage.used_tokens) : 0;
  const known = !!usage && capacity > 0;
  const percent = known ? Math.min(100, Math.round((used / capacity) * 1000) / 10) : 0;
  const capacityLabel = capacity > 0 ? `${tokens.format(capacity)} tokens` : '尚未获取';
  const label = known
    ? `上下文窗口：已用约 ${percent}%（${tokens.format(used)} / ${capacityLabel}），${windowSources[source]}；查看详情`
    : `上下文窗口：${capacityLabel}，使用量尚未计算；查看详情`;
  const tone = known && percent >= usage.auto_compact_threshold ? 'warning' : 'normal';

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="cdx-ctx-ring-btn"
        data-tone={tone}
        title={label}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="none" strokeWidth="2.2">
          <circle cx="9" cy="9" r="7" stroke="var(--ui-border)" />
          {percent > 0 && (
            <circle
              cx="9"
              cy="9"
              r="7"
              stroke="currentColor"
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - percent / 100)}
              strokeLinecap="round"
              transform="rotate(-90 9 9)"
            />
          )}
        </svg>
      </button>
      {open && (
        <AnchoredPanel
          anchor={trigger}
          close={() => setOpen(false)}
          id={panelId}
          role="dialog"
          ariaLabel="上下文窗口"
          className="bih-context-info"
        >
          <header>
            <strong>上下文窗口</strong>
            <button type="button" ref={closeButton} aria-label="关闭详情" onClick={close}>
              <IconClose />
            </button>
          </header>
          {known ? (
            <>
              <div className="bih-context-ratio">
                <span>已用约 {percent}%</span>
                <span>剩余约 {Number((100 - percent).toFixed(1))}%</span>
              </div>
              <div
                className="bih-context-meter"
                data-tone={tone}
                role="meter"
                aria-label="上下文占用"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
              >
                <div style={{ width: `${percent}%` }} />
              </div>
              <dl>
                <dt>已使用</dt>
                <dd>{tokens.format(used)} tokens</dd>
                <dt>可用</dt>
                <dd>{tokens.format(Math.max(0, capacity - used))} tokens</dd>
                <dt>窗口容量</dt>
                <dd>{capacityLabel}</dd>
              </dl>
              <p>用量为估算值，达到 {usage.auto_compact_threshold}% 时自动压缩。</p>
            </>
          ) : (
            <p>使用量尚未计算。窗口容量：{capacityLabel}。</p>
          )}
          {capacity > 0 && <p>{windowSources[source]}。</p>}
          <footer>
            {busy && <small>任务进行中</small>}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                close();
                onCompactClick();
              }}
            >
              手动压缩
            </button>
          </footer>
        </AnchoredPanel>
      )}
    </>
  );
}
