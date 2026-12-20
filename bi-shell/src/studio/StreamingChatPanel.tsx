import { TaskStarters, WelcomeHeading } from './StartPanel';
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
import { AnchoredPanel, Dropdown } from '../components/ui';
import { JobProgress, taskLabel, type Phase } from './JobProgress';
import { ContextRing } from './ContextRing';
import { InlineChoice, type GrillPromptView } from './InlineChoice';
import {
  PlanDetails,
  planFromEvent,
  Reasoning,
  ToolFeed,
  updateTools,
  type PlanData,
  type ToolRecord,
} from './TurnActivity';
import { ComposerPicker, effectiveEffort, modelLabel, type ModelChoice } from './ComposerPicker';
import './composer.css';
import {
  authorizePreview,
  attachCardScreenshot,
  runPreview,
  endPreview,
  usePreviewChat,
  type Attachment,
} from './PreviewBridge';
import type { HtmlSubcardInfo } from '../blocks/HtmlCard';

import { draftRefs, Message, useMentions } from './AgentExtras';
import { modes, type Mode, type Session, type HarnessOverview } from './Harness';
import { path, request, restore, setCanvas, useCanvas } from './canvasStore';
import {
  MarkdownComposer,
  findCardTokens,
  findSlashTokens,
  formatFileMention,
  serializeComposerMessage,
  upsertCardMentionInText,
  type CardMentionInfo,
} from './MarkdownComposer';
interface ApprovalRequestView {
  approval_id: string;
  tool_name: string;
  category: string;
  summary: string;
  diff_preview: string;
  single_use?: boolean;
  args?: Parameters<typeof authorizePreview>[1];
}

type ComposerChoice = GrillPromptView &
  ({ kind: 'grill' } | { kind: 'plan'; plan: PlanData } | { kind: 'approval'; request: ApprovalRequestView });

const SINGLE_USE_APPROVAL_TOOLS = new Set(['skill_install', 'external_pack', 'terminal_run', 'fs_delete']);

function approvalOptions(choice: ComposerChoice, canReveal: boolean) {
  if (choice.kind === 'grill') return;
  if (choice.kind === 'plan') {
    return {
      detail: <PlanDetails plan={choice.plan} />,
      decisions: [
        { value: 'approve', label: '批准并执行' },
        { value: 'adjust', label: '调整计划' },
      ],
      noteLabel: '计划反馈',
    };
  }
  const approval = choice.request;
  const preview = approval.category === 'preview';
  const label = preview ? (canReveal ? '打开看板并仅允许本轮预览' : '仅允许本轮预览') : '允许一次';
  const decisions: Array<{ value: string; label: string; hint?: string }> = [{ value: 'allow_once', label }];
  const singleUse =
    Boolean(approval.single_use) ||
    preview ||
    approval.category === 'shell_exec' ||
    SINGLE_USE_APPROVAL_TOOLS.has(approval.tool_name);
  if (!singleUse) {
    const hint =
      approval.category === 'data_exec'
        ? '本会话后续 SQL、视图与数据导入操作可免审批'
        : approval.category === 'python_exec'
          ? '本会话后续 Python 执行操作可免审批'
          : approval.category === 'exec'
            ? '本会话后续同类执行操作可免审批'
            : '本会话后续同类操作可直接执行';
    decisions.push({ value: 'allow_category_session', label: '本会话同类放行', hint });
  }
  decisions.push({ value: 'reject', label: '拒绝' });
  return { detail: approval.diff_preview, decisions };
}

type GoalItems = NonNullable<AgentJobSummary['goal_checklist']>;

interface BtwCardView {
  id: string;
  question: string;
  answer: string;
  model?: string;
  loading?: boolean;
}

export interface ChatMsg {
  job_id?: string;
  document_id?: string;
  target_widget_id?: string;
  target_subcard?: HtmlSubcardInfo | null;
  change_group?: string;
  role: string;
  kind?: string;
  content: string;
  command_mode?: string;
  goal_checklist?: GoalItems | null;
  image_ids?: string[];
  file_refs?: string[];
  tool_calls?: ToolRecord[];
  reasoning_summary?: string;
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
const LEADING_ONLY = new Set(['/btw', '/compact', '/skills', '/models', '/tasks']);

// Keep offsets identical to the textarea. Match the backend's prompt token boundaries.
function slashProse(text: string) {
  const literal = /(`+|~{3,})[\s\S]*?(?:\1|$)|(?:https?|ftp|file):\/\/[^\s，。；！？]+/gi;
  return text.replace(literal, (part) => '\0'.repeat(part.length));
}

function slashInPath(prefix: string) {
  if (/(?:^|\b)(?:https?|ftp|file|mailto|[a-z]):$/i.test(prefix)) return true;
  return /[\p{Script=Han}。]$/u.test(prefix) && /[/\\@][^\s，。；！？]*$/u.test(prefix);
}

function slashRangeAt(input: string, cursor: number) {
  const caret = Math.max(0, Math.min(cursor, input.length));
  const before = input.slice(0, caret);
  const match = /(^|[\s([{,，:：;；!?！？。]|\p{Script=Han})\/([\p{L}\p{N}_.-]*)$/u.exec(before);
  if (!match) return null;
  const start = caret - match[2].length - 1;
  if (slashInPath(input.slice(0, start))) return null;
  const needsSpace = /[\p{Script=Han}。]/u.test(match[1]);
  // Keep adjacent Chinese prose when inserting in the middle of a sentence.
  const end = caret + /^[a-z\d_.-]*/i.exec(input.slice(caret))![0].length;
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
  onShowApproval?: () => void;
  onNewBoard?: () => void;
  onFirstSend?: (promote: (sid: string) => void) => Promise<string>;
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
  pendingFileRef?: { path: string; seq: number } | null;
  onConsumeFileRef?: () => void;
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

export function StreamingChatPanel({
  skills = [],
  contextBar,
  onNewBoard,
  onOpenBoard,
  onRevealPreview,
  onCardAttached,
  onShowApproval,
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
  pendingFileRef,
  onConsumeFileRef,
  onChangePermissionMode,
  onQuickSwitchModel,
  onOpenLlmSettings,
  onLiveCanvasRefresh,
  onTurnFinished,
}: StreamingChatPanelProps) {
  const sid = session?.session_id || 'default';
  const sessionQuery = `session_id=${sid}`;
  const draftKey = `bih:draft:${projectId}:${sid}`;
  const [owner, setOwner] = useState({ key: draftKey, generation: 0 });
  const promotedSession = useRef<string | null>(null);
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
      if (event.key === 'bih:default-send-mode') setSendMode(event.newValue === 'queue' ? 'queue' : 'steer');
    };
    window.addEventListener(sendModeChangedEvent, onModeChanged);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(sendModeChangedEvent, onModeChanged);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  useEffect(() => {
    if (input) sessionStorage.setItem(draftKey, input);
    else sessionStorage.removeItem(draftKey);
  }, [draftKey, input]);
  const [starting, setStarting] = useState(false);
  const [withdrawn, setWithdrawn] = useState(() => priorContexts(draftKey));
  const [busyWithdrawals, setBusyWithdrawals] = useState(() => new Set(withdrawing));
  const [removed, setRemoved] = useState<string[]>([]);
  const needsModel = llmStatus?.configured === false && availableModels.length === 0;
  const planner = session?.planner || availableModels[0]?.id || '';
  const selectedModel = availableModels.find((m) => m.id === planner);
  // Snapshot the effective level for this request/queue entry; the session itself can keep following defaults.
  const requestSession = session && { ...session, effort: effectiveEffort(selectedModel, session.effort) };
  const live = useRef({ owner, session: requestSession, documentId, permissionMode, onFirstSend, onBoard, onTurnFinished });
  live.current = { owner, session: requestSession, documentId, permissionMode, onFirstSend, onBoard, onTurnFinished };
  const {
    target,
    editor,
    cursor,
    moveCursor,
    key,
    popup,
    fileRefs,
    knownFileSet,
    setFileRefs,
    insertFileRef,
    mentionActive,
  } = useMentions(projectId, input, setInput, draftKey);
  const targetSubcard = useCanvas((s) => (s.target && s.target === target?.id ? s.targetSubcard : null));
  const [capturingRefShot, setCapturingRefShot] = useState(false);
  const widgets = useCanvas((state) => state.page?.widgets);
  const prevSidRef = useRef(sid);

  const alive = useRef(false);
  const ended = useRef<string | null>(null);
  const seq = useRef(0);
  const lastJob = useRef('');
  const retry = useRef(0);
  const streamFailures = useRef(0);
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
  const [phase, setPhase] = useState<Phase | null>(null);
  const setStatusLine = useCallback((label: string, ev?: Record<string, unknown>) => {
    const at = typeof ev?.at === 'string' ? Date.parse(ev.at) : NaN;
    const since = Number.isFinite(at) ? at : Date.now();
    setPhase((prev) => {
      const turn = Number(ev?.step) || prev?.turn || 0;
      if (prev?.label === label && prev.turn === turn && !ev?.tool) return prev;
      return { label, turn, since };
    });
  }, []);
  const [liveAssistantText, setLiveAssistantText] = useState('');
  const [liveTools, setLiveTools] = useState<ToolRecord[]>([]);
  const [reasoning, setReasoning] = useState('');
  const [choice, setChoice] = useState<ComposerChoice | null>(null);
  const approvalId = choice?.kind === 'approval' ? choice.prompt_id : null;
  const revealApproval = useRef(onShowApproval);
  revealApproval.current = onShowApproval;
  // Reveal only the final unresolved request after a replay. The user can then
  // reopen the preview to inspect it without being sent back on every render.
  useEffect(() => {
    if (approvalId) revealApproval.current?.();
  }, [approvalId]);
  // An HTTP acknowledgement can arrive after SSE has already opened the next prompt.
  const clearChoice = useCallback((id: string) => {
    setChoice((current) => (current?.prompt_id === id ? null : current));
  }, []);
  const [answering, setAnswering] = useState(false);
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
  const imageDrafts = useRef(new Map<string, Attachment[]>());
  // A retained panel must hydrate the incoming draft before the persistence effects
  // run. Only first-send promotion is allowed to carry the old draft to a new key.
  if (owner.key !== draftKey) {
    const promoting = promotedSession.current === sid;
    setOwner({ key: draftKey, generation: owner.generation + (promoting ? 0 : 1) });
    if (!promoting) {
      setInput(sessionStorage.getItem(draftKey) || '');
      setFileRefs(draftRefs(draftKey));
      setAttachments(imageDrafts.current.get(draftKey) || []);
      setWithdrawn(priorContexts(draftKey));
    }
  }
  useEffect(() => {
    const images = attachments.filter((image) => !image.card);
    if (images.length) imageDrafts.current.set(draftKey, images);
    else imageDrafts.current.delete(draftKey);
  }, [attachments, draftKey]);
  const isCurrent = () => alive.current && live.current.owner.generation === owner.generation;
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
      const baseMsg = message || q.message;
      const missingInlineRefs = (file_refs || []).filter((r) => !baseMsg.includes(formatFileMention(r)));
      const rebuilt = missingInlineRefs.length
        ? `${missingInlineRefs.map(formatFileMention).join(' ')} ${baseMsg}`
        : baseMsg;
      const text = [sessionStorage.getItem(draftKey), rebuilt].filter(Boolean).join('\n');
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
      if (!isCurrent()) return;
      if (!result.queued) setRemoved((prev) => [...prev, q.id]);
      setCompactNotice(result.notice || (result.queued ? '当前任务结束后优先发送。' : '已直接发送，任务已启动。'));
      onTurnFinished();
    } catch (e) {
      if (isCurrent()) setCompactNotice(`直接发送失败：${String(e)}`);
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
  const contextChanges = changedContext(withdrawn, requestSession, planner, documentId, permissionMode, target?.id);
  const changedNotice = contextChanges ? `已撤回，${contextChanges}与排队时不同。请核对后再发送。` : '';
  const clearWithdrawal = () => {
    sessionStorage.removeItem(draftKey + ':withdrawn');
    setWithdrawn([]);
  };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  function jumpToLatest() {
    const feed = scrollRef.current;
    if (feed) feed.scrollTop = feed.scrollHeight;
    stickToBottom.current = true;
    setShowLatest(false);
  }
  useEffect(jumpToLatest, [draftKey]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const attachedJobIdRef = useRef<string | null>(null);
  const resumeStream = useRef<(() => void) | null>(null);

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
    const el = scrollRef.current;
    if (el && stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chatHistory, liveAssistantText, reasoning, liveTools, choice, goalItems, btwCards]);

  // Sync state smoothly on session switch WITHOUT remounting the panel (zero flicker!)
  useEffect(() => {
    if (prevSidRef.current === sid) return;
    const wasNewPromotion = prevSidRef.current === 'new' && promotedSession.current === sid;
    prevSidRef.current = sid;
    promotedSession.current = null;
    if (wasNewPromotion) {
      const blank = `bih:draft:${projectId}:new`;
      sessionStorage.removeItem(blank);
      sessionStorage.removeItem(blank + ':refs');
      imageDrafts.current.delete(blank);
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    attachedJobIdRef.current = null;
    clearTimeout(retry.current);
    ended.current = null;
    lastJob.current = '';
    seq.current = 0;
    streamFailures.current = 0;
    setStreaming(false);
    setStarting(false);
    setPhase(null);
    setLiveAssistantText('');
    setLiveTools([]);
    setReasoning('');
    setChoice(null);
    setGoalItems([]);
    setBtwCards([]);
    setRemoved([]);
    setBusyWithdrawals(new Set(withdrawing));
    setCompacting(false);
    setCompactNotice(null);
    setLiveCanvasBadge(null);
    setSlashDismissed(false);
    setSlashIdx(0);
    setLiveUsage(contextUsage);
  }, [projectId, sid, draftKey]);

  // Keep inline @[卡片:...] token synchronized with canvasStore right-click card reference
  const cardInfo: CardMentionInfo | null = useMemo(
    () => (target ? { widgetId: target.id, title: target.title, subcardTitle: targetSubcard?.title || null } : null),
    [target, targetSubcard],
  );
  const cardSyncKey = cardInfo ? `${cardInfo.widgetId}::${cardInfo.title}::${cardInfo.subcardTitle || ''}` : '';
  const lastCardSyncKey = useRef('');
  useEffect(() => {
    if (lastCardSyncKey.current === cardSyncKey) return;
    lastCardSyncKey.current = cardSyncKey;
    const curVal = editor.current?.getValue() ?? input;
    const sel = editor.current?.getSelection();
    const { text: next, caret } = upsertCardMentionInText(curVal, cardInfo, sel?.start);
    if (next !== curVal) {
      setInput(next);
      moveCursor(caret);
      if (cardInfo) {
        requestAnimationFrame(() => {
          editor.current?.setSelection(caret, caret);
          editor.current?.focus();
        });
      }
    }
  }, [cardSyncKey, cardInfo, editor, input, moveCursor]);

  // Insert file reference requested from right-pane file viewer ("引用到对话")
  const lastFileRefSeq = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingFileRef || pendingFileRef.seq === lastFileRefSeq.current) return;
    lastFileRefSeq.current = pendingFileRef.seq;
    insertFileRef(pendingFileRef.path);
    onConsumeFileRef?.();
  }, [pendingFileRef, insertFileRef, onConsumeFileRef]);

  // Detach cleanly when switching workbenches (NEVER cancels backend job!)
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    attachedJobIdRef.current = null;
    setStreaming(false);
    setPhase(null);
    setLiveAssistantText('');
    setLiveTools([]);
    setReasoning('');
    setChoice(null);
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
        streamFailures.current = 0;
        setLiveAssistantText('');
        setLiveTools([]);
        setReasoning('');
        setChoice(null);
        setGoalItems(activeJob?.job_id === jobId ? activeJob.goal_checklist || [] : []);
        setPhase({ label: '正在同步后台任务', turn: 0, since: Date.now() });
      }

      const jobReplaced = () => {
        if (ctrl.signal.aborted) return;
        ctrl.abort();
        endPreview(jobId);
        ended.current = jobId;
        attachedJobIdRef.current = null;
        setStreaming(false);
        setChoice(null);
        setPhase(null);
        setLiveAssistantText('');
        setLiveTools([]);
        setReasoning('');
        setGoalItems([]);
        live.current.onTurnFinished();
      };
      let lastEventAt = Date.now();
      const accept = (ev: Record<string, unknown>) => {
        if (ctrl.signal.aborted || ev.job_id !== jobId || Number(ev.seq) <= seq.current) return;
        if (Number(ev.seq) !== seq.current + 1) throw Error('需要补发事件');
        seq.current = Number(ev.seq);
        streamFailures.current = 0;
        lastEventAt = Date.now();
        const et = String(ev.type || '');
        if (et === 'preview_request') {
          void runPreview(ev);
          return;
        }
        if (et === 'document_created') {
          if (ev.adopted !== false) live.current.onBoard?.(String(ev.document_id));
          return;
        }
        if (
          [
            'tool_start',
            'tool_result',
            'approval_required',
            'approval_resolved',
            'grill_question',
            'plan_approval',
            'plan_card',
            'user_prompt_resolved',
          ].includes(et)
        ) {
          setLiveTools((prev) => updateTools(prev, ev));
        }
        if (et === 'reasoning_delta') {
          const text = typeof ev.delta === 'string' ? ev.delta : '';
          setReasoning((prev) => prev + text);
          if (text) setStatusLine('正在接收思考摘要', ev);
        } else if (et === 'status') {
          setStatusLine(ev.phase === 'model' ? '等待模型响应' : String(ev.message || '正在处理'), ev);
        } else if (et === 'effort_fallback') {
          setCompactNotice(String(ev.message));
        } else if (et === 'context_usage' && ev.usage) {
          setLiveUsage(ev.usage as ContextUsage);
        } else if (et === 'context_compacted') {
          setCompactNotice(`已自动压缩上下文：归档 ${ev.archived_count} 条早期消息，节省 ${ev.saved_pct}% token`);
        } else if (et === 'assistant_delta') {
          setStatusLine('正在生成回复', ev);
          setLiveAssistantText((prev) => prev + String(ev.delta || ''));
        } else if (et === 'tool_start') {
          setStatusLine(taskLabel(String(ev.tool || '')), ev);
        } else if (et === 'approval_required') {
          const apr = ev.approval as ApprovalRequestView;
          setChoice({
            kind: 'approval',
            prompt_id: apr.approval_id,
            question: apr.summary,
            options: [],
            request: apr,
          });
          setStatusLine('等待授权，请在 5 分钟内确认', ev);
        } else if (et === 'approval_resolved') {
          clearChoice(String(ev.approval_id));
          setStatusLine(
            ev.decision === 'timeout' ? '授权已超时' : ev.decision === 'reject' ? '已拒绝操作' : '已授权，正在执行',
            ev,
          );
        } else if (et === 'grill_question') {
          setChoice({
            kind: 'grill',
            prompt_id: String(ev.prompt_id || ''),
            question: String(ev.question || ''),
            options: Array.isArray(ev.options) ? ev.options.map(String) : [],
            allow_multi: Boolean(ev.allow_multi),
            context_note: String(ev.context_note || ''),
          });
          setStatusLine('等待你的回答', ev);
        } else if (et === 'plan_approval' || et === 'plan_card') {
          const plan = planFromEvent(ev);
          setChoice({ kind: 'plan', prompt_id: String(ev.prompt_id), question: plan.title, options: [], plan });
          setStatusLine('等待确认实施计划', ev);
        } else if (et === 'user_prompt_resolved') {
          clearChoice(String(ev.prompt_id));
          setStatusLine('收到回复，继续执行…');
        } else if (et === 'steering_applied') {
          setStatusLine('已应用补充要求，继续执行…');
        } else if (et === 'steering_deferred') {
          setStatusLine('补充要求已保存到会话，将在下一次发送时带上。');
        } else if (et === 'goal_checklist') {
          if (Array.isArray(ev.items)) setGoalItems(ev.items);
        } else if (et === 'tool_result') {
          setStatusLine('正在处理执行结果', ev);
        } else if (et === 'canvas_refresh') {
          const targets = (ev.targets as string[]) || [];
          const toolName = String(ev.tool || '');
          setLiveCanvasBadge(`已实时同步：${targets.join(' / ')} (${toolName})`);
          onLiveCanvasRefresh(targets, toolName);
        } else if (et === 'done' || et === 'cancelled') {
          ctrl.abort();
          endPreview(jobId);
          setPhase(null);
          ended.current = jobId;
          setStreaming(false);
          setChoice(null);
          setLiveAssistantText(String(ev.assistant_message || ''));
          setLiveTools(Array.isArray(ev.tool_calls) ? ev.tool_calls : []);
          attachedJobIdRef.current = null;
          live.current.onTurnFinished();
          return;
        }
      };

      // A buffered stream can remain open indefinitely while the server waits for
      // approval. Read the same event log by cursor without re-issuing a tool.
      const scope = new URLSearchParams({ session_id: streamSid, job_id: jobId });
      const eventsPath = `${path(pid)}/agent/events?${scope}`;
      let catchingUp = false;
      const catchUp = async () => {
        if (catchingUp || ctrl.signal.aborted) return;
        catchingUp = true;
        try {
          while (!ctrl.signal.aborted) {
            const after = seq.current;
            const resp = await apiFetch(`${eventsPath}&after_seq=${after}`, { signal: ctrl.signal });
            if (resp.status === 409) return jobReplaced();
            if (!resp.ok) return;
            const batch = await resp.json();
            for (const ev of batch.events) accept(ev);
            if (!batch.more || seq.current === after) break;
          }
        } catch {
          // The main stream and the next idle check can still make progress.
        } finally {
          catchingUp = false;
        }
      };
      const timer = window.setInterval(() => {
        if (Date.now() - lastEventAt >= 1800) void catchUp();
      }, 2000);
      const resume = () => void catchUp();
      resumeStream.current = resume;
      window.addEventListener('focus', resume);
      const stopWatching = () => {
        if (resumeStream.current === resume) resumeStream.current = null;
        window.clearInterval(timer);
        window.removeEventListener('focus', resume);
      };
      ctrl.signal.addEventListener('abort', stopWatching, { once: true });
      try {
        const resp = await apiFetch(
          `/api/projects/${encodeURIComponent(pid)}/agent/stream?session_id=${encodeURIComponent(streamSid)}&after_seq=${seq.current}&job_id=${encodeURIComponent(jobId)}`,
          {
            method: 'GET',
            signal: ctrl.signal,
          },
        );
        if (ctrl.signal.aborted) return;
        if (resp.status === 409 || resp.status === 404) return jobReplaced();
        if (resp.status === 401 || resp.status === 403) {
          setCompactNotice(`连接任务流鉴权失败 (HTTP ${resp.status})，请刷新窗口后重试。`);
          return jobReplaced();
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
            accept(ev);
            if (ctrl.signal.aborted) return;
          }
        }
      } catch {
        if (ctrl.signal.aborted) return;
      } finally {
        if (!ctrl.signal.aborted) await catchUp();
        stopWatching();
        if (abortRef.current === ctrl) {
          attachedJobIdRef.current = null;
          if (!ctrl.signal.aborted && ended.current !== jobId) {
            ctrl.abort();
            streamFailures.current += 1;
            if (streamFailures.current > 5) {
              setStreaming(false);
              setPhase(null);
              setCompactNotice('后台任务流连接多次中断，已停止自动重连；请刷新页面查看任务状态。');
              live.current.onTurnFinished();
              return;
            }
            const delayMs = Math.min(8000, 1000 * 2 ** (streamFailures.current - 1));
            setStatusLine('连接中断，正在续传…');
            retry.current = window.setTimeout(() => {
              if (alive.current) reconnect((i) => i + 1);
            }, delayMs);
          }
        }
      }
    },
    [activeJob, clearChoice, onLiveCanvasRefresh, setStatusLine, sid],
  );

  // Auto re-attach if switching back to a workbench with a running background job!
  useEffect(() => {
    if (
      activeJob &&
      activeJob.project_id === projectId &&
      (activeJob.session_id || 'default') === sid &&
      (activeJob.status === 'running' || activeJob.status === 'waiting_approval' || activeJob.status === 'waiting_user')
    ) {
      // The first stream request already replays pending prompts. Probe immediately only
      // when a later status notification reports an approval on an existing connection.
      if (activeJob.status === 'waiting_approval' && attachedJobIdRef.current === activeJob.job_id)
        resumeStream.current?.();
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
      .filter((s) => !SLASH_COMMANDS.some((c) => c.cmd === s.cmd.toLowerCase()));
    return [...SLASH_COMMANDS, ...extras];
  }, [skills]);
  const prose = useMemo(() => slashProse(input), [input]);
  const slashRange = slashRangeAt(prose, cursor);
  const inlineSlashChoices = useMemo(
    () => slashChoices.filter((choice) => !LEADING_ONLY.has(choice.cmd)),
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
  const commandTokens = useMemo(
    () =>
      findSlashTokens(input, knownSlashCommands, LEADING_ONLY).map((t) => ({
        cmd: t.value,
        start: t.from,
      })),
    [input, knownSlashCommands],
  );
  const activeSlash = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (slashMenuOpen) activeSlash.current?.scrollIntoView?.({ block: 'nearest' });
  }, [slashMenuOpen, slashIdx]);
  function chooseSlashCommand(cmd: string) {
    if (!slashRange) return;
    const punctuation = /[)\]},.!?:;，：；！？。]/.test(input.charAt(slashRange.end));
    const insertion = (slashRange.needsSpace ? ' ' : '') + cmd + (punctuation ? '' : ' ');
    const caret = slashRange.start + insertion.length;
    if (editor.current) {
      editor.current.replaceRange(slashRange.start, slashRange.end, insertion, caret);
    } else {
      setInput(input.slice(0, slashRange.start) + insertion + input.slice(slashRange.end));
    }
    moveCursor(caret);
    setSlashIdx(0);
    setSlashDismissed(true);
    editor.current?.focus();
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
      if (isCurrent() && d.asset?.asset_id) attachImage(d.asset);
    } catch (e) {
      if (isCurrent()) setCompactNotice(`附件上传失败：${String(e)}`);
    }
  };

  const handlePasteImage = async (e: React.ClipboardEvent<HTMLElement>) => {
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
      if (!isCurrent()) return;
      if (d.usage) setLiveUsage(d.usage);
      if (d.status === 'ok') {
        setCompactNotice(`已压缩 ${d.archived_count} 条历史消息（节省 ${d.saved_pct}% token，原文仍在会话日志）`);
        onTurnFinished();
      } else {
        setCompactNotice(d.message || '当前历史较短，无需压缩');
      }
    } catch (e) {
      if (isCurrent()) setCompactNotice(`压缩失败：${String(e)}`);
    } finally {
      if (isCurrent()) setCompacting(false);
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
    const rawTrimmed = input.trim();
    const text = serializeComposerMessage(rawTrimmed);
    if (!text || starting || waitingForSettings.current) return;
    const lowerCmd = text.toLowerCase();
    if (!['/models', '/skills', '/tasks'].includes(lowerCmd) && requireModel()) return;
    if ([...withdrawing].some((key) => key.startsWith(draftKey + ':'))) {
      setCompactNotice('正在撤回消息，请稍后再发送。');
      return;
    }
    if (onBeforeSend) {
      waitingForSettings.current = true;
      try {
        await onBeforeSend();
        if (!isCurrent()) return;
      } catch (e) {
        if (isCurrent()) setCompactNotice(`设置未保存，已保留消息：${String(e)}`);
        return;
      } finally {
        waitingForSettings.current = false;
      }
    }

    // 1. `/btw` works EVEN WHILE main Agent job is running, and never pollutes chat_history!
    if (/^\/btw(\s+|$)/i.test(text)) {
      const q = text.replace(/^\/btw\s*/i, '').trim();
      if (!q) {
        setCompactNotice('请在 /btw 后输入旁路快问内容，例如：/btw 当前表是否包含测试账号？');
        return;
      }
      setInput('');
      await handleBtwQuestion(q);
      return;
    }

    // 2. `/compact` triggers instant context compaction
    if (/^\/compact(\s+|$)/i.test(text)) {
      if (streaming) {
        setCompactNotice('请等待当前任务完成后再压缩会话。');
        return;
      }
      const focus = text.replace(/^\/compact\s*/i, '').trim();
      setInput('');
      await handleCompact(focus);
      return;
    }

    if (lowerCmd === '/models') {
      setInput('');
      onOpenLlmSettings();
      return;
    }
    if (lowerCmd === '/skills') {
      setCompactNotice(skills.map((s) => '/' + s.name).join(' · ') || '暂无可用技能');
      setInput('');
      return;
    }
    if (lowerCmd === '/tasks') {
      try {
        const info = await request<{ jobs: AgentJobSummary[] }>('/api/agent/jobs');
        if (!isCurrent()) return;
        setCompactNotice(
          info.jobs.map((j) => j.project_title + ' · ' + j.user_message + ' · ' + j.status).join(' ｜ ') || '暂无任务',
        );
        setInput((current) => current === input ? '' : current);
      } catch (e) {
        if (isCurrent()) setCompactNotice(String(e));
      }
      return;
    }
    // Match active (non-Escape-dismissed) @ mention before sending.
    if (mentionActive) {
      setCompactNotice('请从 @ 列表选择文件或目录，按 Esc 可作为普通文本发送。');
      return;
    }
    jumpToLatest();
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
        if (!accepted || !isCurrent()) return;
      } finally {
        waitingForSettings.current = false;
      }
    }
    const hasInlineCard = findCardTokens(rawTrimmed).length > 0;
    const activeTarget = hasInlineCard ? target : undefined;
    const activeSubcard =
      activeTarget && useCanvas.getState().target === activeTarget.id ? useCanvas.getState().targetSubcard : null;
    const context = {
      message: text,
      permission_mode: latest.permissionMode,
      file_refs: fileRefs,
      target_widget_id: activeTarget?.id,
      ...(activeSubcard ? { target_subcard: activeSubcard } : {}),
      revision: activeTarget ? useCanvas.getState().revisions[activeTarget.id] : undefined,
      effort: latest.session?.effort,
      active_global_filters: useCanvas.getState().filters,
    };
    const clearAfterSwitch = (sentSid = sid) => {
      const key = `bih:draft:${projectId}:${sentSid}`;
      if (live.current.owner.key !== key && sessionStorage.getItem(key)?.trim() === rawTrimmed) {
        sessionStorage.removeItem(key);
        sessionStorage.removeItem(key + ':refs');
        sessionStorage.removeItem(key + ':withdrawn');
        const remaining = imageDrafts.current.get(key)?.filter((image) => !attachedImageIds.includes(image.asset_id));
        if (remaining?.length) imageDrafts.current.set(key, remaining);
        else imageDrafts.current.delete(key);
      }
      if (alive.current) live.current.onTurnFinished();
    };
    const clearSent = () => {
      if (withdrawn.length) clearWithdrawal();
      setInput((prev) => (prev.trim() === rawTrimmed ? '' : prev));
      setFileRefs((prev) => prev.filter((item) => !fileRefs.includes(item)));
      if (activeTarget && useCanvas.getState().target === activeTarget.id) {
        lastCardSyncKey.current = '';
        setCanvas({ target: null, targetSubcard: null });
      }
    };
    if (streaming && !starting) {
      if (requestedMode === 'steer' && attachedImageIds.length) {
        setCompactNotice('引导当前任务暂不支持图片附件，请移除图片后再引导。');
        return;
      }
      const turnToken = commandTokens.find(({ cmd }) => !LEADING_ONLY.has(cmd.toLowerCase()));
      const needsIsolatedTurn = !!target || fileRefs.length > 0 || !!turnToken;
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
          clearAfterSwitch,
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
              : turnToken
                ? `包含 ${turnToken.cmd} 指令，已加入队列；该指令会作为独立任务执行。`
                : '包含卡片或文件引用，已加入队列；引用内容会在当前任务结束后发送。',
          );
          onTurnFinished();
        },
        clearAfterSwitch,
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
      const actualSid =
        sid === 'new' && latest.onFirstSend
          ? await latest.onFirstSend((id) => {
              promotedSession.current = id;
            })
          : sid;
      if (!actualSid || actualSid === 'new') {
        throw Error('未能创建会话，请重试。');
      }
      if (!isCurrent()) return;
      const resp = await apiFetch(`${path(projectId, latest.documentId)}/agent/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...context,
          session_id: actualSid,
          image_ids: imgIds,
          mode: 'full',
        }),
      });
      const data = await resp.json();
      if (!isCurrent()) {
        // The job belongs to its original conversation. Never attach its SSE
        // stream or clear fields on the currently visible composer.
        if (resp.ok && !data.error) clearAfterSwitch(actualSid);
        return;
      }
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
      if (isCurrent()) setCompactNotice(`启动后台任务异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (isCurrent()) setStarting(false);
    }
  };

  const posting = useRef(false);
  async function submit(url: string, body: unknown, done: () => void, afterSwitch?: () => void): Promise<boolean> {
    if (posting.current) return false;
    posting.current = true;
    try {
      await request(url, 'POST', body);
      if (isCurrent()) done();
      else afterSwitch?.();
      return true;
    } catch (e) {
      if (isCurrent()) setCompactNotice(`提交失败，已保留内容：${String(e)}`);
      return false;
    } finally {
      posting.current = false;
    }
  }
  const root = `/api/projects/${encodeURIComponent(projectId)}/agent`;
  const cancelling = useRef(false);
  const handleCancelJob = async () => {
    if (cancelling.current) return false;
    cancelling.current = true;
    endPreview(lastJob.current);
    try {
      const qs = new URLSearchParams({ session_id: sid });
      if (lastJob.current) qs.set('job_id', lastJob.current);
      await request(`${root}/cancel?${qs.toString()}`, 'POST', {});
      setStatusLine('正在停止…');
      return true;
    } catch (e) {
      setCompactNotice(`停止任务失败：${String(e)}`);
      return false;
    } finally {
      cancelling.current = false;
    }
  };
  const handleResolveApproval = async (pendingApproval: ApprovalRequestView, decision: string, feedback = '') => {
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
        clearChoice(id);
      } catch (error) {
        setCompactNotice(String(error));
      } finally {
        posting.current = false;
      }
      return;
    }
    return submit(
      `/api/approvals/${encodeURIComponent(id)}`,
      { decision, feedback: decision === 'reject' ? feedback.trim() : '' },
      () => clearChoice(id),
    );
  };
  const handleChoice = async (answer?: { selected: string | string[]; custom?: string }) => {
    if (!choice || answering || posting.current) return;
    setCompactNotice(null);
    setAnswering(true);
    try {
      if (!answer && choice.kind !== 'grill') {
        await handleCancelJob();
      } else if (choice.kind === 'approval') {
        if (typeof answer?.selected === 'string')
          await handleResolveApproval(choice.request, answer.selected, answer.custom);
      } else {
        const { prompt_id } = choice;
        const reply =
          choice.kind === 'plan'
            ? { approved: answer?.selected === 'approve', note: answer?.custom || '' }
            : (answer ?? { cancelled: true, text: '用户取消了需求确认。' });
        await submit(root + '/answer?' + sessionQuery, { prompt_id, answer: reply }, () => clearChoice(prompt_id));
      }
    } finally {
      setAnswering(false);
    }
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
    if (!isCurrent()) return;
    const selected = availableModels.find((m) => m.id === id);
    const level = session?.effort || 'default';
    const patch = { effort: selected?.efforts?.includes(level) ? level : 'default' };
    if (onSession) onSession({ planner: id, ...patch });
    else onQuickSwitchModel(id);
  }

  // The final SSE frame and saved history can arrive in either order. Keep the
  // result visible during the handoff without showing the same turn twice.
  const savedTurn = chatHistory.some((m) => m.role === 'assistant' && m.job_id === lastJob.current);
  const showLiveTurn = !savedTurn && (streaming || !!liveAssistantText || !!reasoning || liveTools.length > 0);
  useEffect(() => {
    if (!savedTurn || streaming) return;
    setLiveAssistantText('');
    setLiveTools([]);
    setReasoning('');
    setGoalItems([]);
  }, [savedTurn, streaming]);

  const welcome = !chatHistory.length && !showLiveTurn && !choice && !queued.length && !btwCards.length;
  function startTask(cmd: string) {
    const view = editor.current;
    if (!view) return;
    // Switch just the starter command, preserving the user's draft and undo history.
    const previous = view.getValue().match(/^\/(gap|dashboard|grill-me)(?:[ \t]+|$)/)?.[0] || '';
    const prefix = '/' + cmd + ' ';
    view.replaceRange(0, previous.length, prefix, view.getValue().length - previous.length + prefix.length);
    setSlashDismissed(true);
    view.focus();
  }

  return (
    <div className="cdx-agent-panel" data-welcome={welcome} data-choosing={!!choice} aria-label="会话与任务">
      {liveCanvasBadge && (
        <div className="cdx-sync-banner" style={{ justifyContent: 'space-between' }}>
          <span>{liveCanvasBadge}</span>
          <button
            type="button"
            className="cdx-icon-ghost"
            aria-label="关闭同步提示"
            onClick={() => setLiveCanvasBadge(null)}
          >
            <IconClose size={12} />
          </button>
        </div>
      )}
      {compactNotice && (
        <div className="cdx-sync-banner" style={{ justifyContent: 'space-between' }}>
          <span>{compactNotice}</span>
          <button type="button" className="cdx-icon-ghost" onClick={() => setCompactNotice(null)}>
            <IconClose size={12} />
          </button>
        </div>
      )}

      {!savedTurn && goalItems.length > 0 && <GoalChecklist key={lastJob.current} items={goalItems} live />}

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
              <div style={{ fontSize: '12px', fontWeight: 600, marginTop: '4px', color: 'var(--ui-fg)' }}>{c.question}</div>
              <div
                style={{
                  fontSize: '12px',
                  color: 'var(--ui-muted)',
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

      {welcome && <WelcomeHeading />}
      {/* Scrollable Conversation History (ONLY this inner feed scrolls!) */}
      <div
        className="cdx-chat-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          if (pinned !== stickToBottom.current) {
            stickToBottom.current = pinned;
            setShowLatest(!pinned);
          }
        }}
      >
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
                  {m.target_subcard?.title ? ` › ${m.target_subcard.title}` : ''}
                </div>
              )}
              {m.file_refs?.map((ref) => (
                <span key={ref} className="mention-tag" title={ref}>
                  @ {ref}
                </span>
              ))}
              {m.reasoning_summary && <Reasoning text={m.reasoning_summary} />}
              {!!m.tool_calls?.length && <ToolFeed tools={m.tool_calls} />}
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
            </div>
          );
        })}

        {/* Active Live Streaming Turn */}
        {showLiveTurn && (
          <div className="cdx-msg cdx-msg-assistant cdx-msg-live">
            {reasoning && <Reasoning text={reasoning} live={streaming} />}
            {liveTools.length > 0 && <ToolFeed tools={liveTools} live={streaming} />}
            {liveAssistantText && <Message value={liveAssistantText} />}
          </div>
        )}
      </div>

      {showLatest && !welcome && (
        <div className="hs-jump">
          <button type="button" title="回到最新消息" aria-label="回到最新消息" onClick={jumpToLatest}>
            <IconArrowUp size={17} />
          </button>
        </div>
      )}
      {streaming && !savedTurn && phase && (
        <JobProgress phase={phase} tools={liveTools} approval={choice?.kind === 'approval'} />
      )}

      {/* Pending messages are withdrawable until dispatched. */}
      <div className="cdx-queued-messages">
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
      </div>
      {changedNotice && (
        <div role="status" className="cdx-sync-banner">
          <span>
            {changedNotice}
            {recoverable && target?.id !== recoverable ? ` 原组件：${recoverable}` : ''}
          </span>
        </div>
      )}
      <div className="cdx-composer-wrap bih-composer" ref={composerRef}>
        {!choice && popup}
        {!choice && slashMenuOpen && (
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
                ref={idx === slashIdx ? activeSlash : undefined}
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

        {!choice && attachedImageIds.length > 0 && (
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

        <div className="cdx-composer-box">
          {choice ? (
            <InlineChoice
              key={choice.prompt_id}
              prompt={choice}
              approval={approvalOptions(choice, !!onRevealPreview)}
              busy={answering}
              onAnswer={(answer) => void handleChoice(answer)}
              onCancel={() => void handleChoice()}
            />
          ) : (
            <>
              <MarkdownComposer
                draftKey={draftKey}
                ref={editor}
                value={input}
                placeholder="描述你的分析需求，输入 / 使用技能，@ 引用文件"
                ariaLabel="和BI Harness一起工作"
                darkTheme={document.documentElement.dataset.uiTheme === 'dark'}
                knownCommands={knownSlashCommands}
                leadingOnlyCommands={LEADING_ONLY}
                knownFiles={knownFileSet}
                card={cardInfo}
                capturingShot={capturingRefShot}
                onChange={(nextVal, nextCursor) => {
                  moveCursor(nextCursor);
                  setInput(nextVal);
                  setSlashDismissed(false);
                  if (!nextVal && withdrawn.length) clearWithdrawal();
                  setSlashIdx(0);
                }}
                onCursorChange={(pos) => moveCursor(pos)}
                onPasteImage={(e) => void handlePasteImage(e)}
                onCaptureShot={() => {
                  if (!target || capturingRefShot) return;
                  setCapturingRefShot(true);
                  void attachCardScreenshot(target, targetSubcard).finally(() => setCapturingRefShot(false));
                }}
                onRemoveCard={() => {
                  lastCardSyncKey.current = '';
                  setCanvas({ target: null, targetSubcard: null });
                }}
                onKeyDown={(e) => {
                  if (e.isComposing || e.keyCode === 229) return false;
                  if (key(e)) return true;
                  if (slashMenuOpen) {
                    if (e.key === 'ArrowDown') {
                      setSlashIdx((i) => (i + 1) % slashSuggestions.length);
                      return true;
                    }
                    if (e.key === 'ArrowUp') {
                      setSlashIdx((i) => (i - 1 + slashSuggestions.length) % slashSuggestions.length);
                      return true;
                    }
                    if (
                      e.key === 'Tab' ||
                      (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey)
                    ) {
                      chooseSlashCommand((slashSuggestions[slashIdx] || slashSuggestions[0]).cmd);
                      return true;
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    const modified = e.metaKey || e.altKey || e.ctrlKey;
                    const mode = modified && streaming ? (sendMode === 'steer' ? 'queue' : 'steer') : sendMode;
                    void handleSend(mode);
                    return true;
                  }
                  return false;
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
                        const sel = editor.current?.getSelection();
                        const cur = editor.current?.getValue() ?? input;
                        const at = sel?.start ?? cur.length;
                        const prefix = at && !/\s/.test(cur[at - 1]) ? ' @' : '@';
                        const pos = at + prefix.length;
                        if (editor.current) {
                          editor.current.replaceRange(at, sel?.end ?? at, prefix, pos);
                        } else {
                          setInput(cur.slice(0, at) + prefix + cur.slice(sel?.end ?? at));
                        }
                        moveCursor(pos);
                        editor.current?.focus();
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
                    <small className="bih-perm-section">审批规则（自动记住） · 当前来自{sourceLabel || '全局'}</small>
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
                    model={streaming ? undefined : selectedModel}
                    busy={streaming || compacting}
                    onCompactClick={() => void handleCompact('')}
                  />
                  <ComposerPicker
                    session={session}
                    models={availableModels}
                    patch={(patch) => onSession?.(patch)}
                    choose={chooseModel}
                    settings={onOpenLlmSettings}
                  />
                  {streaming && input.trim() && !/^\/btw(\s|$)/i.test(input.trim()) && (
                    <button
                      className="bih-enqueue"
                      title="Cmd/Alt+Enter 可临时切换发送方式"
                      onClick={() => void handleSend(sendMode)}
                    >
                      {sendMode === 'steer' ? '引导' : '排队'}
                    </button>
                  )}
                  {streaming && !/^\/btw(\s|$)/i.test(input.trim()) ? (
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
            </>
          )}
        </div>
        <div className="hs-composer-meta">
          {contextBar}
          {needsModel && !chatHistory.length && !compactNotice && (
            <div className="hs-setup" role="status">
              <span>尚未配置模型</span>
              <button type="button" onClick={onOpenLlmSettings}>打开设置</button>
            </div>
          )}
        </div>
      </div>
      {welcome && <TaskStarters skills={skills} choose={startTask} />}
    </div>
  );
}
