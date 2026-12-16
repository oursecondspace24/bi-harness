import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiFetch, apiUrl, confirmAction } from '../platform/bridge';
import type { AgentJobSummary, ContextUsage, PublicLLMStatus } from '../types';
import {
  IconArrowUp,
  IconClose,
  IconPlus,
  IconStop,
  IconFile,
  IconFolder,
  IconImage,
  IconLayoutGrid,
  IconFilePlus,
} from '../components/Icons';
import { AnchoredPanel, Checkbox, Dialog, Dropdown, Radio } from '../components/ui';
import { ComposerPicker, modelLabel, type ModelChoice } from './ComposerPicker';
import './composer.css';
import { authorizePreview, runPreview, endPreview, usePreviewChat, type Attachment } from './PreviewBridge';

import { draftRefs, Message, useMentions } from './AgentExtras';
import { modes, type Mode, type Session, type HarnessOverview } from './Harness';
import { path, request, restore, setCanvas, useCanvas } from './canvasStore';
interface ToolStepView {
  tool: string;
  category: string;
  status: 'running' | 'waiting_approval' | 'ok' | 'error';
  argsPreview?: string;
  resultPreview?: string;
  images?: Array<{ asset_id: string; filename: string; url: string }>;
  tables?: Array<{ title: string; columns: string[]; rows: Array<Record<string, unknown>>; row_count: number }>;
}

interface ApprovalRequestView {
  approval_id: string;
  tool_name: string;
  category: string;
  summary: string;
  diff_preview: string;
  args?: Parameters<typeof authorizePreview>[1];
}

interface GrillPromptView {
  prompt_id: string;
  question: string;
  options: string[];
  allow_multi?: boolean;
  context_note?: string;
}

interface PlanPromptView {
  prompt_id: string;
  title: string;
  summary?: string;
  steps: string[];
  affected_files?: string[];
  verification_items?: string[];
}

type GoalItems = NonNullable<AgentJobSummary['goal_checklist']>;

interface BtwCardView {
  id: string;
  question: string;
  answer: string;
  model?: string;
  loading?: boolean;
}

interface ChatMsg {
  job_id?: string;
  document_id?: string;
  target_widget_id?: string;
  change_group?: string;
  role: string;
  kind?: string;
  content: string;
  command_mode?: string;
  goal_checklist?: GoalItems | null;
  image_ids?: string[];
  file_refs?: string[];
  tool_calls?: Array<{ tool: string; error?: boolean; result_preview?: string; image_ids?: string[] }>;
  at?: string;
}

type WithdrawnContext = {
  target_widget_id?: string | null;
  revision?: string;
  document_id?: string;
  permission?: Mode;
  options?: Partial<Session>;
};
const withdrawing = new Set<string>();
const withdrawalEvent = 'bih:queue-withdrawal';
const sendModeChangedEvent = 'bih:send-mode-changed';
const contextWindowChangedEvent = 'bih:context-window-updated';
type SendMode = 'steer' | 'queue';
const modelNotice = '尚未配置模型。请先填写默认 API 或添加服务商，草稿已保留。';
function priorContexts(key: string): WithdrawnContext[] {
  try {
    const data = JSON.parse(sessionStorage.getItem(key + ':withdrawn') || '[]');
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function changedContext(
  records: WithdrawnContext[],
  session: Session | undefined,
  model: string,
  documentId: string,
  permission: Mode,
  widget?: string,
) {
  const changed = new Set<string>();
  for (const record of records) {
    if (record.document_id !== undefined && record.document_id !== documentId) changed.add('看板');
    if (record.permission && record.permission !== permission) changed.add('权限');
    if (record.target_widget_id !== undefined && (record.target_widget_id || '') !== (widget || ''))
      changed.add('组件引用');
    if (
      widget &&
      record.target_widget_id === widget &&
      record.revision &&
      useCanvas.getState().revisions[widget] !== record.revision
    )
      changed.add('组件版本');
    const old = record.options;
    if (!old) continue;
    if (old.planner && old.planner !== model) changed.add('主模型');
    if ((old.effort || 'default') !== (session?.effort || 'default')) changed.add('思考强度');
  }
  return [...changed].join('、');
}

const SLASH_COMMANDS = [
  { cmd: '/plan', label: '/plan', desc: '先生成实施计划，批准后再修改', origin: '内置' },
  { cmd: '/grill-me', label: '/grill-me', desc: '逐题确认需求和设计选择', origin: '内置' },
  { cmd: '/goal', label: '/goal', desc: '自主执行并检查结果', origin: '内置' },
  { cmd: '/btw', label: '/btw', desc: '不中断当前任务的旁路快问', origin: '内置' },
  { cmd: '/compact', label: '/compact', desc: '摘要早期对话，释放上下文', origin: '内置' },
  { cmd: '/skills', label: '/skills', desc: '列出当前可用技能', origin: '内置' },
  { cmd: '/models', label: '/models', desc: '打开模型与服务商设置', origin: '内置' },
  { cmd: '/tasks', label: '/tasks', desc: '查看后台任务', origin: '内置' },
];
const INLINE_SLASH_COMMANDS = new Set(['/plan', '/grill-me', '/goal']);

function followsUriScheme(prefix: string) {
  return /(?:^|\b)(?:https?|ftp|file|mailto):$/i.test(prefix);
}

function slashRangeAt(input: string, cursor: number) {
  const caret = Math.max(0, Math.min(cursor, input.length));
  const before = input.slice(0, caret);
  const match = /(^|[\s([{,，:：;；!?！？。]|\p{Script=Han})\/([a-z\d_-]*)$/iu.exec(before);
  if (!match) return null;
  const start = caret - match[2].length - 1;
  const prefix = input.slice(0, start);
  if (followsUriScheme(prefix)) return null;
  // Offer a completion directly after Chinese prose, but not mid-path or in a URL.
  const needsSpace = /[\p{Script=Han}。]/u.test(match[1]);
  if (needsSpace && /[/\\@][^\s，。；！？]*$/u.test(prefix)) return null;
  let end = caret;
  while (end < input.length && /[a-z\d_-]/i.test(input[end])) end++;
  if (/[/\\]/.test(input.charAt(end))) return null;
  return { start, end, needsSpace, query: input.slice(start + 1, end).toLowerCase() };
}

type ComposerModel = ModelChoice & {
  contextWindow?: number;
  contextWindowConfigured?: boolean;
  contextWindowAdvertised?: boolean;
};

interface StreamingChatPanelProps {
  skills?: { name: string; title?: string; description?: string; scope?: string }[];
  contextBar?: ReactNode;
  onOpenFiles?: () => void;
  onOpenBoard?: () => void;
  onRevealPreview?: () => void;
  onCardAttached?: () => void;
  onNewBoard?: () => void;
  onFirstSend?: () => Promise<string>;
  onBeforeSend?: () => Promise<void>;
  session?: Session;
  queued?: HarnessOverview['queued'];
  defaultSendMode?: SendMode;
  documentId?: string;
  sourceLabel?: string;
  projectMode?: Mode | 'inherit';
  onBoard?: (id: string) => void;
  onSession?: (patch: Partial<Session>) => void;
  onProjectMode?: (mode: Mode | 'inherit') => void;
  projectId: string;
  chatHistory: ChatMsg[];
  contextUsage: ContextUsage | null;
  activeJob: AgentJobSummary | null;
  permissionMode: Mode;
  llmStatus: PublicLLMStatus | null;
  availableModels: ComposerModel[];
  draftPrompt?: string | null;
  onConsumeDraftPrompt?: () => void;
  onChangePermissionMode: (mode: Mode) => void;
  onQuickSwitchModel: (modelId: string) => void;
  onOpenLlmSettings: () => void;
  onLiveCanvasRefresh: (targets: string[], toolName?: string) => void;
  onTurnFinished: () => void;
}

function GoalChecklist({ items, live = false }: { items: GoalItems; live?: boolean }) {
  const completed = items.filter((item) => item.status === 'done').length;
  return (
    <details className="cdx-goal-card" open={live} aria-label={live ? '当前任务清单' : '历史任务清单'}>
      <summary>
        <span>/goal 自主任务清单</span>
        <span className="tabular" aria-live={live ? 'polite' : undefined}>
          {completed}/{items.length} 已完成
        </span>
      </summary>
      <ul className="cdx-goal-list">
        {items.map(({ id, title, status, note }, index) => (
          <li key={`${id}:${index}`} className={`cdx-goal-row ${status}`}>
            <span role="img" aria-label={status === 'done' ? '已完成' : status === 'in_progress' ? '进行中' : '待开始'}>
              {status === 'done' ? '✓' : status === 'in_progress' ? '●' : '○'}
            </span>
            <div>
              {title}
              {note?.trim() && <small>{note}</small>}
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

function ContextRing({
  usage,
  model,
  busy,
  onCompactClick,
}: {
  usage: ContextUsage | null;
  model?: ComposerModel;
  busy: boolean;
  onCompactClick: () => void;
}) {
  // Draft model choices are local until the first send. The token estimate is
  // shared across models, but the capacity in the last overview may be stale.
  const selectedWindow = model?.id !== usage?.model_ref ? model?.contextWindow : undefined;
  const capacity = selectedWindow || usage?.max_tokens || 0;
  const pct = Math.max(
    0,
    Math.min(100, usage && selectedWindow ? (usage.used_tokens / selectedWindow) * 100 : usage?.usage_pct ?? 0),
  );
  const compactTokens = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}k` : n.toLocaleString());
  const source = selectedWindow
    ? model?.contextWindowConfigured ? 'override' : model?.contextWindowAdvertised ? 'provider' : 'estimate'
    : usage?.max_tokens_source ?? 'estimate';
  const estimated = source === 'estimate';
  const windowLabel = estimated ? '窗口容量按模型名称估算' : source === 'provider' ? '窗口容量由服务商提供' : '窗口容量为手动配置';
  const prefix = estimated ? '≈' : '';
  const visibleUsage = usage
    ? `${Math.round(pct)}% · ${prefix}${compactTokens(usage.used_tokens)}/${compactTokens(capacity)}`
    : capacity
      ? `上下文 · ${prefix}${compactTokens(capacity)}`
      : '上下文';
  const pendingLabel = capacity
    ? `上下文窗口：${estimated ? '约 ' : ''}${capacity.toLocaleString()} tokens，使用量尚未计算；点击压缩`
    : '上下文窗口占比尚未计算；点击压缩';
  const r = 7;
  const c = 2 * Math.PI * r;
  const dash = c - (pct / 100) * c;
  const strokeColor = pct >= 75 ? '#c2410c' : pct >= 50 ? '#b45309' : '#52525b';
  const titleText = usage
    ? `上下文占用约 ${pct.toFixed(1)}%（${usage.used_tokens.toLocaleString()} / ${capacity.toLocaleString()} tokens；${windowLabel}，使用量为估算 · 满 ${usage.auto_compact_threshold}% 自动压缩）。点击立即 /compact`
    : pendingLabel;

  return (
    <button
      type="button"
      className="cdx-ctx-ring-btn"
      title={titleText}
      aria-label={
        usage
          ? `上下文窗口：约占用 ${pct.toFixed(0)}%，${usage.used_tokens.toLocaleString()} / ${capacity.toLocaleString()} tokens，${windowLabel}；点击压缩`
          : pendingLabel
      }
      disabled={busy}
      onClick={onCompactClick}
    >
      <svg width="18" height="18" viewBox="0 0 18 18">
        <circle cx="9" cy="9" r={r} fill="none" stroke="#e4e4e7" strokeWidth="2.2" />
        <circle
          cx="9"
          cy="9"
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2.2"
          strokeDasharray={c}
          strokeDashoffset={dash}
          strokeLinecap="round"
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="cdx-ctx-label">{visibleUsage}</span>
    </button>
  );
}

export function StreamingChatPanel({
  skills = [],
  contextBar,
  onNewBoard,
  onOpenBoard,
  onRevealPreview,
  onCardAttached,
  onOpenFiles,
  onFirstSend,
  onBeforeSend,
  session,
  queued = [],
  defaultSendMode,
  documentId = '',
  onBoard,
  onSession,
  sourceLabel,
  projectMode,
  onProjectMode,
  projectId,
  chatHistory,
  contextUsage,
  activeJob,
  permissionMode,
  llmStatus,
  availableModels,
  draftPrompt,
  onConsumeDraftPrompt,
  onChangePermissionMode,
  onQuickSwitchModel,
  onOpenLlmSettings,
  onLiveCanvasRefresh,
  onTurnFinished,
}: StreamingChatPanelProps) {
  const sid = session?.session_id || 'default';
  const sessionQuery = `session_id=${sid}`;
  const draftKey = `bih:draft:${projectId}:${sid}`;
  const previousDraft = useRef(draftKey);
  const [input, setInput] = useState(() => sessionStorage.getItem(draftKey) || '');
  const [sendMode, setSendMode] = useState<SendMode>(() => {
    if (defaultSendMode) return defaultSendMode;
    try {
      return localStorage.getItem('bih:default-send-mode') === 'queue' ? 'queue' : 'steer';
    } catch {
      return 'steer';
    }
  });
  useEffect(() => {
    if (defaultSendMode) setSendMode(defaultSendMode);
  }, [defaultSendMode]);
  const [busyQueueActions, setBusyQueueActions] = useState(() => new Set<string>());
  useEffect(() => {
    const onModeChanged = (event: Event) => {
      const mode = (event as CustomEvent).detail === 'queue' ? 'queue' : 'steer';
      setSendMode(mode);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'bih:default-send-mode')
        setSendMode(event.newValue === 'queue' ? 'queue' : 'steer');
    };
    window.addEventListener(sendModeChangedEvent, onModeChanged);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(sendModeChangedEvent, onModeChanged);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  useEffect(() => {
    if (previousDraft.current !== draftKey) {
      if (previousDraft.current.endsWith(':new')) {
        sessionStorage.removeItem(previousDraft.current);
        sessionStorage.removeItem(previousDraft.current + ':refs');
      }
      previousDraft.current = draftKey;
    }
    if (input) sessionStorage.setItem(draftKey, input);
    else sessionStorage.removeItem(draftKey);
  }, [draftKey, input]);
  const [starting, setStarting] = useState(false);
  const [withdrawn, setWithdrawn] = useState(() => priorContexts(draftKey));
  const [busyWithdrawals, setBusyWithdrawals] = useState(() => new Set(withdrawing));
  const [removed, setRemoved] = useState<string[]>([]);
  const needsModel = llmStatus?.configured === false && availableModels.length === 0;
  const live = useRef({ session, documentId, permissionMode, onFirstSend, onBoard, onTurnFinished });
  live.current = { session, documentId, permissionMode, onFirstSend, onBoard, onTurnFinished };
  const { target, editor, cursor, moveCursor, key, popup, fileRefs, setFileRefs } = useMentions(
    projectId,
    input,
    setInput,
    draftKey,
  );
  const widgets = useCanvas((state) => state.page?.widgets);
  const alive = useRef(false);
  const ended = useRef<string | null>(null);
  const seq = useRef(0);
  const lastJob = useRef('');
  const retry = useRef(0);
  const [attempt, reconnect] = useState(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      abortRef.current?.abort();
      clearTimeout(retry.current);
    };
  }, []);
  const [streaming, setStreaming] = useState(false);
  const [statusLine, setStatusLine] = useState<string | null>(null);
  const [liveAssistantText, setLiveAssistantText] = useState('');
  const [liveTools, setLiveTools] = useState<ToolStepView[]>([]);
  const [pendingApproval, setPendingApproval] = useState<ApprovalRequestView | null>(null);
  const [rejectFeedback, setRejectFeedback] = useState('');
  const [pendingGrill, setPendingGrill] = useState<GrillPromptView | null>(null);
  const [grillCustomText, setGrillCustomText] = useState('');
  const [grillMultiSel, setGrillMultiSel] = useState<string[]>([]);
  const [grillSubmitting, setGrillSubmitting] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<PlanPromptView | null>(null);
  const [planFeedback, setPlanFeedback] = useState('');
  const [goalItems, setGoalItems] = useState<GoalItems>([]);
  const [btwCards, setBtwCards] = useState<BtwCardView[]>([]);
  const [liveUsage, setLiveUsage] = useState<ContextUsage | null>(contextUsage);
  useEffect(() => {
    let controller: AbortController | undefined;
    const onChanged = () => {
      controller?.abort();
      controller = new AbortController();
      void request<{ usage: ContextUsage }>(
        path(projectId) + '/chat/usage?' + sessionQuery,
        'GET',
        undefined,
        controller.signal,
      )
        .then((data) => {
          if (alive.current && !attachedJobIdRef.current && data.usage) setLiveUsage(data.usage);
        })
        .catch(() => {});
    };
    window.addEventListener(contextWindowChangedEvent, onChanged);
    return () => {
      controller?.abort();
      window.removeEventListener(contextWindowChangedEvent, onChanged);
    };
  }, [projectId, sessionQuery]);
  const [compactNotice, setCompactNotice] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [liveCanvasBadge, setLiveCanvasBadge] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachedImageIds = attachments.map((image) => image.asset_id);
  const afterAttachment = useRef(onCardAttached);
  afterAttachment.current = onCardAttached;
  const attachImage = useCallback(
    (image: Attachment) => {
      setAttachments((prev) => [...prev, image]);
      if (image.card) {
        afterAttachment.current?.();
        requestAnimationFrame(() => editor.current?.focus());
      }
    },
    [editor],
  );
  usePreviewChat(projectId, sid, documentId, attachImage);
  useEffect(() => setAttachments((prev) => prev.filter((img) => !img.card)), [documentId]);
  const [slashIdx, setSlashIdx] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const composerRef = useRef<HTMLDivElement>(null);

  // A withdrawal can finish after the composer unmounts. Commit it to the
  // original session's draft, then notify only the matching mounted composer.
  useEffect(() => {
    function onWithdraw(event: Event) {
      const { key, id, error } = (event as CustomEvent).detail;
      if (key !== draftKey) return;
      setBusyWithdrawals(new Set(withdrawing));
      if (error) {
        setCompactNotice(error);
        live.current.onTurnFinished();
        return;
      }
      setCompactNotice(null);
      setRemoved((prev) => [...prev, id]);
      setInput(sessionStorage.getItem(key) || '');
      setFileRefs(draftRefs(key));
      setWithdrawn(priorContexts(key));
      live.current.onTurnFinished();
    }
    window.addEventListener(withdrawalEvent, onWithdraw);
    return () => window.removeEventListener(withdrawalEvent, onWithdraw);
  }, [draftKey, setFileRefs]);

  async function withdraw(q: HarnessOverview['queued'][number]) {
    const token = draftKey + ':' + q.id;
    if (withdrawing.has(token)) return;
    withdrawing.add(token);
    setBusyWithdrawals(new Set(withdrawing));
    let error = '';
    try {
      const result = await request<WithdrawnContext & { message?: string; file_refs?: string[] }>(
        path(projectId) + '/sessions/' + sid + '/queue/' + q.id,
        'DELETE',
      );
      const { file_refs, message, ...context } = result;
      const text = [sessionStorage.getItem(draftKey), message || q.message].filter(Boolean).join('\n');
      const refs = [...new Set([...draftRefs(draftKey), ...(file_refs || [])])];
      sessionStorage.setItem(draftKey, text);
      sessionStorage.setItem(draftKey + ':refs', JSON.stringify(refs));
      sessionStorage.setItem(draftKey + ':withdrawn', JSON.stringify([...priorContexts(draftKey), context]));
    } catch (e) {
      error = String(e);
    } finally {
      withdrawing.delete(token);
      window.dispatchEvent(new CustomEvent(withdrawalEvent, { detail: { key: draftKey, id: q.id, error } }));
    }
  }

  async function sendQueuedNow(q: HarnessOverview['queued'][number]) {
    const token = draftKey + ':' + q.id;
    if (withdrawing.has(token) || busyQueueActions.has(q.id)) return;
    setBusyQueueActions((prev) => new Set(prev).add(q.id));
    try {
      const result = await request<{ queued: boolean; notice?: string }>(
        path(projectId) + '/sessions/' + sid + '/queue/' + q.id + '/send-now',
        'POST',
        {},
      );
      if (!result.queued) setRemoved((prev) => [...prev, q.id]);
      setCompactNotice(result.notice || (result.queued ? '当前任务结束后优先发送。' : '已直接发送，任务已启动。'));
      onTurnFinished();
    } catch (e) {
      setCompactNotice(`直接发送失败：${String(e)}`);
    } finally {
      setBusyQueueActions((prev) => {
        const next = new Set(prev);
        next.delete(q.id);
        return next;
      });
    }
  }

  const widgetToRestore = withdrawn.length === 1 ? withdrawn[0] : undefined;
  const recoverable = widgetToRestore?.target_widget_id;
  const attemptedRestore = useRef<WithdrawnContext | undefined>(undefined);
  useEffect(() => {
    if (!recoverable || !widgetToRestore || attemptedRestore.current === widgetToRestore) return;
    const canvas = useCanvas.getState();
    if (
      canvas.pid !== projectId ||
      canvas.documentId !== documentId ||
      widgetToRestore.document_id !== documentId ||
      !canvas.byId[recoverable]
    )
      return;
    attemptedRestore.current = widgetToRestore;
    if (!canvas.target && (!widgetToRestore.revision || widgetToRestore.revision === canvas.revisions[recoverable]))
      setCanvas({ target: recoverable, selected: recoverable });
  }, [recoverable, widgetToRestore, projectId, documentId, widgets]);
  const planner = session?.planner || availableModels[0]?.id || '';
  const contextChanges = changedContext(withdrawn, session, planner, documentId, permissionMode, target?.id);
  const changedNotice = contextChanges ? `已撤回，${contextChanges}与排队时不同。请核对后再发送。` : '';
  const clearWithdrawal = () => {
    sessionStorage.removeItem(draftKey + ':withdrawn');
    setWithdrawn([]);
  };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const attachedJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    // An overview can reflect the model chosen for the next turn, not the
    // in-flight model whose actual usage is arriving over SSE.
    if (!attachedJobIdRef.current) setLiveUsage(contextUsage);
  }, [contextUsage]);

  useEffect(() => {
    if (!needsModel) setCompactNotice((prev) => (prev === modelNotice ? null : prev));
  }, [needsModel]);

  useEffect(() => {
    if (draftPrompt) {
      setInput(draftPrompt);
      onConsumeDraftPrompt?.();
    }
  }, [draftPrompt, onConsumeDraftPrompt]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [chatHistory, liveAssistantText, liveTools, pendingApproval, pendingGrill, pendingPlan, goalItems, btwCards]);

  // Detach cleanly when switching workbenches (NEVER cancels backend job!)
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    attachedJobIdRef.current = null;
    setStreaming(false);
    setStatusLine(null);
    setLiveAssistantText('');
    setLiveTools([]);
    setPendingApproval(null);
    setPendingGrill(null);
    setPendingPlan(null);
    setGoalItems([]);
    setLiveCanvasBadge(null);
    setCompactNotice(null);
  }, [projectId]);

  const attachToJobStream = useCallback(
    async (pid: string, jobId: string, streamSid = sid) => {
      if (!alive.current || ended.current === jobId || attachedJobIdRef.current === jobId) return;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      attachedJobIdRef.current = jobId;

      setStreaming(true);
      if (lastJob.current !== jobId) {
        lastJob.current = jobId;
        seq.current = 0;
        setLiveAssistantText('');
        setLiveTools([]);
        setPendingApproval(null);
        setPendingGrill(null);
        setPendingPlan(null);
        setGoalItems(activeJob?.job_id === jobId ? activeJob.goal_checklist || [] : []);
        setStatusLine('正在同步后台任务…');
      }

      try {
        const resp = await apiFetch(
          `/api/projects/${encodeURIComponent(pid)}/agent/stream?session_id=${encodeURIComponent(streamSid)}&after_seq=${seq.current}&job_id=${encodeURIComponent(jobId)}`,
          {
            method: 'GET',
            signal: ctrl.signal,
          },
        );
        if (resp.status === 409) {
          ended.current = jobId;
          setStreaming(false);
          live.current.onTurnFinished();
          return;
        }
        if (!resp.ok || !resp.body) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
              .join('');
            if (!dataLine) continue;
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(dataLine);
            } catch {
              continue;
            }
            if (ctrl.signal.aborted || ev.job_id !== jobId || Number(ev.seq) <= seq.current) continue;
            if (Number(ev.seq) !== seq.current + 1) throw Error('需要补发事件');
            seq.current = Number(ev.seq);
            const et = String(ev.type || '');
            if (et === 'preview_request') {
              void runPreview(ev);
              continue;
            }
            if (et === 'document_created') {
              if (ev.adopted !== false) live.current.onBoard?.(String(ev.document_id));
              continue;
            }
            if (et === 'status') {
              setStatusLine(String(ev.message || ''));
            } else if (et === 'effort_fallback') {
              setCompactNotice(String(ev.message));
            } else if (et === 'context_usage' && ev.usage) {
              setLiveUsage(ev.usage as ContextUsage);
            } else if (et === 'context_compacted') {
              setCompactNotice(`已自动压缩上下文：归档 ${ev.archived_count} 条早期消息，节省 ${ev.saved_pct}% token`);
            } else if (et === 'assistant_delta') {
              setLiveAssistantText((prev) => prev + String(ev.delta || ''));
            } else if (et === 'tool_start') {
              setLiveTools((prev) => [
                ...prev,
                {
                  tool: String(ev.tool || ''),
                  category: String(ev.category || 'read'),
                  status: 'running',
                  argsPreview: String(ev.args_preview || ''),
                },
              ]);
            } else if (et === 'approval_required') {
              const apr = ev.approval as ApprovalRequestView;
              setPendingApproval(apr);
              setStatusLine(`等待审批：${apr.summary}`);
              setLiveTools((prev) =>
                prev.map((t, i) => (i === prev.length - 1 ? { ...t, status: 'waiting_approval' } : t)),
              );
            } else if (et === 'approval_resolved') {
              setPendingApproval(null);
              setStatusLine('审批完成，继续执行...');
            } else if (et === 'grill_question') {
              setPendingGrill({
                prompt_id: String(ev.prompt_id || ''),
                question: String(ev.question || ''),
                options: Array.isArray(ev.options) ? ev.options.map(String) : [],
                allow_multi: Boolean(ev.allow_multi),
                context_note: String(ev.context_note || ''),
              });
              setGrillCustomText('');
              setGrillMultiSel([]);
              setStatusLine('等待你的选项确认 (/grill-me)...');
            } else if (et === 'plan_approval' || et === 'plan_card') {
              setPendingPlan({
                prompt_id: String(ev.prompt_id || ''),
                title: String(ev.title || '实施计划'),
                summary: String(ev.summary || ''),
                steps: Array.isArray(ev.steps) ? ev.steps.map(String) : [],
                affected_files: Array.isArray(ev.affected_files) ? ev.affected_files.map(String) : [],
                verification_items: Array.isArray(ev.verification_items) ? ev.verification_items.map(String) : [],
              });
              setPlanFeedback('');
              setStatusLine('计划已生成，等待你批准执行 (/plan)...');
            } else if (et === 'user_prompt_resolved') {
              setPendingGrill(null);
              setPendingPlan(null);
              setStatusLine('收到回复，继续执行...');
            } else if (et === 'steering_applied') {
              setStatusLine('已应用补充要求，继续执行…');
            } else if (et === 'steering_deferred') {
              setStatusLine('补充要求已保存到会话，将在下一次发送时带上。');
            } else if (et === 'goal_checklist') {
              if (Array.isArray(ev.items)) setGoalItems(ev.items);
            } else if (et === 'tool_result') {
              const ok = Boolean(ev.ok);
              setLiveTools((prev) =>
                prev.map((t, i) =>
                  i === prev.length - 1
                    ? {
                        ...t,
                        status: ok ? 'ok' : 'error',
                        resultPreview: String(ev.preview || ''),
                        images: (ev.images as ToolStepView['images']) || [],
                        tables: (ev.tables as ToolStepView['tables']) || [],
                      }
                    : t,
                ),
              );
            } else if (et === 'canvas_refresh') {
              const targets = (ev.targets as string[]) || [];
              const toolName = String(ev.tool || '');
              setLiveCanvasBadge(`已实时同步：${targets.join(' / ')} (${toolName})`);
              onLiveCanvasRefresh(targets, toolName);
            } else if (et === 'done' || et === 'cancelled') {
              endPreview(jobId);
              setStatusLine(null);
              ended.current = jobId;
              setStreaming(false);
              setPendingApproval(null);
              setPendingGrill(null);
              setPendingPlan(null);
              setLiveAssistantText('');
              setLiveTools([]);
              attachedJobIdRef.current = null;
              live.current.onTurnFinished();
              return;
            }
          }
        }
      } catch (e) {
        if (ctrl.signal.aborted) return;
      } finally {
        if (abortRef.current === ctrl) {
          attachedJobIdRef.current = null;
          if (!ctrl.signal.aborted && ended.current !== jobId) {
            setStatusLine('连接中断，正在续传…');
            retry.current = window.setTimeout(() => {
              if (alive.current) reconnect((i) => i + 1);
            }, 1000);
          }
        }
      }
    },
    [activeJob, onLiveCanvasRefresh, onTurnFinished, sid],
  );

  // Auto re-attach if switching back to a workbench with a running background job!
  useEffect(() => {
    if (
      activeJob &&
      activeJob.project_id === projectId &&
      (activeJob.session_id || 'default') === sid &&
      (activeJob.status === 'running' || activeJob.status === 'waiting_approval' || activeJob.status === 'waiting_user')
    ) {
      void attachToJobStream(projectId, activeJob.job_id);
    }
    if (
      attempt &&
      lastJob.current &&
      lastJob.current !== ended.current &&
      (!activeJob || lastJob.current === activeJob.job_id)
    )
      void attachToJobStream(projectId, lastJob.current);
  }, [activeJob?.job_id, activeJob?.status, projectId, attempt, sid]);

  const slashChoices = useMemo(() => {
    const extras = skills
      .map((s) => ({
        cmd: '/' + s.name,
        label: '/' + s.name,
        desc: s.title || s.description || '技能',
        origin: s.scope === 'builtin' ? '内置' : '本地',
      }))
      .filter((s) => !SLASH_COMMANDS.some((c) => c.cmd === s.cmd));
    return [...SLASH_COMMANDS, ...extras];
  }, [skills]);
  const slashRange = slashRangeAt(input, cursor);
  const inlineSlashChoices = useMemo(
    () => slashChoices.filter((choice) => INLINE_SLASH_COMMANDS.has(choice.cmd)),
    [slashChoices],
  );
  const slashAtPromptStart = !!slashRange && !input.slice(0, slashRange.start).trim();
  const visibleSlashChoices = slashAtPromptStart ? slashChoices : inlineSlashChoices;
  const slashSuggestions = useMemo(
    () =>
      slashRange
        ? visibleSlashChoices.filter(
            (choice) =>
              choice.cmd.toLowerCase().startsWith('/' + slashRange.query) ||
              choice.desc.toLowerCase().includes(slashRange.query),
          )
        : [],
    [visibleSlashChoices, slashRange?.query],
  );
  const slashMenuOpen = !popup && !slashDismissed && !!slashRange && slashSuggestions.length > 0;
  const knownSlashCommands = useMemo(
    () => new Set(slashChoices.map((choice) => choice.cmd.toLowerCase())),
    [slashChoices],
  );
  const isSlashCommandAllowedAt = useCallback((cmd: string, start: number) => {
    const normalized = cmd.toLowerCase();
    if (!knownSlashCommands.has(normalized) || followsUriScheme(input.slice(0, start))) return false;
    if (INLINE_SLASH_COMMANDS.has(normalized)) return true;
    return !input.slice(0, start).trim();
  }, [input, knownSlashCommands]);
  const commandTokens = useMemo(() => {
    const tokens: Array<{ cmd: string; start: number }> = [];
    const pattern = /(^|[\s([{,，:：;；!?！？])(\/[a-z\d_-]+)(?=$|[\s)\]},.!?:;，：；！？])/gi;
    for (const match of input.matchAll(pattern)) {
      const cmd = match[2].toLowerCase();
      const start = match.index! + match[1].length;
      if (isSlashCommandAllowedAt(cmd, start)) tokens.push({ cmd: match[2], start });
    }
    return tokens;
  }, [input, isSlashCommandAllowedAt]);
  function chooseSlashCommand(cmd: string) {
    if (!slashRange) return;
    const insertion = (slashRange.needsSpace ? ' ' : '') + cmd + ' ';
    const next = input.slice(0, slashRange.start) + insertion + input.slice(slashRange.end);
    const caret = slashRange.start + insertion.length;
    setInput(next);
    moveCursor(caret);
    setSlashIdx(0);
    setSlashDismissed(true);
    editor.current?.focus();
    requestAnimationFrame(() => {
      // Don't rewind the caret and cancel a file mention typed immediately after the command.
      if (editor.current?.value === next) editor.current.setSelectionRange(caret, caret);
    });
  }

  function deleteSlashCommandAtCaret(textarea: HTMLTextAreaElement) {
    const caret = textarea.selectionStart;
    if (caret !== textarea.selectionEnd) return false;
    const hasTrailingSpace = input[caret - 1] === ' ';
    const tokenEnd = hasTrailingSpace ? caret - 1 : caret;
    const before = input.slice(0, tokenEnd);
    const match = /(^|[\s([{,，:：;；!?！？])(\/[a-z\d_-]+)$/i.exec(before);
    if (!match) return false;
    const start = tokenEnd - match[2].length;
    if (!isSlashCommandAllowedAt(match[2], start)) return false;
    const next = input.slice(0, start) + input.slice(caret);
    setInput(next);
    moveCursor(start);
    setSlashDismissed(false);
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(start, start);
    });
    return true;
  }

  const handleUploadImageFile = async (file: File) => {
    const fd = new FormData();
    fd.append('file', file, file.name || `paste_${Date.now()}.png`);
    fd.append('tag', target ? 'patch_ref' : 'style_ref');
    try {
      const r = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/assets/upload`, {
        method: 'POST',
        body: fd,
      });
      if (!r.ok) throw Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (d.asset?.asset_id) attachImage(d.asset);
    } catch (e) {
      setCompactNotice(`附件上传失败：${String(e)}`);
    }
  };

  const handlePasteImage = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((i) => i.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    await handleUploadImageFile(file);
  };

  const requireModel = () => {
    if (!needsModel) return false;
    setCompactNotice(modelNotice);
    onOpenLlmSettings();
    return true;
  };
  const handleCompact = async (focusNote = '') => {
    if (requireModel()) return;
    if (!chatHistory.length) {
      setCompactNotice('当前没有可压缩的对话，请先发送消息。');
      return;
    }
    setCompacting(true);
    setCompactNotice(null);
    try {
      const r = await apiFetch(`${path(projectId, documentId)}/chat/compact?${sessionQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ focus_note: focusNote }),
      });
      const d = await r.json();
      if (d.usage) setLiveUsage(d.usage);
      if (d.status === 'ok') {
        setCompactNotice(`已压缩 ${d.archived_count} 条历史消息（节省 ${d.saved_pct}% token，原文仍在会话日志）`);
        onTurnFinished();
      } else {
        setCompactNotice(d.message || '当前历史较短，无需压缩');
      }
    } catch (e) {
      setCompactNotice(`压缩失败：${String(e)}`);
    } finally {
      setCompacting(false);
    }
  };

  const handleBtwQuestion = async (question: string) => {
    const cid = `btw_${Date.now()}`;
    setBtwCards((prev) => [...prev, { id: cid, question, answer: '', loading: true }]);
    const latest = live.current;
    try {
      const r = await apiFetch(`${path(projectId, latest.documentId)}/chat/btw?${sessionQuery}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, planner: latest.session?.planner || planner, effort: latest.session?.effort }),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw Error(d.message || d.error || d.detail || `HTTP ${r.status}`);
      setBtwCards((prev) =>
        prev.map((c) =>
          c.id === cid ? { ...c, answer: d.answer || '（无回答）', model: d.model, loading: false } : c,
        ),
      );
    } catch (e) {
      setBtwCards((prev) =>
        prev.map((c) =>
          c.id === cid
            ? { ...c, answer: `旁路请求失败：${e instanceof Error ? e.message : String(e)}`, loading: false }
            : c,
        ),
      );
    }
  };

  const waitingForSettings = useRef(false);
  const handleSend = async (requestedMode: SendMode = sendMode) => {
    const text = input.trim();
    if (!text || starting || waitingForSettings.current) return;
    if (!['/models', '/skills', '/tasks'].includes(text) && requireModel()) return;
    if ([...withdrawing].some((key) => key.startsWith(draftKey + ':'))) {
      setCompactNotice('正在撤回消息，请稍后再发送。');
      return;
    }
    if (onBeforeSend) {
      waitingForSettings.current = true;
      try {
        await onBeforeSend();
        if (!alive.current) return;
      } catch (e) {
        setCompactNotice(`设置未保存，已保留消息：${String(e)}`);
        return;
      } finally {
        waitingForSettings.current = false;
      }
    }

    // 1. `/btw` works EVEN WHILE main Agent job is running, and never pollutes chat_history!
    if (/^\/btw(\s+|$)/i.test(text)) {
      const q = text.replace(/^\/btw\s*/i, '').trim();
      if (!q) return;
      setInput('');
      await handleBtwQuestion(q);
      return;
    }

    // 2. `/compact` triggers instant context compaction
    if (/^\/compact(\s+|$)/i.test(text)) {
      const focus = text.replace(/^\/compact\s*/i, '').trim();
      setInput('');
      await handleCompact(focus);
      return;
    }

    if (text === '/models') {
      setInput('');
      onOpenLlmSettings();
      return;
    }
    if (text === '/skills') {
      setCompactNotice(skills.map((s) => '/' + s.name).join(' · ') || '暂无可用技能');
      setInput('');
      return;
    }
    if (text === '/tasks') {
      try {
        const info = await request<{ jobs: AgentJobSummary[] }>('/api/agent/jobs');
        setCompactNotice(
          info.jobs.map((j) => j.project_title + ' · ' + j.user_message + ' · ' + j.status).join(' ｜ ') || '暂无任务',
        );
        setInput('');
      } catch (e) {
        setCompactNotice(String(e));
      }
      return;
    }
    // Match useMentions even while a path search after Chinese prose is pending.
    if (/(?<![\w.])@[^@\n]*$/u.test(text)) {
      setCompactNotice('请从 @ 列表选择文件或目录，或删除未完成的引用。');
      return;
    }
    const latest = live.current;
    if (latest.session?.session_id !== session?.session_id) return;
    if ((target || attachments.some((img) => img.card)) && latest.documentId !== documentId) {
      setCompactNotice('看板已切换，请重新选择引用的组件。');
      return;
    }
    const delta = changedContext(
      withdrawn,
      latest.session,
      latest.session?.planner || availableModels[0]?.id || '',
      latest.documentId,
      latest.permissionMode,
      target?.id,
    );
    if (delta) {
      waitingForSettings.current = true;
      try {
        const accepted = await confirmAction(
          `撤回消息的${delta}与排队时不同。使用当前看板、模型、权限及引用发送这份草稿吗？`,
        );
        if (!accepted || !alive.current) return;
      } finally {
        waitingForSettings.current = false;
      }
    }
    const context = {
      message: text,
      permission_mode: latest.permissionMode,
      file_refs: fileRefs,
      target_widget_id: target?.id,
      revision: target ? useCanvas.getState().revisions[target.id] : undefined,
      effort: latest.session?.effort,
    };
    const clearSent = () => {
      if (withdrawn.length) clearWithdrawal();
      setInput((prev) => (prev.trim() === text ? '' : prev));
      setFileRefs((prev) => prev.filter((item) => !fileRefs.includes(item)));
      if (target && useCanvas.getState().target === target.id) setCanvas({ target: null });
    };
    if (streaming && !starting) {
      if (requestedMode === 'steer' && attachedImageIds.length) {
        setCompactNotice('引导当前任务暂不支持图片附件，请移除图片后再引导。');
        return;
      }
      const modeToken = commandTokens.find(({ cmd }) => INLINE_SLASH_COMMANDS.has(cmd.toLowerCase()));
      const needsIsolatedTurn = !!target || fileRefs.length > 0 || !!modeToken;
      const deliveryMode = requestedMode === 'steer' && needsIsolatedTurn ? 'queue' : requestedMode;
      if (deliveryMode === 'queue' && attachedImageIds.length) {
        setCompactNotice('排队暂不支持图片附件，请移除图片后再发送。');
        return;
      }
      if (deliveryMode === 'steer') {
        await submit(
          path(projectId) + '/sessions/' + sid + '/steer',
          {
            message: text,
            file_refs: fileRefs,
            document_id:
              activeJob?.project_id === projectId && (activeJob.session_id || 'default') === sid
                ? activeJob.document_id
                : undefined,
          },
          () => {
            clearSent();
            setCompactNotice('已引导当前任务，补充要求会在下一轮模型交互中应用。');
            onTurnFinished();
          },
        );
        return;
      }
      await submit(
        path(projectId) + '/sessions/' + sid + '/queue',
        { ...context, document_id: latest.documentId },
        () => {
          clearSent();
          setCompactNotice(
            requestedMode === 'queue'
              ? '已加入队列。'
              : modeToken
                ? `包含 ${modeToken.cmd} 指令，已加入队列；该指令会作为独立任务执行。`
                : '包含卡片或文件引用，已加入队列；引用内容会在当前任务结束后发送。',
          );
          onTurnFinished();
        },
      );
      return;
    }
    if (streaming || starting) return;
    setStarting(true);
    setCompactNotice(null);
    setLiveCanvasBadge(null);
    setGoalItems([]);
    const imgIds = [...attachedImageIds];

    try {
      const actualSid = sid === 'new' && latest.onFirstSend ? await latest.onFirstSend() : sid;
      if (!actualSid || actualSid === 'new') throw Error('未能创建会话，请重试。');
      if (!alive.current) return;
      const resp = await apiFetch(`${path(projectId, latest.documentId)}/agent/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...context,
          session_id: actualSid,
          active_global_filters: useCanvas.getState().filters,
          image_ids: imgIds,
          mode: 'full',
        }),
      });
      const data = await resp.json();
      if (!resp.ok || data.error) {
        setCompactNotice(data.message || data.detail || `启动失败 (HTTP ${resp.status})`);
        return;
      }
      if (!alive.current) return;
      clearSent();
      setAttachments((prev) => prev.filter((image) => !imgIds.includes(image.asset_id)));
      setStarting(false);
      live.current.onTurnFinished(); // refresh history to show persisted user turn immediately
      await attachToJobStream(projectId, data.job.job_id, actualSid);
    } catch (e) {
      setCompactNotice(`启动后台任务异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setStarting(false);
    }
  };

  const posting = useRef(false);
  async function submit(url: string, body: unknown, done: () => void): Promise<boolean> {
    if (posting.current) return false;
    posting.current = true;
    try {
      await request(url, 'POST', body);
      done();
      return true;
    } catch (e) {
      setCompactNotice(`提交失败，已保留内容：${String(e)}`);
      return false;
    } finally {
      posting.current = false;
    }
  }
  const root = `/api/projects/${encodeURIComponent(projectId)}/agent`;
  const handleCancelJob = () => {
    endPreview(lastJob.current);
    return submit(root + '/cancel?' + sessionQuery + '&job_id=' + lastJob.current, {}, () =>
      setStatusLine('正在停止…'),
    );
  };
  const handleResolveApproval = async (decision: string) => {
    if (!pendingApproval) return;
    const id = pendingApproval.approval_id;
    if (pendingApproval.category === 'preview' && decision === 'allow_once') {
      if (posting.current || !pendingApproval.args) return;
      posting.current = true;
      try {
        if (pendingApproval.args.document_id !== live.current.documentId) throw Error('请切回本轮对应的看板。');
        if (onRevealPreview) {
          onRevealPreview();
          await new Promise((resolve) => requestAnimationFrame(resolve));
          if (!alive.current) return;
        }
        await authorizePreview(id, pendingApproval.args);
        setPendingApproval((p) => (p?.approval_id === id ? null : p));
        setRejectFeedback('');
      } catch (error) {
        setCompactNotice(String(error));
      } finally {
        posting.current = false;
      }
      return;
    }
    return submit(`/api/approvals/${encodeURIComponent(id)}`, { decision, feedback: rejectFeedback.trim() }, () => {
      setPendingApproval((p) => (p?.approval_id === id ? null : p));
      setRejectFeedback('');
    });
  };
  const hasGrillAnswer = !!grillCustomText.trim() || grillMultiSel.length > 0;
  const handleSubmitGrill = () => {
    if (!pendingGrill || grillSubmitting || !hasGrillAnswer) return;
    const selected = pendingGrill.allow_multi ? grillMultiSel : grillMultiSel[0] || grillCustomText.trim();
    const prompt_id = pendingGrill.prompt_id;
    setGrillSubmitting(true);
    return submit(
      root + '/answer?' + sessionQuery,
      { prompt_id, answer: { selected, custom: grillCustomText.trim() || undefined } },
      () => setPendingGrill((p) => (p?.prompt_id === prompt_id ? null : p)),
    ).finally(() => setGrillSubmitting(false));
  };
  const handleCancelGrill = () => {
    if (!pendingGrill || grillSubmitting) return;
    const prompt_id = pendingGrill.prompt_id;
    setGrillSubmitting(true);
    return submit(
      root + '/answer?' + sessionQuery,
      { prompt_id, answer: { cancelled: true, text: '用户取消了需求确认。' } },
      () => setPendingGrill((p) => (p?.prompt_id === prompt_id ? null : p)),
    ).finally(() => setGrillSubmitting(false));
  };
  const handleSubmitPlan = (approved: boolean) => {
    if (!pendingPlan) return;
    const prompt_id = pendingPlan.prompt_id;
    return submit(
      root + '/answer?' + sessionQuery,
      { prompt_id, answer: { approved, note: planFeedback.trim() } },
      () => setPendingPlan((p) => (p?.prompt_id === prompt_id ? null : p)),
    );
  };

  async function chooseModel(id: string) {
    const previous = planner;
    if (id && id.split('::')[0] !== previous.split('::')[0]) {
      const label = modelLabel(
        availableModels.find((m) => m.id === id),
        id,
      );
      if (!(await confirmAction(`切换模型服务商后，必要的会话上下文和项目数据将发送至 ${label}。继续？`))) return;
    }
    if (!alive.current) return;
    const selected = availableModels.find((m) => m.id === id);
    const level = session?.effort || 'default';
    const patch = { effort: selected?.efforts?.includes(level) ? level : 'default' };
    if (onSession) onSession({ planner: id, ...patch });
    else onQuickSwitchModel(id);
  }

  // A chat refresh can arrive before the stream's final event. Only one copy
  // of the checklist should be visible during the handoff to saved history.
  const showLiveGoals =
    goalItems.length > 0 && !chatHistory.some((m) => m.job_id === lastJob.current && m.goal_checklist?.length);

  return (
    <div className="cdx-agent-panel" aria-label="会话与任务">
      <Dialog
        open={!!pendingGrill}
        title="/grill-me · 需求确认"
        onClose={handleCancelGrill}
        busy={grillSubmitting}
        footer={
          pendingGrill && (
            <div className="grill-dialog-actions">
              <button type="button" className="cdx-btn" disabled={grillSubmitting} onClick={handleCancelGrill}>
                取消本轮
              </button>
              <button
                type="button"
                className="cdx-btn cdx-btn-dark"
                disabled={grillSubmitting || !hasGrillAnswer}
                onClick={() => void handleSubmitGrill()}
              >
                {grillSubmitting ? '提交中…' : '提交并继续'}
              </button>
            </div>
          )
        }
      >
        {pendingGrill && (
          <div className="grill-dialog-body">
            {pendingGrill.context_note && <p className="grill-context">{pendingGrill.context_note}</p>}
            <p className="grill-question">{pendingGrill.question}</p>
            <div className="grill-options">
              {pendingGrill.options.map((option, index) => {
                const checked = grillMultiSel.includes(option);
                return (
                  <label className={`grill-option ${checked ? 'selected' : ''}`} key={`${index}:${option}`}>
                    {pendingGrill.allow_multi ? (
                      <Checkbox
                        checked={checked}
                        disabled={grillSubmitting}
                        onChange={(e) =>
                          setGrillMultiSel((prev) =>
                            e.target.checked ? [...prev, option] : prev.filter((item) => item !== option),
                          )
                        }
                      />
                    ) : (
                      <Radio
                        name={`grill-${pendingGrill.prompt_id}`}
                        checked={checked}
                        disabled={grillSubmitting}
                        onChange={() => setGrillMultiSel([option])}
                      />
                    )}
                    <span>{option}</span>
                  </label>
                );
              })}
            </div>
            <label className="grill-custom">
              <span>补充说明（可选）</span>
              <textarea
                className="cdx-input"
                rows={3}
                disabled={grillSubmitting}
                placeholder="补充你的口径或选择其他答案"
                value={grillCustomText}
                onChange={(e) => setGrillCustomText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void handleSubmitGrill();
                  }
                }}
              />
            </label>
          </div>
        )}
      </Dialog>
      {liveCanvasBadge && <div className="cdx-sync-banner">{liveCanvasBadge}</div>}
      {compactNotice && (
        <div className="cdx-sync-banner" style={{ justifyContent: 'space-between' }}>
          <span>{compactNotice}</span>
          <button type="button" className="cdx-icon-ghost" onClick={() => setCompactNotice(null)}>
            <IconClose size={12} />
          </button>
        </div>
      )}

      {showLiveGoals && <GoalChecklist key={lastJob.current} items={goalItems} live />}

      {/* Floating Isolated /btw Side Answer Cards */}
      {btwCards.length > 0 && (
        <div className="cdx-btw-stack">
          {btwCards.map((c) => (
            <div key={c.id} className="cdx-btw-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                <span className="cdx-btw-tag">/btw 旁路快问 · 不写入主上下文</span>
                <button
                  type="button"
                  className="cdx-icon-ghost"
                  aria-label="关闭旁路回答"
                  onClick={() => setBtwCards((prev) => prev.filter((x) => x.id !== c.id))}
                >
                  <IconClose size={12} />
                </button>
              </div>
              <div style={{ fontSize: '12px', fontWeight: 600, marginTop: '4px', color: '#18181b' }}>{c.question}</div>
              <div
                style={{
                  fontSize: '12px',
                  color: '#3f3f46',
                  marginTop: '4px',
                  whiteSpace: 'pre-wrap',
                  lineHeight: 1.5,
                }}
              >
                {c.loading ? '思考中...' : c.answer}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Scrollable Conversation History (ONLY this inner feed scrolls!) */}
      <div className="cdx-chat-scroll" ref={scrollRef}>
        {chatHistory.length === 0 && !streaming && (
          <div className="cdx-chat-welcome">
            <h2>今天想完成什么？</h2>
            <div>
              {[
                ['gap', '对比差异'],
                ['dashboard', '看板草图'],
                ['grill-me', '梳理口径'],
              ]
                .filter(([cmd]) => cmd === 'grill-me' || skills.some((s) => s.name === cmd))
                .map(([cmd, label]) => (
                  <button
                    key={cmd}
                    type="button"
                    className="cdx-prompt-chip"
                    onClick={() => {
                      setInput('/' + cmd + ' ');
                      editor.current?.focus();
                    }}
                  >
                    {label}
                  </button>
                ))}
            </div>
          </div>
        )}

        {chatHistory.map((m, idx) => {
          if (m.kind === 'compacted_summary') {
            return (
              <details key={idx} className="cdx-compact-divider">
                <summary>历史上下文已压缩摘要（点击展开）</summary>
                <div className="cdx-compact-body">{m.content.replace(/<\/?compacted_summary>/g, '').trim()}</div>
              </details>
            );
          }
          return (
            <div key={idx} className={`cdx-msg cdx-msg-${m.role}`}>
              {m.role === 'user' && m.command_mode && m.command_mode !== 'normal' && (
                <span className="cdx-cmd-pill">/{m.command_mode === 'grill' ? 'grill-me' : m.command_mode}</span>
              )}
              {m.target_widget_id && (
                <div className="mention-tag">
                  @{' '}
                  {(m.document_id || '') === documentId
                    ? widgets?.find((w) => w.id === m.target_widget_id)?.title || m.target_widget_id
                    : m.target_widget_id}
                </div>
              )}
              {m.file_refs?.map((ref) => (
                <span key={ref} className="mention-tag" title={ref}>
                  @ {ref}
                </span>
              ))}
              {[...(m.image_ids || []), ...(m.tool_calls || []).flatMap((t) => t.image_ids || [])].map((id) => (
                <img
                  key={id}
                  className="bih-chat-image"
                  loading="lazy"
                  src={apiUrl(`${path(projectId)}/assets/${encodeURIComponent(id)}/file`)}
                  alt={m.role === 'user' ? '参考图片' : '卡片截图'}
                />
              ))}
              {m.role === 'assistant' ? <Message value={m.content} /> : <div className="cdx-msg-body">{m.content}</div>}
              {m.role === 'assistant' && !!m.goal_checklist?.length && <GoalChecklist items={m.goal_checklist} />}
              {m.change_group && (m.document_id || '') === documentId && (
                <button className="cdx-link-btn" onClick={() => void restore(false, m.change_group)}>
                  撤销本轮画布修改
                </button>
              )}
              {m.tool_calls && m.tool_calls.length > 0 && (
                <div className="cdx-tool-pills">
                  {m.tool_calls.map((tc, ti) => (
                    <span key={ti} className={`cdx-tool-pill ${tc.error ? 'err' : ''}`}>
                      {tc.error ? '✗' : '✓'} {tc.tool}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}

        {/* Active Live Streaming Turn */}
        {streaming && (
          <div className="cdx-msg cdx-msg-assistant cdx-msg-live">
            {statusLine && <div className="cdx-live-status">{statusLine}</div>}

            {liveTools.length > 0 && (
              <details open className="tool-feed">
                <summary>执行过程 · {liveTools.length}</summary>
                {liveTools.map((t, i) => (
                  <div key={i} className="cdx-tool-step">
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px' }}>
                      <strong>
                        {t.status === 'running'
                          ? '⋯'
                          : t.status === 'waiting_approval'
                            ? '!'
                            : t.status === 'ok'
                              ? '✓'
                              : '✗'}{' '}
                        {t.tool}
                      </strong>
                      <span style={{ color: '#71717a' }}>{t.category}</span>
                    </div>
                    {t.tables?.map((table, idx) => (
                      <details key={idx}>
                        <summary>
                          {table.title} · {table.row_count} 行
                        </summary>
                        <div style={{ overflow: 'auto' }}>
                          <table>
                            <thead>
                              <tr>
                                {table.columns.map((c) => (
                                  <th key={c}>{c}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {table.rows.slice(0, 20).map((r, i) => (
                                <tr key={i}>
                                  {table.columns.map((c) => (
                                    <td key={c}>{String(r[c] ?? '—')}</td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </details>
                    ))}
                    {t.resultPreview && <div className="cdx-tool-preview">{t.resultPreview}</div>}
                    {t.images && t.images.length > 0 && (
                      <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' }}>
                        {t.images.map((im) => (
                          <img
                            key={im.asset_id}
                            src={apiUrl(im.url)}
                            alt={im.filename}
                            style={{
                              maxWidth: '100%',
                              maxHeight: '150px',
                              borderRadius: '8px',
                              border: '1px solid #e4e4e7',
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </details>
            )}

            {/* HITL Tool Approval Card */}
            {pendingApproval && (
              <div className="cdx-interactive-card warn">
                <div style={{ fontWeight: 600, fontSize: '12px', color: '#9a3412' }}>
                  待审批 · {pendingApproval.summary}
                </div>
                {pendingApproval.diff_preview && <pre className="cdx-diff-pre">{pendingApproval.diff_preview}</pre>}
                <input
                  type="text"
                  className="cdx-input"
                  style={{ fontSize: '11.5px', padding: '5px 8px' }}
                  placeholder="可选：若拒绝，写明修改意见"
                  value={rejectFeedback}
                  onChange={(e) => setRejectFeedback(e.target.value)}
                />
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-dark cdx-btn-sm"
                    onClick={() => void handleResolveApproval('allow_once')}
                  >
                    {pendingApproval.category === 'preview'
                      ? onRevealPreview
                        ? '打开看板并仅允许本轮预览'
                        : '仅允许本轮预览'
                      : '允许一次'}
                  </button>
                  {!['skill_install', 'external_pack'].includes(pendingApproval.tool_name) &&
                    pendingApproval.category !== 'preview' && (
                      <button
                        type="button"
                        className="cdx-btn cdx-btn-sm"
                        onClick={() => void handleResolveApproval('allow_category_session')}
                      >
                        本会话同类放行
                      </button>
                    )}
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-sm"
                    onClick={() => void handleResolveApproval('reject')}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            )}

            {/* Interactive /plan Approval Gate Card */}
            {pendingPlan && (
              <section className="cdx-interactive-card bih-plan-card" aria-label="实施计划">
                <small>/plan 实施计划 · 待批准</small>
                <strong>{pendingPlan.title}</strong>
                {pendingPlan.summary && <div>{pendingPlan.summary}</div>}
                <ol aria-label="实施步骤">
                  {pendingPlan.steps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ol>
                {!!pendingPlan.affected_files?.length && <small>涉及文件：{pendingPlan.affected_files.join('、')}</small>}
                {!!pendingPlan.verification_items?.length && (
                  <>
                    <strong>验证项</strong>
                    <ul aria-label="验证项">
                      {pendingPlan.verification_items.map((item, index) => (
                        <li key={index}>{item}</li>
                      ))}
                    </ul>
                  </>
                )}
                <input
                  type="text"
                  className="cdx-input"
                  aria-label="计划反馈"
                  placeholder="可选：补充要求或修改意见"
                  value={planFeedback}
                  onChange={(e) => setPlanFeedback(e.target.value)}
                />
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className="cdx-btn cdx-btn-dark cdx-btn-sm"
                    onClick={() => void handleSubmitPlan(true)}
                  >
                    批准并执行
                  </button>
                  <button type="button" className="cdx-btn cdx-btn-sm" onClick={() => void handleSubmitPlan(false)}>
                    调整计划
                  </button>
                </div>
              </section>
            )}

            <div className="cdx-msg-body">{liveAssistantText}</div>
          </div>
        )}
      </div>

      {/* Pending messages are withdrawable until dispatched. */}
      {queued
        .filter((q) => !removed.includes(q.id))
        .map((q) => (
          <div key={q.id} className="hs-row hs-queue">
            <span>
              {q.paused ? '已暂停' : '排队'} · {q.message}
            </span>
            <button
              type="button"
              disabled={busyQueueActions.has(q.id) || busyWithdrawals.has(draftKey + ':' + q.id)}
              onClick={() => void sendQueuedNow(q)}
              title="当前任务结束后优先发送；会话空闲时立即启动"
            >
              {busyQueueActions.has(q.id) ? '发送中…' : '直接发送'}
            </button>
            <button
              type="button"
              disabled={busyWithdrawals.has(draftKey + ':' + q.id) || busyQueueActions.has(q.id)}
              onClick={() => void withdraw(q)}
            >
              {busyWithdrawals.has(draftKey + ':' + q.id) ? '撤回中…' : '撤回'}
            </button>
          </div>
        ))}
      {changedNotice && (
        <div role="status" className="cdx-sync-banner">
          <span>
            {changedNotice}
            {recoverable && target?.id !== recoverable ? ` 原组件：${recoverable}` : ''}
          </span>
        </div>
      )}
      {needsModel && !chatHistory.length && !compactNotice && (
        <div className="cdx-sync-banner" role="status">
          尚未配置模型，填写默认 API 或添加服务商后即可开始对话。
          <button className="cdx-link-btn" onClick={onOpenLlmSettings}>
            打开设置
          </button>
        </div>
      )}
      <div className="cdx-composer-wrap bih-composer" ref={composerRef}>
        {popup}
        {slashMenuOpen && (
          <AnchoredPanel
            anchor={composerRef}
            close={() => setSlashDismissed(true)}
            placement="top"
            className="cdx-slash-menu"
            role="listbox"
            ariaLabel="Harness 快捷指令"
          >
            {slashSuggestions.map((item, idx) => (
              <button
                key={item.cmd}
                type="button"
                className={`cdx-slash-item ${idx === slashIdx ? 'active' : ''}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => chooseSlashCommand(item.cmd)}
              >
                <code>{item.label}</code>
                <span>{item.desc}</span>
                <small>{'origin' in item ? item.origin : ''}</small>
              </button>
            ))}
          </AnchoredPanel>
        )}

        {attachedImageIds.length > 0 && (
          <div className="cdx-attach-bar">
            {attachments.map((image) => (
              <button
                type="button"
                className="mention-tag"
                key={image.asset_id}
                aria-label={'移除附件 ' + (image.card || image.filename)}
                onClick={() => setAttachments((prev) => prev.filter((item) => item.asset_id !== image.asset_id))}
              >
                <img
                  src={apiUrl(image.url)}
                  alt={image.filename}
                  width="46"
                  height="34"
                  style={{ objectFit: 'contain', borderRadius: 4 }}
                />
                <span>{image.card ? '卡片 ' + image.card : image.filename}</span>
                <IconClose size={12} />
              </button>
            ))}
            <button type="button" className="cdx-link-btn" onClick={() => setAttachments([])}>
              清空
            </button>
          </div>
        )}

        {contextBar}
        <div className="cdx-composer-box">
          {!!fileRefs.length && (
            <div className="bih-ref-chips">
              {fileRefs.map((ref) => (
                <button
                  type="button"
                  title={ref}
                  aria-label={'移除引用 ' + ref}
                  className="mention-tag"
                  key={ref}
                  onClick={() => setFileRefs((prev) => prev.filter((r) => r !== ref))}
                >
                  <IconFile />
                  <span>{ref}</span>
                  <IconClose size={12} />
                </button>
              ))}
            </div>
          )}
          {!!commandTokens.length && (
            <div className="bih-command-tokens" aria-label="已识别的快捷指令">
              {commandTokens.map(({ cmd, start }) => (
                <button
                  type="button"
                  className="bih-command-token"
                  key={`${start}:${cmd}`}
                  title={`已插入快捷指令 ${cmd}；将光标放在其后并按 Backspace 可整段删除`}
                  onClick={() => {
                    const end = start + cmd.length;
                    const nextEnd = input[end] === ' ' ? end + 1 : end;
                    setInput(input.slice(0, start) + input.slice(nextEnd));
                    moveCursor(start);
                  }}
                >
                  <small>指令</small>
                  <code>{cmd}</code>
                  <IconClose size={12} />
                </button>
              ))}
            </div>
          )}
          {target && (
            <button className="mention-tag" onClick={() => setCanvas({ target: null })} title="解除引用">
              @ {target.title}　×
            </button>
          )}
          <textarea
            ref={editor}
            onSelect={(e) => moveCursor(e.currentTarget.selectionStart)}
            className="cdx-composer-input"
            rows={2}
            placeholder="和BI Harness一起工作"
            value={input}
            onChange={(e) => {
              moveCursor(e.target.selectionStart);
              setInput(e.target.value);
              setSlashDismissed(false);
              if (!e.target.value && withdrawn.length) clearWithdrawal();
              setSlashIdx(0);
            }}
            onPaste={(e) => void handlePasteImage(e)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || key(e)) return;
              if (e.key === 'Backspace' && deleteSlashCommandAtCaret(e.currentTarget)) {
                e.preventDefault();
                return;
              }
              if (slashMenuOpen) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIdx((i) => (i + 1) % slashSuggestions.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIdx((i) => (i - 1 + slashSuggestions.length) % slashSuggestions.length);
                  return;
                }
                if (
                  e.key === 'Tab' ||
                  (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey)
                ) {
                  e.preventDefault();
                  chooseSlashCommand((slashSuggestions[slashIdx] || slashSuggestions[0]).cmd);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                const modified = e.metaKey || e.altKey || e.ctrlKey;
                const mode =
                  modified && streaming ? (sendMode === 'steer' ? 'queue' : 'steer') : sendMode;
                void handleSend(mode);
              }
            }}
          />

          <div className="cdx-composer-bar">
            <div className="cdx-composer-left">
              <Dropdown
                className="cdx-plus-btn"
                title="添加附件或打开文件"
                align="start"
                label={<IconPlus size={18} />}
              >
                <button type="button" onClick={() => fileInputRef.current?.click()}>
                  <IconImage />
                  附带参考图
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const inputEl = editor.current;
                    const at = inputEl?.selectionStart ?? input.length;
                    const prefix = at && !/\s/.test(input[at - 1]) ? ' @' : '@';
                    const pos = at + prefix.length;
                    setInput(input.slice(0, at) + prefix + input.slice(inputEl?.selectionEnd ?? at));
                    moveCursor(pos);
                    inputEl?.focus();
                    requestAnimationFrame(() => inputEl?.setSelectionRange(pos, pos));
                  }}
                >
                  <IconFile />
                  引用文件或目录
                </button>
                {onOpenFiles && (
                  <button type="button" onClick={onOpenFiles}>
                    <IconFolder />
                    项目文件
                  </button>
                )}
                {onNewBoard && (
                  <button type="button" onClick={onNewBoard}>
                    <IconFilePlus />
                    新建看板
                  </button>
                )}
                {onOpenBoard && (
                  <button type="button" onClick={onOpenBoard}>
                    <IconLayoutGrid />
                    打开看板
                  </button>
                )}
              </Dropdown>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUploadImageFile(f);
                  e.target.value = '';
                }}
              />
              <Dropdown
                title="权限档位"
                align="start"
                className={`bih-permissions ${permissionMode === 'full' ? 'bih-unrestricted' : ''}`}
                label={
                  <>
                    <svg width="14" height="14" fill="none" viewBox="0 0 16 16" aria-hidden="true">
                      <path
                        d="M8 1.4 14 3.6v4.1c0 3.1-3.3 5.9-6 7-2.7-1.1-6-3.9-6-7V3.6L8 1.4Z"
                        stroke="currentColor"
                        strokeWidth="1.35"
                      />
                      <path
                        d="m5.2 7.7 2 2 3.6-4"
                        stroke="currentColor"
                        strokeWidth="1.35"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>{modes.find(([k]) => k === permissionMode)?.[1]}</span>
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="m4 6 4 4 4-4"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </>
                }
              >
                <small className="bih-perm-section">本次会话 · 当前来自{sourceLabel || '全局'}</small>
                {modes.map(([k, name]) => (
                  <button type="button" key={k} onClick={() => onChangePermissionMode(k as Mode)}>
                    <div className="bih-perm-copy">
                      <b>{name}</b>
                      <small>
                        {k === 'full'
                          ? '按系统用户权限跨目录读写和执行，安装技能仍需确认'
                          : k === 'auto_write'
                            ? '自动编辑项目文件，删除和执行需审批'
                            : '写入、执行与外部工具需审批'}
                      </small>
                    </div>
                    {k === permissionMode ? '✓' : ''}
                  </button>
                ))}
                {onProjectMode && (
                  <>
                    <small className="bih-perm-section">记住项目权限</small>
                    {[['inherit', '继承全局'], ...modes].map(([key, name]) => (
                      <button type="button" key={key} onClick={() => onProjectMode(key as Mode | 'inherit')}>
                        {name}
                        {key === (projectMode || 'inherit') ? ' ✓' : ''}
                      </button>
                    ))}
                  </>
                )}
              </Dropdown>
            </div>
            <div className="cdx-composer-right">
              <ContextRing
                usage={liveUsage}
                model={streaming ? undefined : availableModels.find((m) => m.id === planner)}
                busy={compacting}
                onCompactClick={() => void handleCompact('')}
              />
              <ComposerPicker
                session={session}
                models={availableModels}
                patch={(patch) => onSession?.(patch)}
                choose={chooseModel}
                settings={onOpenLlmSettings}
              />
              {streaming && input.trim() && !/^\/(btw|compact)/i.test(input.trim()) && (
                <button
                  className="bih-enqueue"
                  title="Cmd/Alt+Enter 可临时切换发送方式"
                  onClick={() => void handleSend(sendMode)}
                >
                  {sendMode === 'steer' ? '引导' : '排队'}
                </button>
              )}
              {streaming && !/^\/(btw|compact)/i.test(input.trim()) ? (
                <button
                  type="button"
                  className="cdx-send-circle stop"
                  title="中止当前后台任务"
                  aria-label="停止生成"
                  onClick={() => void handleCancelJob()}
                >
                  <IconStop size={12} />
                </button>
              ) : (
                <button
                  type="button"
                  className={`cdx-send-circle ${input.trim() ? 'ready' : ''}`}
                  disabled={starting || !input.trim()}
                  title="发送 (Enter)"
                  aria-label="发送"
                  onClick={() => void handleSend()}
                >
                  <IconArrowUp size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
