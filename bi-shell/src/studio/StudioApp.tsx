import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { registerCustomThemes } from '../themes/tokens';
import type {
  AgentJobSummary,
  CatalogData,
  ContextUsage,
  CustomComponentSpec,
  ExploreCard,
  ImageAsset,
  MetricTreeData,
  PageSpec,
  PatchLock,
  ProjectMemoryData,
  ProjectPhase,
  ProjectSummary,
  ProposalItem,
  PublicLLMStatus,
  SourceEntry,
  ThemeId,
  UIStateConfig,
  WidgetSpec,
} from '../types';
import {
  BoardDialog,
  models,
  type Board,
  type Mode,
  type Provider,
  type Session,
  type HarnessOverview,
} from './Harness';
import { StudioHtml } from './StudioHtml';
import { ExternalDataDialog } from './ExternalDataDialog';
import { StudioCanvas } from './StudioCanvas';
import { PreviewBridge } from './PreviewBridge';
import { WidgetInspector } from './WidgetInspector';
import {
  checkDisk,
  initCanvas,
  mutate,
  refreshViews,
  restore,
  setCanvas,
  settleCanvas,
  useCanvas,
  request,
  path,
} from './canvasStore';
import {
  apiFetch,
  apiUrl,
  confirmAppExitNative,
  reportDirty,
  unwatchFolders,
  getConnectionSync,
  openBoardWindow,
  openFolderDialogNative,
  openFolderInNewWindow,
  openPreviewInNewTab,
  startNativeFolderWatch,
  subscribeNativeEvents,
} from '../platform/bridge';
import {
  IconClose,
  IconDatabase,
  IconFile,
  IconMore,
  IconPanelRight,
  IconPanelLeft,
  IconSettings,
  IconLayoutGrid,
  IconLayers,
  IconPlus,
  IconRefresh,
  IconFolder,
  IconBrain,
} from '../components/Icons';
import { CatalogSidePanel } from './CatalogSidePanel';
import { DataFilePreviewTab } from './DataFilePreviewTab';
import { ExploreWorkbench } from './ExploreWorkbench';
import { FolderPickerModal } from './FolderPickerModal';
import {
  FilePanel,
  type DataDocSummary,
  type FileRootTree,
  type FileTreeNode,
  type RecentWorkspaceEntry,
} from './FilePanel';
import { MemoryWorkspace } from './MemoryWorkspace';
import { NativeDialog } from './NativeDialog';
import { SmartFilePreviewTab } from './SmartFilePreviewTab';
import { StreamingChatPanel, type ChatMsg } from './StreamingChatPanel';
import { UnifiedSettingsModal } from './UnifiedSettingsModal';

import { ContextBar, Glyph, ProjectNav, type NavProject, type StandaloneFile } from './ProjectNav';
import { ProjectDialogs, type ProjectAction } from './ProjectDialogs';
import { BoardPanel, DataPanel, BlankBoard } from './BoardPanel';
import { Dropdown, Select, Checkbox, Toast } from '../components/ui';
import './shell.css';

const CodeEditorTab = lazy(() => import('./CodeEditorTab').then((m) => ({ default: m.CodeEditorTab })));

interface OpenDynamicTab {
  id: string;
  kind: 'data' | 'code' | 'db' | 'html';
  path: string;
  label: string;
  draftContent?: string;
  isNewUnsaved?: boolean;
  filePreview?: boolean;
}

interface ProjectOverviewResponse extends HarnessOverview {
  metadata_revision: string;
  revisions: Record<string, string>;
  history: { undo?: string; redo?: string; widget_id?: string };
  change_cursor: number;
  project_id: string;
  folder_path?: string;
  extra_dirs?: string[];
  layout?: string;
  initialized?: boolean;
  legacy_page_available?: boolean;
  standalone?: boolean;
  state: {
    project_id: string;
    title: string;
    description: string;
    phase: ProjectPhase;
    inherit_global_calibers?: boolean;
    permission_mode?: Mode | 'inherit';
  };
  decisions: Record<string, unknown> | null;
  patch_lock: PatchLock | null;
  page: PageSpec | null;
  catalog?: CatalogData | null;
  metric_tree?: MetricTreeData | null;
  data_docs?: DataDocSummary[];
  llm_status?: PublicLLMStatus;
  context_usage?: ContextUsage | null;
  active_job?: AgentJobSummary | null;
  relations: Array<{ name: string; kind: string }>;
  views: Array<{ view: string; view_name?: string; row_count: number | null; description: string }>;
  skills?: Array<{ name: string; scope?: string; title?: string; has_macros?: boolean }>;
  sources: SourceEntry[];
  assets: ImageAsset[];
  image_tags: Record<string, string>;
  explore_cards: ExploreCard[];
  memory: ProjectMemoryData;
  chat_history: ChatMsg[];
  builtin_llm_configured: boolean;
}

interface MaterializeRowSpec {
  key: string;
  checked: boolean;
  source_id: string;
  filename: string;
  sheet: string | null;
  table_name: string;
  mode: 'replace' | 'append';
}

const DEFAULT_UI_STATE: UIStateConfig = {
  left_panel: 'files',
  left_open: true,
  left_width: 254,
  preview_open: false,
  preview_width: 668,
  right_panel: 'files',
  right_open: false,
  right_width: 312,
  last_project_id: '',
};

const UI_STATE_STORAGE_KEY = 'bih_studio_31_layout';

function loadCachedUiState(): UIStateConfig {
  try {
    const raw = localStorage.getItem(UI_STATE_STORAGE_KEY);
    if (!raw) return DEFAULT_UI_STATE;
    return { ...DEFAULT_UI_STATE, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_UI_STATE;
  }
}

export function StudioApp() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [overview, setOverview] = useState<ProjectOverviewResponse | null>(null);
  const draftSession = useRef<Partial<Session>>({});
  const [chatEpoch, setChatEpoch] = useState(0);
  // Track actual writes, not just the last React render of a "saving" indicator.
  // A rejected save must be visible to a close already in progress as well as to its caller.
  const pendingSaves = useRef(new Map<Promise<string>, string>());
  const [saving, setSaving] = useState<string[]>([]);
  const trackSave = useCallback(<T,>(label: string, task: Promise<T>) => {
    const settled = task.then(
      () => '',
      () => label,
    );
    pendingSaves.current.set(settled, label);
    setSaving([...pendingSaves.current.values()]);
    void settled.then(() => {
      pendingSaves.current.delete(settled);
      setSaving([...pendingSaves.current.values()]);
    });
    return task;
  }, []);
  // Journal writes must resolve in the same order as user actions. In particular,
  // sending immediately after switching model must use that model.
  const writes = useRef<Promise<void>>(Promise.resolve());
  const enqueueWrite = useCallback(
    (write: () => Promise<void>) => {
      const next = trackSave('会话或项目设置', writes.current.catch(() => {}).then(write));
      writes.current = next;
      // Only callers already waiting for this operation should receive its failure.
      void next.catch(() => {
        if (writes.current === next) writes.current = Promise.resolve();
      });
      return next;
    },
    [trackSave],
  );
  const sid = useRef('new'),
    did = useRef('');
  const [externalBoard, manageData] = useState<string>();
  const [dialog, setDialog] = useState<'create' | Board>();
  const dialogRef = useRef(dialog);
  const boardDialog = useCallback((next: typeof dialog) => {
    dialogRef.current = next;
    setDialog(next);
  }, []);
  const [documentAction, setDocumentAction] = useState<'save' | 'refresh'>();
  const [providerList, providers] = useState<Provider[]>([]);
  const [temporary, setTemporary] = useState<Record<string, Mode | undefined>>({});
  const [workspaceTab, setWorkspaceTab] = useState<'explore' | 'bi' | 'memory'>('bi');
  const currentPid = useRef<string | null>(null);
  const switching = useRef(0),
    overviewSeq = useRef(0),
    selectionSeq = useRef(0),
    documentsSeq = useRef(0),
    treeSeq = useRef(0),
    started = useRef(false);
  const [opening, setOpening] = useState(false);
  const [width, setWidth] = useState(window.innerWidth);
  const [bootError, setBootError] = useState('');
  const [defaultRoot, setDefaultRoot] = useState('');
  const [showNav, setShowNav] = useState(false);
  const [projectAction, setProjectAction] = useState<ProjectAction>();
  const canvasPage = useCanvas((s) => s.page),
    history = useCanvas((s) => s.history),
    focus = useCanvas((s) => s.focus),
    busy = useCanvas((s) => s.busy),
    notice = useCanvas((s) => s.notice),
    conflict = useCanvas((s) => s.conflict);
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const [proposals, setProposals] = useState<ProposalItem[]>([]);
  const [sseConnected, setSseConnected] = useState(false);

  // Persisted sidebar layout
  const [uiState, setUiState] = useState<UIStateConfig>(() => loadCachedUiState());
  const uiSaveTimerRef = useRef<number | null>(null);
  const uiMountedRef = useRef(true);
  useEffect(() => {
    uiMountedRef.current = true;
    return () => {
      uiMountedRef.current = false;
      if (uiSaveTimerRef.current !== null) window.clearTimeout(uiSaveTimerRef.current);
      uiSaveTimerRef.current = null;
    };
  }, []);

  // Project and file tree state
  const [recentWorkspaces, setRecentWorkspaces] = useState<RecentWorkspaceEntry[]>([]);
  const [standaloneFiles, setStandaloneFiles] = useState<StandaloneFile[]>([]);
  const [fileTree, setFileTree] = useState<FileTreeNode[]>([]);
  const [fileRoots, setFileRoots] = useState<FileRootTree[]>([]);
  const [dynamicTabs, setDynamicTabs] = useState<OpenDynamicTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('bi');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('.settings-page,dialog[open],[role="dialog"]')) return;
      if (e.key === 'Escape') {
        setShowNav(false);
        setCanvas({ focus: false });
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'z' &&
        !useCanvas.getState().focus &&
        uiState.preview_open &&
        activeTabId === 'bi' &&
        !(e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable],dialog')
      ) {
        e.preventDefault();
        if (!busy && (e.shiftKey ? history.redo : history.undo)) void restore(e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeTabId, busy, history, uiState.preview_open]);
  const [dirtyFiles, setDirtyFiles] = useState<Record<string, boolean>>({});

  // Background jobs across all projects
  const [allJobs, setAllJobs] = useState<AgentJobSummary[]>([]);
  const [bgToast, setBgToast] = useState<string | null>(null);

  // Modals & Guard Dialogs
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [matError, setMatError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<'llm' | 'layout'>('layout');
  const [materializeModalOpen, setMaterializeModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [guardDialog, setGuardDialog] = useState<{
    title: string;
    body: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);

  // Materialize & Gate Wizard state
  const [matRows, setMatRows] = useState<MaterializeRowSpec[]>([]);
  const [gateDecisionsText, setGateDecisionsText] = useState(
    '{\n  "exclude_test_accounts": true,\n  "deduplicate_orders_by": "updated_at_desc",\n  "revenue_caliber": "net_gmv_minus_refunds"\n}',
  );
  const [gateNote, setGateNote] = useState('已完成前期探查与口径核对，执行物理建表并进入 BI 阶段。');
  const [matBusy, setMatBusy] = useState(false);

  // Patch mode state + pasted reference images
  const [llmStatus, setLlmStatus] = useState<PublicLLMStatus | null>(null);
  const [agentDraftPrompt, setAgentDraftPrompt] = useState<string | null>(null);

  // Export modal state
  const [exportMode, setExportMode] = useState<'snapshot' | 'wasm'>('snapshot');
  const [exportWasmRuntime, setExportWasmRuntime] = useState<'inline' | 'cdn'>('inline');
  const [exportWithLineage, setExportWithLineage] = useState(true);
  const [exportAllowPii, setExportAllowPii] = useState(false);
  const [exportResult, setExportResult] = useState<Record<string, unknown> | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [focusApprovalPending, setFocusApprovalPending] = useState(false);

  // Keep refs for event listeners (Tauri close guard / drag resize)
  const dirtyFilesRef = useRef(dirtyFiles);
  dirtyFilesRef.current = dirtyFiles;
  const allJobsRef = useRef(allJobs);
  allJobsRef.current = allJobs;
  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);
  useEffect(() => {
    if (!focus) setFocusApprovalPending(false);
  }, [focus]);

  const updateUiState = useCallback((patch: Partial<UIStateConfig>) => {
    setUiState((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
      if (uiSaveTimerRef.current !== null) window.clearTimeout(uiSaveTimerRef.current);
      uiSaveTimerRef.current = window.setTimeout(() => {
        uiSaveTimerRef.current = null;
        void request('/api/ui-state', 'POST', next).catch(() => {
          if (uiMountedRef.current) setBgToast('布局已在本机应用，但未能同步到项目设置。');
        });
      }, 220);
      return next;
    });
  }, []);

  const showToast = useCallback((msg: string) => {
    setBgToast(msg);
    window.setTimeout(() => setBgToast((cur) => (cur === msg ? null : cur)), 4200);
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const r = await apiFetch('/api/agent/jobs');
      if (r.ok) {
        const d = await r.json();
        setAllJobs(d.jobs || []);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    let current = true;
    if (!settingsOpen)
      void request<{ providers: Provider[] }>('/api/llm/providers')
        .then((d) => {
          if (current) providers(d.providers || []);
        })
        .catch(() => {
          if (current) showToast('读取模型列表失败，请在设置中重试。');
        });
    return () => {
      current = false;
    };
  }, [settingsOpen, showToast]);
  const quickModelOptions = useMemo(() => models(providerList), [providerList]);

  const loadRecentWorkspaces = useCallback(async () => {
    try {
      const r = await apiFetch('/api/workspaces/recent');
      if (r.ok) setRecentWorkspaces((await r.json()).workspaces || []);
    } catch {
      // ignore
    }
  }, []);

  // A reopened or renamed BIHX can have a local draft even if its original
  // archive has since moved. Keep this inventory separate from recent folders.
  const standalonePaths = overview?.standalone
    ? JSON.stringify([overview.project_id, ...overview.documents.map((d) => d.path)])
    : '';
  useEffect(() => {
    let controller: AbortController | undefined;
    const refresh = async () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const data = await request<{ documents: StandaloneFile[] }>('/api/studio/standalone', 'GET', undefined, signal);
        if (!signal.aborted) setStandaloneFiles(data.documents || []);
      } catch {
        if (!signal.aborted) showToast('无法读取独立看板列表，请稍后切回窗口重试。');
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      controller?.abort();
      window.removeEventListener('focus', refresh);
    };
  }, [standalonePaths, showToast]);

  const showFiles = uiState.right_open && uiState.right_panel === 'files';
  const filesVisible = useRef(showFiles);
  filesVisible.current = showFiles;
  const loadFileTree = useCallback(async (projectId: string) => {
    if (!filesVisible.current || projectId !== currentPid.current) return;
    const seq = ++treeSeq.current;
    try {
      const r = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files/tree`);
      if (r.ok) {
        const d = await r.json();
        if (seq !== treeSeq.current || projectId !== currentPid.current) return;
        setFileTree(d.nodes || []);
        setFileRoots(d.roots || []);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (selectedProjectId && showFiles) void loadFileTree(selectedProjectId);
  }, [selectedProjectId, showFiles, loadFileTree]);
  const loadProjects = useCallback(async () => {
    const r = await apiFetch('/api/projects');
    if (r.ok) setProjects((await r.json()).projects || []);
  }, []);

  const loadProposals = useCallback(async () => {
    const r = await apiFetch('/api/context/proposals');
    if (r.ok) setProposals((await r.json()).proposals || []);
  }, []);

  const loadProjectOverview = useCallback(
    async (
      projectId: string,
      preserveFilters = true,
      enter = false,
      nav = switching.current,
      reset = false,
      select?: { document?: string; session?: string },
    ) => {
      if (!enter && currentPid.current !== projectId) return;
      // Background refreshes still read the visible document until navigation commits.
      // A late response must not overwrite a newer explicit selection (or vice versa).
      const seq = select ? ++selectionSeq.current : ++overviewSeq.current;
      const docSeq = documentsSeq.current;
      const session = select?.session ?? (enter ? 'new' : sid.current);
      // An existing conversation owns its binding. A blank chat has only a local draft.
      const target = select?.document ?? (!enter && !select?.session && session === 'new' ? did.current : '');
      const data = await request<ProjectOverviewResponse>(
        `${path(projectId, target)}/overview?session_id=${encodeURIComponent(session)}`,
      );
      if (
        nav !== switching.current ||
        (!enter && (projectId !== currentPid.current || seq !== (select ? selectionSeq.current : overviewSeq.current)))
      )
        return;
      const navigating = enter || !!select?.session;
      if (enter || select) overviewSeq.current++;
      if (navigating) {
        draftSession.current = {};
        sid.current = session;
        setChatEpoch((epoch) => epoch + 1);
        setShowNav(false);
        setCanvas({ target: null, selected: null, focus: false });
        setAgentDraftPrompt(null);
        setWorkspaceTab('bi');
        setActiveTabId('bi');
        if (data.standalone && data.document_id) {
          updateUiState({ preview_open: true, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
        }
      }
      did.current = data.document_id || '';
      if (session === 'new')
        data.session = { ...data.session, ...draftSession.current, session_id: 'new', document_id: did.current };
      if (enter) {
        selectionSeq.current++;
        documentsSeq.current++;
        boardDialog(undefined);
        manageData(undefined);
        treeSeq.current++;
        currentPid.current = projectId;
        setSelectedProjectId(projectId);
        setDynamicTabs([]);
        setDirtyFiles({});
        setFileTree([]);
        setFileRoots([]);
        setAgentDraftPrompt(null);
        setExportResult(null);
        if (!data.standalone) updateUiState({ last_project_id: projectId });
      }
      if (data.catalog?.custom_themes) registerCustomThemes(data.catalog.custom_themes);
      if (data.llm_status) setLlmStatus(data.llm_status);
      setOverview((prev) =>
        prev?.project_id === projectId
          ? {
              ...data,
              documents: !select && !enter && docSeq !== documentsSeq.current ? prev.documents : data.documents,
              catalog: JSON.stringify(data.catalog) === JSON.stringify(prev.catalog) ? prev.catalog : data.catalog,
            }
          : data,
      );
      if (
        enter ||
        reset ||
        data.document_id !== useCanvas.getState().documentId ||
        !preserveFilters ||
        data.metadata_revision !== useCanvas.getState().metadataRevision
      ) {
        initCanvas(
          data,
          () =>
            void loadProjectOverview(projectId, true, false, switching.current, true).catch((e) =>
              showToast(String(e)),
            ),
        );
      }
      return true;
    },
    [updateUiState, showToast],
  );
  const enterWorkspace = useCallback(
    async (resolve: () => Promise<string>, session?: string, document?: string) => {
      const nav = ++switching.current;
      setBootError('');
      setOpening(true);
      try {
        const pid = await resolve();
        if (nav === switching.current) await loadProjectOverview(pid, false, true, nav, false, { session, document });
      } catch (e) {
        if (nav === switching.current) {
          if (!currentPid.current) setBootError(String(e));
          else showToast(`打开失败：${String(e)}`);
        }
      } finally {
        if (nav === switching.current) setOpening(false);
      }
    },
    [loadProjectOverview, showToast],
  );

  // Switching projects keeps running tasks alive, but discards unsaved editor changes.
  const guardSwitchWorkspace = useCallback(
    (action: () => Promise<void> | void) => {
      const unsaved = Object.entries(dirtyFilesRef.current)
        .filter(([, v]) => v)
        .map(([k]) => k);
      const currentRunningJob = currentPid.current
        ? allJobsRef.current.find(
            (j) =>
              j.project_id === currentPid.current &&
              (j.status === 'running' || j.status === 'waiting_approval' || j.status === 'waiting_user'),
          )
        : undefined;

      const proceed = () => {
        if (currentRunningJob) {
          showToast(`「${currentRunningJob.project_title}」的任务将在后台继续运行，可随时切回查看`);
        }
        void action();
      };

      if (unsaved.length > 0) {
        setGuardDialog({
          title: '存在未保存的更改',
          body: `当前项目有以下内容尚未保存：${unsaved.join('、')}。${
            currentRunningJob ? '（运行中的任务将继续在后台执行。）' : ''
          }确认放弃未保存的更改并切换项目吗？`,
          confirmLabel: '放弃未保存更改并切换',
          onConfirm: () => {
            setGuardDialog(null);
            proceed();
          },
        });
        return;
      }
      proceed();
    },
    [showToast],
  );

  const openLocalFolder = useCallback(
    (folderPath: string, initialize = false) =>
      enterWorkspace(async () => {
        const result = await request<{ recent: RecentWorkspaceEntry[]; project_id: string }>(
          '/api/workspaces/open',
          'POST',
          { path: folderPath, initialize },
        );
        setRecentWorkspaces(result.recent || []);
        return result.project_id;
      }),
    [enterWorkspace],
  );
  const openProjectDirect = useCallback(
    (pid: string, session?: string, document?: string) => enterWorkspace(async () => pid, session, document),
    [enterWorkspace],
  );

  const handleTriggerOpenFolder = useCallback(async () => {
    const res = await openFolderDialogNative();
    if (res === '__WEB_PICKER__') {
      setFolderPickerOpen(true);
    } else if (typeof res === 'string') {
      guardSwitchWorkspace(() => openLocalFolder(res, false));
    }
  }, [guardSwitchWorkspace, openLocalFolder]);

  const changeDocument = useCallback(
    async (id: string, reveal = true) => {
      const pid = currentPid.current,
        session = sid.current,
        nav = switching.current;
      if (!pid) return;
      const valid = () => nav === switching.current && pid === currentPid.current && sid.current === session;
      try {
        await enqueueWrite(async () => {
          if (!valid()) return;
          if (id !== did.current) {
            if (!(await settleCanvas()) || !valid()) throw Error('请先处理未同步的看板修改。');
            if (session !== 'new') await request(`${path(pid)}/sessions/${session}`, 'PATCH', { document_id: id });
            if (!valid() || !(await loadProjectOverview(pid, true, false, nav, false, { document: id }))) return;
            if (session === 'new') draftSession.current.document_id = id;
          }
          if (!valid()) return;
          if (reveal) {
            setActiveTabId('bi');
            setWorkspaceTab('bi');
            updateUiState({ preview_open: !!id, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
          }
        });
      } catch (e) {
        if (valid()) showToast(String(e));
      }
    },
    [loadProjectOverview, enqueueWrite, showToast, updateUiState],
  );
  const creatingDraft = useRef<Promise<string> | null>(null);
  // A job updates its own journal before emitting document_created. Never write a
  // replayed SSE id back: another window or a later turn may already have unbound it.
  const revealAgentDocument = async (id: string) => {
    const pid = selectedProjectId,
      session = sid.current,
      nav = switching.current;
    if (!pid || session === 'new' || session !== overview?.session.session_id) return;
    try {
      await writes.current;
      if (nav !== switching.current || session !== sid.current || pid !== currentPid.current) return;
      if ((await loadProjectOverview(pid, true, false, nav, false, {})) && did.current === id) {
        setActiveTabId('bi');
        setWorkspaceTab('bi');
        updateUiState({ preview_open: true, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
      }
    } catch (e) {
      if (nav === switching.current) showToast(String(e));
    }
  };
  const ensureDraft = useCallback(async (): Promise<string> => {
    if (did.current) return did.current;
    const pid = currentPid.current,
      session = sid.current,
      nav = switching.current;
    if (!pid) throw Error('请先打开一个项目');
    if (creatingDraft.current) return creatingDraft.current;
    const task = async () => {
      const d = await request<Board>(path(pid) + '/documents', 'POST', { title: '未命名看板', datasets: [] });
      if (nav !== switching.current || pid !== currentPid.current || sid.current !== session || did.current)
        throw Error('会话或看板已切换，请重新选择。');
      await changeDocument(d.document_id, false);
      if (did.current !== d.document_id) throw Error('无法绑定看板，请重新选择。');
      return d.document_id;
    };
    try {
      return await (creatingDraft.current = task());
    } finally {
      creatingDraft.current = null;
    }
  }, [changeDocument]);
  const openBoard = useCallback(
    async (file?: string, inProject = false) => {
      if (!file && !getConnectionSync().isTauri) {
        setProjectAction(inProject ? 'open-board' : 'open-standalone');
        return;
      }
      const pid = currentPid.current,
        session = sid.current;
      const run = async () => {
        try {
          if (!file) {
            const { open } = await import('@tauri-apps/plugin-dialog');
            file =
              (await open({ multiple: false, filters: [{ name: 'BI Harness', extensions: ['bihx'] }] })) || undefined;
          }
          if (!file) return;
          const result = await request<{ project_id: string; document_id: string }>('/api/documents/open', 'POST', {
            path: file,
            project_id: inProject ? pid : undefined,
          });
          if (currentPid.current !== pid || sid.current !== session) return;
          // After Save As, the original and the copy can share a standalone
          // runtime. Opening the other file must not rebind the running chat.
          const newChat = !inProject && session !== 'new' && did.current !== result.document_id;
          if (result.project_id !== pid || newChat) await openProjectDirect(result.project_id);
          if (currentPid.current === result.project_id) await changeDocument(result.document_id);
        } catch (e) {
          if (!currentPid.current) setBootError(String(e));
          else showToast(String(e));
        }
      };
      if (!inProject && pid) guardSwitchWorkspace(run);
      else await run();
    },
    [changeDocument, openProjectDirect, guardSwitchWorkspace, showToast],
  );
  const readDocuments = useCallback(async (pid: string) => {
    const seq = ++documentsSeq.current;
    const data = await request<Pick<HarnessOverview, 'documents'>>(path(pid) + '/documents');
    if (seq === documentsSeq.current)
      setOverview((old) => (old?.project_id === pid ? { ...old, documents: data.documents } : old));
    return data.documents;
  }, []);
  useEffect(() => {
    let timer = 0;
    function refresh() {
      clearTimeout(timer);
      timer = window.setTimeout(async () => {
        const pid = currentPid.current;
        if (!pid) return;
        try {
          await readDocuments(pid);
        } catch (e) {
          showToast(String(e));
        }
      }, 160);
    }
    window.addEventListener('bih-board-changed', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('bih-board-changed', refresh);
    };
  }, [showToast, readDocuments]);
  const recordDocument = useCallback(
    (project: string, result: Board, saved: boolean) => {
      if (currentPid.current !== project) return;
      documentsSeq.current++;
      setOverview((prev) =>
        prev?.project_id === project
          ? {
              ...prev,
              documents: prev.documents.map((d) => (d.document_id === result.document_id ? result : d)),
            }
          : prev,
      );
      if (saved) void loadFileTree(project);
      showToast(saved ? `已保存「${result.title}」` : `「${result.title}」快照已更新，请保存文件`);
    },
    [loadFileTree, showToast],
  );
  const board = overview?.documents.find((d) => d.document_id === overview.document_id);
  const fileAction = useCallback(
    async (action: 'save' | 'saveAs' | 'refresh') => {
      const pid = selectedProjectId;
      if (!pid || !board || documentAction || dialog) return;
      const id = board.document_id;
      const visible = () => pid === currentPid.current && id === did.current;
      setDocumentAction(action === 'refresh' ? 'refresh' : 'save');
      const write = async () => {
        if (!(await settleCanvas())) throw Error('请先处理未同步的看板修改。');
        if (!visible()) return;
        const root = path(pid, id);
        if (action === 'refresh') {
          recordDocument(pid, await request<Board>(root + '/refresh', 'POST', {}), false);
          return;
        }
        // The list in the sidebar is debounced; it can lag behind the last local edit.
        const fresh = (await readDocuments(pid)).find((d) => d.document_id === id);
        if (!visible()) return;
        if (!fresh) throw Error('看板已不存在');
        if (action === 'saveAs' || !fresh.path) {
          boardDialog(fresh);
          return;
        }
        if (fresh.path !== board.path) throw Error('看板保存路径已变化，请确认后重新保存。');
        const result = await request<Board>(root + '/save', 'POST', { path: fresh.path, revision: fresh.revision });
        recordDocument(pid, result, true);
      };
      try {
        await trackSave(`${action === 'refresh' ? '刷新' : '保存'}看板「${board.title}」`, write());
      } catch (e) {
        if (visible()) showToast(String(e));
      } finally {
        setDocumentAction(undefined);
      }
    },
    [selectedProjectId, board, documentAction, dialog, readDocuments, recordDocument, showToast, trackSave],
  );
  useEffect(() => {
    if (focus || settingsOpen || !uiState.preview_open || activeTabId !== 'bi' || !board) return;
    const save = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (e.repeat || e.isComposing || document.querySelector('dialog[open]')) return;
      void fileAction(e.shiftKey ? 'saveAs' : 'save');
    };
    window.addEventListener('keydown', save);
    return () => window.removeEventListener('keydown', save);
  }, [activeTabId, board, fileAction, uiState.preview_open, settingsOpen, focus]);
  const switchSession = async (session: string, document = '') => {
    const pid = currentPid.current;
    if (!pid || (sid.current === session && session !== 'new')) {
      setShowNav(false);
      return;
    }
    const nav = ++switching.current;
    try {
      await writes.current.catch(() => {});
      if (session === 'new') setTemporary((t) => ({ ...t, [pid + ':new']: undefined }));
      await loadProjectOverview(pid, true, false, nav, false, { session, document });
    } catch (e) {
      if (pid === currentPid.current) showToast(String(e));
    }
  };
  const selectSession = (pid: string, s?: string, document?: string) => {
    if (!pid) return;
    if (pid !== selectedProjectId) guardSwitchWorkspace(() => openProjectDirect(pid, s || 'new', document));
    else if (document && !s && (sid.current === 'new' || did.current === document)) {
      setShowNav(false);
      void changeDocument(document);
    } else {
      // Picking a different local draft must never rebind a historical session.
      void switchSession(s || 'new', document);
    }
  };
  const patchSession = async (pid: string, s: string, patch: Partial<Session>) => {
    if (s === 'new') {
      draftSession.current = { ...draftSession.current, ...patch };
      setOverview((o) =>
        o?.project_id === pid && o.session.session_id === s ? { ...o, session: { ...o.session, ...patch } } : o,
      );
      return;
    }
    await enqueueWrite(async () => {
      const value = await request<Session>(path(pid) + '/sessions/' + s, 'PATCH', patch);
      if (pid === currentPid.current) {
        overviewSeq.current++;
        setOverview((o) =>
          o?.project_id === pid
            ? {
                ...o,
                session: o.session.session_id === s ? value : o.session,
                sessions: o.sessions.map((row) => (row.session_id === s ? value : row)),
              }
            : o,
        );
      } else void loadJobs();
    });
    if (pid === currentPid.current) {
      if (patch.archived && sid.current === s) await switchSession('new');
      else if (patch.pinned !== undefined || patch.archived !== undefined) await loadProjectOverview(pid);
    }
  };
  const editSession = async (s: string, patch: Partial<Session>) => {
    if (!selectedProjectId) return;
    try {
      await patchSession(selectedProjectId, s, patch);
    } catch (e) {
      showToast(String(e));
    }
  };
  const firstSend = async () => {
    const pid = currentPid.current,
      nav = switching.current;
    if (!pid || sid.current !== 'new') throw Error('当前会话已切换');
    const session = await trackSave(
      '新建会话',
      request<Session>(path(pid) + '/sessions', 'POST', {
        ...draftSession.current,
        document_id: did.current,
      }),
    );
    if (nav !== switching.current || pid !== currentPid.current || sid.current !== 'new') throw Error('当前会话已切换');
    overviewSeq.current++;
    selectionSeq.current++;
    sid.current = session.session_id;
    draftSession.current = {};
    setTemporary((t) => ({ ...t, [pid + ':' + session.session_id]: t[pid + ':new'], [pid + ':new']: undefined }));
    setOverview((o) => (o?.project_id === pid ? { ...o, session } : o));
    return session.session_id;
  };
  const bootstrap = useCallback(async () => {
    setBootError('');
    setOpening(true);
    const explicit = getConnectionSync().initialFolder;
    try {
      const data = await request<{
        project_id: string;
        initial_folder?: string;
        default_root: string;
        ui_state: Partial<UIStateConfig>;
        recent: RecentWorkspaceEntry[];
        warning?: string;
      }>(explicit ? '/api/studio/bootstrap?explicit=true' : '/api/studio/bootstrap', 'POST', {});
      const initial = explicit || data.initial_folder;
      setDefaultRoot(data.default_root || '');
      setRecentWorkspaces(data.recent || []);
      setUiState({ ...DEFAULT_UI_STATE, ...data.ui_state });
      if (data.warning) showToast(data.warning);
      if (initial?.toLowerCase().endsWith('.bihx')) await openBoard(initial);
      else if (initial) await openLocalFolder(initial);
      else if (data.project_id) await openProjectDirect(data.project_id);
      else setBootError(data.warning || '请选择可用的项目文件夹');
    } catch (e) {
      setBootError(String(e));
    } finally {
      setOpening(false);
    }
  }, [openBoard, openLocalFolder, openProjectDirect, showToast]);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void loadProjects();
    void loadProposals();
    void loadJobs();
    void bootstrap();
  }, [loadProjects, loadProposals, loadJobs, bootstrap]);

  const unsavedContent = useCallback(() => {
    const files = new Set(Object.keys(dirtyFilesRef.current).filter((f) => dirtyFilesRef.current[f]));
    for (const name of pendingSaves.current.values()) {
      files.delete(name);
      files.add(`${name}（正在写入）`);
    }
    if (dialogRef.current) files.add(dialogRef.current === 'create' ? '正在新建看板' : '正在另存看板');
    const state = useCanvas.getState();
    if (state.busy || state.conflict || document.querySelector('.inspector [aria-invalid="true"]'))
      files.add('未同步的看板修改');
    return [...files];
  }, []);
  useEffect(() => {
    void reportDirty(unsavedContent());
  }, [dirtyFiles, saving, dialog, busy, conflict, notice, unsavedContent]);
  const watchedPaths = JSON.stringify([overview?.folder_path, ...(overview?.extra_dirs || [])].filter(Boolean));
  useEffect(() => {
    let disposed = false;
    void (async () => {
      await unwatchFolders();
      if (selectedProjectId)
        for (const fp of JSON.parse(watchedPaths)) {
          if (disposed) return;
          await startNativeFolderWatch(fp, selectedProjectId);
        }
    })();
    return () => {
      disposed = true;
    };
  }, [watchedPaths, selectedProjectId]);
  // Browser beforeunload guard + Tauri CloseRequested guard
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      const hasDirty = unsavedContent().length > 0;
      const hasRunning = allJobsRef.current.some(
        (j) => j.status === 'running' || j.status === 'waiting_approval' || j.status === 'waiting_user',
      );
      if (hasDirty || hasRunning) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    if (getConnectionSync().isTauri) return;
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [unsavedContent]);

  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let disposed = false;
    let treeTimer = 0,
      pageTimer = 0,
      closeTimer = 0;
    let closeCheck: AbortController | undefined;
    const checkClose = async ({ quit, files }: { quit: boolean; files: string[] }) => {
      if (disposed) return;
      closeCheck?.abort();
      window.clearTimeout(closeTimer);
      const controller = new AbortController();
      closeCheck = controller;
      const parts: string[] = [];
      let running: AgentJobSummary[] | undefined;
      const finish = () => {
        if (controller.signal.aborted) return;
        controller.abort();
        window.clearTimeout(closeTimer);
        const unsaved = [...unsavedContent(), ...files];
        const curOv = overviewRef.current;
        const dirtyBihx =
          quit || curOv?.standalone
            ? (curOv?.documents || []).filter((d) => d.dirty && d.path).map((d) => d.title)
            : [];
        if (quit && !running) parts.push('无法确认后台任务状态，退出可能中断正在运行的任务。');
        if (running?.length)
          parts.push(
            `后台任务（${running.length} 个）：${running.map((j) => j.project_title || j.project_id).join('、')}`,
          );
        if (unsaved.length) parts.push(`尚未保存的内容（${unsaved.length} 个）：${unsaved.join('、')}`);
        if (dirtyBihx.length)
          parts.push(
            `尚未写回 .bihx 文件的看板草稿（本地草稿已保留，不会丢失）：${dirtyBihx.join('、')}`,
          );
        if (!parts.length) {
          void confirmAppExitNative(quit, files);
          return;
        }
        const onlyBihxNotice = !unsaved.length && !running?.length && !(quit && !running) && dirtyBihx.length > 0;
        setGuardDialog({
          title: quit ? '确认退出 BI Harness Studio？' : '关闭这个窗口？',
          body: onlyBihxNotice
            ? `提示：\n${parts.join('\n')}\n下次打开时仍可继续编辑本地草稿。`
            : `检测到以下未完成状态：\n${parts.join('\n')}\n${quit ? '退出将停止后台任务并放弃未保存更改。' : '关闭将放弃本窗口未保存的更改。'}`,
          confirmLabel: onlyBihxNotice ? (quit ? '仍要退出' : '仍要关闭') : quit ? '放弃并退出' : '放弃并关闭',
          onConfirm: () => {
            setGuardDialog(null);
            void confirmAppExitNative(quit, files);
          },
        });
      };
      // Don't abort writes on timeout: cancelling the warning should let them finish.
      closeTimer = window.setTimeout(() => {
        parts.push('关闭前检查超时，建议取消并稍后重试。');
        finish();
      }, 5000);
      // Blur flushes any debounced inspector edit. A completed write can itself
      // enqueue another one (e.g. create a board, then bind it to a session).
      const drain = async () => {
        while (pendingSaves.current.size && !controller.signal.aborted) {
          const failed = (await Promise.all(pendingSaves.current.keys())).filter(Boolean);
          if (failed.length) parts.push(`保存失败：${failed.join('、')}`);
        }
      };
      const [synced] = await Promise.all([settleCanvas().catch(() => false), drain()]);
      if (controller.signal.aborted) return;
      if (!synced) parts.push('无法确认看板修改已保存，请检查组件属性。');
      if (quit) {
        try {
          const jobs = await request<{ running: AgentJobSummary[] }>(
            '/api/agent/jobs',
            'GET',
            undefined,
            controller.signal,
          );
          if (Array.isArray(jobs.running)) running = jobs.running;
        } catch {
          // A missing sidecar response is not evidence that there are no jobs.
        }
      }
      finish();
    };
    void subscribeNativeEvents({
      onFsChanged: (ev) => {
        const selectedProjectId = currentPid.current;
        if (selectedProjectId && ev.project_id === selectedProjectId) {
          if (ev.paths?.some((p) => p === 'page.json' || p.endsWith('/page.json') || p.endsWith('\\page.json'))) {
            window.clearTimeout(pageTimer);
            pageTimer = window.setTimeout(() => {
              if (currentPid.current !== selectedProjectId) return;
              void checkDisk(selectedProjectId)
                .then((changed) => {
                  if (changed && currentPid.current === selectedProjectId)
                    return loadProjectOverview(selectedProjectId, false);
                })
                .catch((e) => showToast(String(e)));
            }, 500);
          } else {
            window.clearTimeout(treeTimer);
            treeTimer = window.setTimeout(() => void loadFileTree(selectedProjectId), 180);
          }
        }
      },
      onMenuOpenFolder: () => {
        void handleTriggerOpenFolder();
      },
      onCloseRequested: checkClose,
    }).then((unsub) => {
      if (disposed) unsub();
      else cleanup = unsub;
    });
    return () => {
      disposed = true;
      closeCheck?.abort();
      window.clearTimeout(closeTimer);
      window.clearTimeout(treeTimer);
      window.clearTimeout(pageTimer);
      cleanup?.();
    };
  }, [loadFileTree, loadProjectOverview, handleTriggerOpenFolder, showToast, unsavedContent]);

  // Live SSE hot-reload subscription
  const visibleSessionId = overview?.session.session_id;
  useEffect(() => {
    const scope =
      selectedProjectId && visibleSessionId
        ? '?' + new URLSearchParams({ project_id: selectedProjectId, session_id: visibleSessionId })
        : '';
    const es = new EventSource(apiUrl('/api/events' + scope));
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);
    es.onmessage = (msg) => {
      try {
        const ev = JSON.parse(msg.data);
        if (ev.type === 'connected') return;
        if (ev.type === 'document_open') {
          // The MCP process requests a switch. Only the currently displayed
          // session may actually perform it, using the normal pending-edit guard.
          if (
            ev.payload?.project_id === currentPid.current &&
            ev.payload.session_id === sid.current &&
            ev.payload.document_id
          )
            void changeDocument(ev.payload.document_id);
          return;
        }
        if (ev.type === 'agent_job_changed') {
          void loadJobs();
          return;
        }
        if (
          ev.type === 'widget_updated' ||
          ev.type === 'canvas_refresh' ||
          ev.type === 'page_updated' ||
          ev.type === 'insight_updated' ||
          ev.type === 'page_initialized'
        )
          return;
        if (ev.payload?.document_id && ev.payload.document_id !== did.current) return;
        if (ev.type === 'workspace_opened') void loadRecentWorkspaces();
        if (ev.type.startsWith('proposal_')) void loadProposals();
        if (ev.type === 'project_created') void loadProjects();
        if (selectedProjectId && (!ev.payload?.project_id || ev.payload.project_id === selectedProjectId)) {
          if (ev.type === 'files_changed') {
            void loadFileTree(selectedProjectId);
            if (ev.payload?.path === 'page.json')
              void loadProjectOverview(selectedProjectId, false).catch((e) => showToast(String(e)));
          } else {
            if (ev.type === 'view_upserted') refreshViews(new Set([ev.payload.view]));
            if (['relations_changed', 'sources_materialized', 'data_ingested'].includes(ev.type)) refreshViews();
            void loadProjectOverview(selectedProjectId, true).catch((e) => showToast(String(e)));
          }
        }
      } catch {
        // ignore
      }
    };
    return () => es.close();
  }, [
    selectedProjectId,
    visibleSessionId,
    changeDocument,
    loadJobs,
    loadProjects,
    loadRecentWorkspaces,
    loadProposals,
    loadFileTree,
    loadProjectOverview,
  ]);

  // Left & Right Sidebar Drag Resize
  const startDragResize = (side: 'left' | 'right' | 'preview', e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    const startX = e.clientX;
    const startW = side === 'left' ? uiState.left_width : side === 'preview' ? previewWidth : uiState.right_width;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (side === 'left') {
        const nextW = Math.max(200, Math.min(460, startW + dx));
        updateUiState({ left_width: Math.round(nextW), left_open: true });
      } else if (side === 'preview') {
        const maxPreview = Math.max(360, window.innerWidth - leftWidth - toolsWidth - 395);
        updateUiState({ preview_width: Math.round(Math.max(360, Math.min(maxPreview, startW - dx))) });
      } else {
        const nextW = Math.max(300, Math.min(620, startW - dx));
        updateUiState({ right_width: Math.round(nextW), right_open: true });
      }
    };
    const onUp = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (dragCleanupRef.current === onUp) dragCleanupRef.current = null;
    };
    dragCleanupRef.current = onUp;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const showPreview = (tab: string) => {
    if (tab === 'bi' || tab === 'explore' || tab === 'memory') setWorkspaceTab(tab);
    setActiveTabId(tab);
    updateUiState({ preview_open: true, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
    setShowNav(false);
  };
  const explore = async () => {
    try {
      await ensureDraft();
      showPreview('explore');
    } catch (e) {
      showToast(String(e));
    }
  };
  // Smart File Opening (routes .duckdb & .html cleanly instead of raw binary/14MB editor!)
  const handleOpenFileNode = (node: FileTreeNode) => {
    const ext = (node.ext || `.${node.name.split('.').pop() || ''}`).toLowerCase();
    let tabKind: OpenDynamicTab['kind'] = 'code';
    if (node.kind === 'data') tabKind = 'data';
    else if (node.kind === 'db' || ext === '.duckdb' || ext === '.db' || ext === '.sqlite') tabKind = 'db';
    else if (node.kind === 'html' || ext === '.html' || ext === '.htm') tabKind = 'html';

    const tabId = `${tabKind}:${node.path}`;
    setDynamicTabs((prev) =>
      prev.some((t) => t.id === tabId)
        ? prev
        : [...prev, { id: tabId, kind: tabKind, path: node.path, label: node.name }],
    );
    showPreview(tabId);
  };

  const handleCreateNewFile = async (relPath: string) => {
    if (!selectedProjectId) return;
    const clean = relPath.replace(/^\/+/, '');
    const ext = clean.split('.').pop()?.toLowerCase() || '';
    const starter =
      ext === 'sql'
        ? '-- 使用 DuckDB 查询当前看板或本地文件（Ctrl/⌘ + Enter 运行，Ctrl/⌘ + S 保存）\nSHOW TABLES;\n'
        : ext === 'py'
          ? '# 在当前项目执行 Python（Ctrl/⌘ + Enter 运行，支持 bih_show 和 matplotlib）\nimport duckdb\nprint("DB:", BIH_DB_PATH)\n'
          : '';
    try {
      await trackSave(
        clean,
        request(`${path(selectedProjectId)}/files/write`, 'POST', { path: clean, content: starter, create: true }),
      );
    } catch (error) {
      showToast(String(error));
      return;
    }
    if (selectedProjectId === currentPid.current) {
      await loadFileTree(selectedProjectId);
      const tabId = `code:${clean}`;
      setDynamicTabs((prev) =>
        prev.some((t) => t.id === tabId)
          ? prev
          : [...prev, { id: tabId, kind: 'code', path: clean, label: clean.split('/').pop() || clean }],
      );
      showPreview(tabId);
    }
  };

  const handleCreateNewFolder = async (relPath: string) => {
    if (!selectedProjectId) return;
    const r = await apiFetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/files/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relPath.replace(/^\/+/, '') }),
    });
    if (r.ok) await loadFileTree(selectedProjectId);
    else showToast((await r.json()).message || '新建目录失败');
  };

  const handleAddExtraDir = async (dirPath: string) => {
    if (!selectedProjectId || !overview) return;
    const next = Array.from(new Set([...(overview.extra_dirs || []), dirPath.trim()].filter(Boolean)));
    const r = await apiFetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/dirs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extra_dirs: next }),
    });
    if (r.ok) {
      await loadProjectOverview(selectedProjectId, true, false);
      await loadFileTree(selectedProjectId);
      showToast(`已添加目录：${dirPath.split(/[/\\]/).pop()}`);
    } else showToast((await r.json()).message || '添加目录失败');
  };

  const handleOpenSqlTabWithContent = (sql: string, suggestedName: string, filePreview = false) => {
    const path = `scripts/${suggestedName}`;
    const tabId = `code:${path}`;
    if (dynamicTabs.some((t) => t.id === tabId)) {
      showPreview(tabId);
      return;
    }
    setDynamicTabs((prev) => [
      ...prev,
      { id: tabId, kind: 'code', path, label: suggestedName, draftContent: sql, isNewUnsaved: true, filePreview },
    ]);
    showPreview(tabId);
  };

  const handleDirtyChange = useCallback((path: string, isDirty: boolean) => {
    if (dirtyFilesRef.current[path] === isDirty) return;
    dirtyFilesRef.current = { ...dirtyFilesRef.current, [path]: isDirty };
    setDirtyFiles((prev) => (prev[path] === isDirty ? prev : { ...prev, [path]: isDirty }));
  }, []);

  const closeTabConfirmed = (tabId: string, path: string) => {
    setDirtyFiles((prev) => {
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setDynamicTabs((prev) => prev.filter((t) => t.id !== tabId));
    if (activeTabId === tabId) setActiveTabId(workspaceTab);
  };

  const handleCloseDynamicTab = (tab: OpenDynamicTab) => {
    if (dirtyFiles[tab.path]) {
      setGuardDialog({
        title: '文件尚未保存',
        body: `「${tab.path}」存在未保存的修改。确认放弃修改并关闭标签页吗？`,
        confirmLabel: '放弃修改并关闭',
        onConfirm: () => {
          setGuardDialog(null);
          closeTabConfirmed(tab.id, tab.path);
        },
      });
      return;
    }
    closeTabConfirmed(tab.id, tab.path);
  };

  const handleCloseOtherTabs = () => {
    setDynamicTabs((prev) => prev.filter((t) => t.id === activeTabId || dirtyFiles[t.path]));
  };

  const handleCloseAllFileTabs = () => {
    const hasDirty = dynamicTabs.some((t) => dirtyFiles[t.path]);
    if (hasDirty) {
      setGuardDialog({
        title: '关闭所有文件标签',
        body: '部分打开的代码文件尚未保存，确认放弃修改并关闭所有文件标签吗？',
        confirmLabel: '全部关闭',
        onConfirm: () => {
          setGuardDialog(null);
          setDynamicTabs([]);
          setDirtyFiles((prev) =>
            Object.fromEntries(Object.entries(prev).filter(([key]) => !dynamicTabs.some((t) => t.path === key))),
          );
          setActiveTabId(workspaceTab);
        },
      });
      return;
    }
    setDynamicTabs([]);
    if (!['explore', 'bi', 'memory'].includes(activeTabId)) setActiveTabId(workspaceTab);
  };

  const handleUpdateFolderSettings = async (patch: {
    inherit_global_calibers?: boolean;
    permission_mode?: Mode | 'inherit';
  }) => {
    if (!selectedProjectId) return;
    try {
      await enqueueWrite(async () => {
        await request(path(selectedProjectId) + '/settings', 'POST', patch);
        await loadProjectOverview(selectedProjectId, true, false);
      });
    } catch (e) {
      showToast(String(e));
    }
  };

  const handleLiveCanvasRefresh = useCallback(
    (targets: string[]) => {
      if (!selectedProjectId) return;
      if (targets.includes('files')) void loadFileTree(selectedProjectId);
      if (targets.some((t) => ['catalog', 'memory', 'relations', 'explore'].includes(t)))
        void loadProjectOverview(selectedProjectId, true, false);
    },
    [loadFileTree, loadProjectOverview, selectedProjectId],
  );
  const inspect = (w: WidgetSpec) => {
    setCanvas({ selected: w.id, editing: true });
    updateUiState({ right_panel: 'properties', right_open: true });
  };
  const reference = (w: WidgetSpec) => {
    setCanvas({ target: w.id, targetSubcard: null, selected: w.id, focus: false });
    if (window.innerWidth < 810) updateUiState({ preview_open: false, right_open: false });
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.cdx-composer-input')?.focus());
  };
  const openMaterializeWizard = () => {
    if (!overview) return;
    const rows: MaterializeRowSpec[] = [];
    for (const s of overview.sources || []) {
      if (s.kind === 'excel' && s.sheets?.length) {
        for (const sh of s.sheets) {
          rows.push({
            key: `${s.source_id}::${sh}`,
            checked: true,
            source_id: s.source_id,
            filename: s.filename,
            sheet: sh,
            table_name: s.materialized_tables?.[sh] || s.sheet_summaries?.[sh]?.suggested_table || s.suggested_table,
            mode: 'replace',
          });
        }
      } else {
        rows.push({
          key: `${s.source_id}::__default__`,
          checked: true,
          source_id: s.source_id,
          filename: s.filename,
          sheet: null,
          table_name: s.materialized_tables?.['__default__'] || s.suggested_table,
          mode: 'replace',
        });
      }
    }
    setMatRows(rows);
    if (overview.memory?.calibers?.length) {
      const dec: Record<string, unknown> = {};
      for (const c of overview.memory.calibers) {
        dec[c.metric] = c.confirmed_formula || c.diff_summary || c.status;
      }
      setGateDecisionsText(JSON.stringify(dec, null, 2));
    }
    setMatError('');
    setMaterializeModalOpen(true);
  };

  const handleExecuteMaterialize = async (unlockPhase2: boolean) => {
    if (!selectedProjectId) return;
    let parsedDecisions: Record<string, unknown> = {};
    try {
      parsedDecisions = JSON.parse(gateDecisionsText || '{}');
    } catch {
      setMatError('决策 JSON 格式有误，请检查。');
      return;
    }
    setMatBusy(true);
    try {
      const specs = matRows
        .filter((r) => r.checked)
        .map((r) => ({ source_id: r.source_id, sheet: r.sheet, table_name: r.table_name, mode: r.mode }));
      await trackSave(
        '导入数据',
        request(`${path(selectedProjectId, did.current)}/materialize`, 'POST', {
          specs,
          unlock_phase_2: unlockPhase2,
          decisions: parsedDecisions,
          note: gateNote,
        }),
      );
      setMaterializeModalOpen(false);
      await loadProjects();
      await loadProjectOverview(selectedProjectId, true, false);
      if (unlockPhase2) {
        setWorkspaceTab('bi');
        setActiveTabId('bi');
      }
    } catch (e) {
      setMatError(String(e));
    } finally {
      setMatBusy(false);
    }
  };

  const handleThemeSwitch = async (theme: ThemeId) => {
    if (!selectedProjectId || !overview?.page) return;
    await mutate('/theme', 'POST', { theme });
  };

  const handleReleasePatch = async () => {
    if (!selectedProjectId) return;
    try {
      await request(`${path(selectedProjectId)}/patch/release`, 'POST');
    } catch (e) {
      showToast(String(e));
      return;
    }
    if (currentPid.current !== selectedProjectId) return;
    setCanvas({ target: null });
    await loadProjectOverview(selectedProjectId, true, false);
  };

  const handleExport = async () => {
    if (!selectedProjectId) return;
    setExportBusy(true);
    setExportResult(null);
    try {
      const data = await trackSave(
        '导出看板',
        request<Record<string, unknown>>(`${path(selectedProjectId, did.current)}/export`, 'POST', {
          active_global_filters: useCanvas.getState().filters,
          mode: exportMode,
          with_lineage: exportWithLineage,
          wasm_runtime: exportWasmRuntime,
          allow_pii: exportAllowPii,
        }),
      );
      if (!data.output_path) throw Error(String(data.message || data.detail || '导出失败'));
      if (currentPid.current === selectedProjectId) setExportResult(data);
    } catch (e) {
      if (currentPid.current === selectedProjectId) setExportResult({ error: true, message: String(e) });
    } finally {
      setExportBusy(false);
    }
  };

  const handleProposalAction = async (proposalId: string, action: 'approve' | 'reject') => {
    await apiFetch(`/api/context/proposals/${encodeURIComponent(proposalId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewer: 'analyst' }),
    });
    await loadProposals();
  };

  const pendingProposals = proposals.filter((p) => p.status === 'pending');

  const customComponentsMap = useMemo(() => {
    const map: Record<string, CustomComponentSpec> = {};
    for (const c of overview?.catalog?.components || []) {
      map[c.id] = c;
    }
    return map;
  }, [overview?.catalog?.components]);

  const runningGlobalJobs = useMemo(
    () => allJobs.filter((j) => ['running', 'waiting_approval', 'waiting_user'].includes(j.status)),
    [allJobs],
  );
  const job = allJobs.find((j) => j.project_id === selectedProjectId && j.session_id === overview?.session.session_id);
  const sessionKey = selectedProjectId + ':' + overview?.session.session_id;
  const currentMode = temporary[sessionKey] || overview?.permission || 'strict';
  const navProjects = useMemo(() => {
    const list = new Map<string, NavProject>();
    for (const w of recentWorkspaces)
      if (w.exists !== false) list.set(w.folder_id, { id: w.folder_id, title: w.name, folder: w.path });
    for (const p of projects) if (!list.has(p.project_id)) list.set(p.project_id, { id: p.project_id, title: p.title });
    for (const file of standaloneFiles) {
      const group = list.get(file.project_id);
      if (group?.standalone) group.standalone.push(file);
      else list.set(file.project_id, { id: file.project_id, title: file.title, folder: file.path, standalone: [file] });
    }
    if (overview && !list.get(overview.project_id)?.standalone)
      list.set(overview.project_id, {
        id: overview.project_id,
        title: overview.state.title || overview.project_id,
        folder: overview.folder_path,
      });
    return Array.from(list.values());
  }, [projects, recentWorkspaces, standaloneFiles, overview?.project_id, overview?.state.title, overview?.folder_path]);
  const navActions = {
    projects: navProjects,
    current: selectedProjectId || '',
    onManage: () => setProjectAction('manage'),
    onNewProject: () => guardSwitchWorkspace(() => setProjectAction('create')),
    onOpenFolder: () => void handleTriggerOpenFolder(),
    select: selectSession,
  };
  const settings = () => {
    setSettingsSection('layout');
    setSettingsOpen(true);
  };
  const newBoard = () => boardDialog('create');
  const pickBoard = () => void openBoard(undefined, true);
  const rightPanel = uiState.right_panel === 'agent' || uiState.right_panel === 'patch' ? 'files' : uiState.right_panel;
  const showPanel = (right_panel: UIStateConfig['right_panel']) => {
    setShowNav(false);
    setCanvas({ focus: false });
    updateUiState({ right_open: true, right_panel });
  };
  const preview = !!uiState.preview_open || focus;
  const stacked = preview && width < 790;
  const right = uiState.right_open && !focus;
  const overlayTools = right && width - uiState.right_width < (preview ? 810 : 416);
  const toolsWidth = right && !overlayTools ? uiState.right_width : 0;
  const compact = width - toolsWidth - uiState.left_width < (preview ? 805 : 404);
  const left = (compact ? showNav : uiState.left_open) && !focus;
  const leftWidth = left && !compact ? uiState.left_width : 0;
  const previewWidth =
    focus || stacked
      ? width
      : Math.max(360, Math.min(uiState.preview_width || 668, width - leftWidth - toolsWidth - 395));
  const toggleNav = () => {
    if (compact) {
      const next = !showNav;
      setShowNav(next);
      if (next && overlayTools) updateUiState({ right_open: false });
    } else updateUiState({ left_open: !uiState.left_open });
  };
  const hidePreview = () => {
    setCanvas({ focus: false });
    updateUiState({ preview_open: false });
  };
  const detachBoard = async () => {
    if (!overview?.document_id) return;
    const { project_id, document_id } = overview;
    try {
      await openBoardWindow(project_id, document_id);
      if (currentPid.current === project_id && did.current === document_id) hidePreview();
    } catch (e) {
      showToast(`无法打开独立看板：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const activeFile = dynamicTabs.find((t) => t.id === activeTabId);
  const split = (side: 'left' | 'right' | 'preview', label: string) => (
    <div
      className="hs-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      onPointerDown={(e) => startDragResize(side, e)}
    />
  );
  const openExport = () => {
    if (!exportBusy) {
      setExportResult(null);
      setExportAllowPii(false);
    }
    setExportModalOpen(true);
  };
  const tools = [
    ['boards', '看板', IconLayoutGrid],
    ['files', '文件', IconFolder],
    ['data', '数据与视图', IconDatabase],
    ['properties', '组件属性', IconSettings],
    ['catalog', '组件库', IconLayers],
  ] as const;
  return (
    <div className={`cdx-app-root hs-shell ${focus ? 'st-focus' : ''}`}>
      {opening && (
        <div className="st-opening" role="status">
          正在打开项目…
        </div>
      )}
      {!focus && (bgToast || notice) && (
        <Toast
          onClose={() => {
            setCanvas({ notice: '' });
            setBgToast(null);
          }}
        >
          {notice || bgToast}
        </Toast>
      )}
      {focus && preview && !settingsOpen && activeTabId === 'bi' && (
        <div
          style={{
            position: 'fixed',
            top: 12,
            right: 20,
            zIndex: 60,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            maxWidth: 'calc(100vw - 32px)',
          }}
        >
          {focusApprovalPending && (
            <button
              type="button"
              className="cdx-btn cdx-btn-dark cdx-btn-sm"
              onClick={() => {
                setFocusApprovalPending(false);
                setCanvas({ focus: false });
                if (stacked) updateUiState({ preview_open: false, right_open: false });
              }}
            >
              当前会话有待审批操作 · 返回处理
            </button>
          )}
          <button
            type="button"
            className="cdx-btn cdx-btn-sm"
            style={{ opacity: 0.88, backdropFilter: 'blur(6px)', whiteSpace: 'nowrap' }}
            title="退出原始看板 (Esc)"
            onClick={() => setCanvas({ focus: false })}
          >
            退出原始看板 (Esc)
          </button>
        </div>
      )}
      <NativeDialog open={!!conflict} title="组件已在其他窗口更新" onClose={() => setCanvas({ conflict: undefined })}>
        {conflict && (
          <>
            <p>本次改动未覆盖最新版本。请复制需要保留的内容，核对后重新修改。</p>
            <h4>本次修改</h4>
            <pre>{JSON.stringify(conflict.draft, null, 2)}</pre>
            <h4>最新组件</h4>
            <pre>{JSON.stringify(conflict.current, null, 2)}</pre>
          </>
        )}
      </NativeDialog>

      <div className="hs-layout" hidden={settingsOpen} inert={settingsOpen}>
        {left && compact && <button className="hs-shade" aria-label="关闭项目菜单" onClick={() => setShowNav(false)} />}
        <aside
          className={`hs-project-pane ${compact ? 'hs-overlay' : ''}`}
          hidden={!left}
          style={{ width: uiState.left_width }}
        >
          <ProjectNav
            {...navActions}
            sessions={overview?.sessions || []}
            sid={overview?.session.session_id || 'new'}
            jobs={runningGlobalJobs}
            edit={patchSession}
            onError={showToast}
            onSettings={settings}
            onClose={toggleNav}
          />
        </aside>
        {left && !compact && split('left', '拖动调节项目栏宽度')}
        {!selectedProjectId || !overview ? (
          <div className="hs-loading">
            {bootError && (
              <div role="alert">
                <h3>无法打开项目</h3>
                <p>{bootError}</p>
                <button className="cdx-btn" onClick={() => void bootstrap()}>
                  重试
                </button>
                <button className="cdx-btn" onClick={navActions.onOpenFolder}>
                  打开文件夹
                </button>
                <button className="cdx-btn" onClick={navActions.onManage}>
                  更改默认项目
                </button>
                {!left && standaloneFiles.length > 0 && (
                  <button className="cdx-btn" onClick={toggleNav}>
                    查看本地看板草稿
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <>
            <section className="hs-chat" hidden={focus || stacked} aria-label="聊天">
              <header className="hs-pane-head hs-chat-head">
                {(!left || compact) && (
                  <button className="hs-icon" onClick={toggleNav} title="展开项目栏">
                    <IconPanelLeft size={18} />
                  </button>
                )}
                <span className="hs-chat-title" title={overview.session.title}>
                  {overview.session.session_id === 'new' ? '新聊天' : overview.session.title}
                </span>
                {!sseConnected && (
                  <span className="hs-disconnected" role="status">
                    重连中
                  </span>
                )}
                {runningGlobalJobs.length > 0 && (
                  <Dropdown
                    title="查看运行中的任务"
                    label={
                      <>
                        <i className="hs-running" />
                        {runningGlobalJobs.length}
                      </>
                    }
                    className="hs-task-button"
                  >
                    {runningGlobalJobs.map((j) => (
                      <button key={j.job_id} onClick={() => selectSession(j.project_id, j.session_id || 'default')}>
                        {j.project_title} · {j.user_message}
                      </button>
                    ))}
                  </Dropdown>
                )}
                <button
                  className="hs-icon"
                  aria-pressed={preview}
                  title={preview ? '收起预览' : '展开预览'}
                  onClick={() => (preview ? hidePreview() : showPreview(activeTabId))}
                >
                  <IconLayoutGrid size={18} />
                </button>
                <button
                  className="hs-icon"
                  title={right ? '收起资源栏' : '展开资源栏'}
                  aria-pressed={right}
                  onClick={() => updateUiState({ right_open: !right })}
                >
                  <IconPanelRight size={18} />
                </button>
                <Dropdown title="更多操作" className="hs-icon" label={<IconMore size={18} />}>
                  <button onClick={newBoard}>
                    <IconPlus />
                    新建看板
                  </button>
                  <button onClick={pickBoard}>
                    <IconFolder />
                    打开看板…
                  </button>
                  <button onClick={() => void openBoard()}>
                    <IconFile />
                    独立打开 .bihx…
                  </button>
                  <button onClick={() => showPanel('boards')}>
                    <IconLayoutGrid />
                    项目看板
                  </button>
                  <button onClick={() => showPanel('files')}>
                    <IconFolder />
                    文件
                  </button>
                  <button onClick={() => showPanel('data')}>
                    <IconDatabase />
                    数据与视图
                  </button>
                  <button onClick={() => void explore()}>
                    <IconDatabase />
                    数据探查
                  </button>
                  <button onClick={() => showPreview('memory')}>
                    <IconBrain />
                    记忆与口径
                  </button>
                  <button onClick={() => showPanel('proposals')}>共享审批 · {pendingProposals.length}</button>
                  <button onClick={() => showPanel('catalog')}>主题与组件库</button>
                  <button onClick={navActions.onManage}>管理项目目录</button>
                  {overview.folder_path && !overview.standalone && (
                    <button onClick={() => void openFolderInNewWindow(overview.folder_path!)}>在新窗口打开</button>
                  )}
                  <button onClick={settings}>
                    <IconSettings />
                    设置
                  </button>
                </Dropdown>
              </header>
              <div className="agent-host">
                <StreamingChatPanel
                  key={selectedProjectId + ':' + chatEpoch}
                  skills={overview.skills}
                  onFirstSend={firstSend}
                  onBeforeSend={() => writes.current}
                  contextBar={
                    <ContextBar
                      {...navActions}
                      fixed={overview.session.session_id !== 'new'}
                      extra={overview.extra_dirs || []}
                      board={board}
                      documents={overview.documents}
                      changeBoard={changeDocument}
                      newBoard={newBoard}
                      openBoard={pickBoard}
                    />
                  }
                  onNewBoard={newBoard}
                  onOpenBoard={pickBoard}
                  onOpenFiles={() => showPanel('files')}
                  session={overview.session}
                  projectMode={overview.state.permission_mode}
                  queued={overview.queued}
                  defaultSendMode={overview.default_send_mode}
                  documentId={overview.document_id}
                  onBoard={revealAgentDocument}
                  onRevealPreview={preview && activeTabId === 'bi' ? undefined : () => showPreview('bi')}
                  onShowApproval={() => {
                    if (focus) {
                      setFocusApprovalPending(true);
                      return;
                    }
                    if (stacked) updateUiState({ preview_open: false, right_open: false });
                    else if (overlayTools) updateUiState({ right_open: false });
                  }}
                  onCardAttached={() => {
                    if (stacked) updateUiState({ preview_open: false, right_open: false });
                  }}
                  onSession={(patch) => void editSession(overview.session.session_id, patch)}
                  sourceLabel={
                    temporary[sessionKey] ? '会话' : overview.permission_source === 'project' ? '项目' : '全局'
                  }
                  onProjectMode={(mode) => {
                    setTemporary((prev) => ({ ...prev, [sessionKey]: undefined }));
                    void handleUpdateFolderSettings({ permission_mode: mode });
                  }}
                  projectId={overview.project_id}
                  chatHistory={overview.chat_history || []}
                  contextUsage={overview.context_usage || null}
                  activeJob={job || overview.active_job || null}
                  permissionMode={currentMode}
                  llmStatus={llmStatus}
                  availableModels={quickModelOptions}
                  draftPrompt={agentDraftPrompt}
                  onConsumeDraftPrompt={() => setAgentDraftPrompt(null)}
                  onChangePermissionMode={(mode) => {
                    setTemporary((prev) => ({ ...prev, [sessionKey]: mode }));
                    if (mode === 'strict' && overview) {
                      void request(
                        `${path(overview.project_id)}/sessions/${encodeURIComponent(overview.session.session_id)}/approvals/clear`,
                        'POST',
                        {},
                      ).catch(() => {});
                    }
                  }}
                  onQuickSwitchModel={(modelId) => void editSession(overview.session.session_id, { planner: modelId })}
                  onOpenLlmSettings={() => {
                    setSettingsSection('llm');
                    setSettingsOpen(true);
                  }}
                  onLiveCanvasRefresh={handleLiveCanvasRefresh}
                  onTurnFinished={() => {
                    void loadProjectOverview(overview.project_id, true, false).catch((e) => showToast(String(e)));
                    void loadJobs();
                  }}
                />
              </div>
            </section>
            {preview && !stacked && !focus && split('preview', '拖动调节预览宽度')}
            <section
              className="cdx-center-col hs-preview"
              aria-label="预览"
              hidden={!preview}
              style={{ width: previewWidth }}
            >
              {(!focus || activeTabId !== 'bi') && (
                <header className="hs-pane-head hs-preview-head">
                  <Dropdown
                    className="hs-preview-name"
                    title="切换预览内容"
                    align="start"
                    label={
                      <>
                        <span>
                          {activeFile?.label ||
                            (activeTabId === 'bi'
                              ? board?.title || '看板'
                              : activeTabId === 'memory'
                                ? '记忆与口径'
                                : '数据探查')}
                        </span>
                        <Glyph name="down" />
                      </>
                    }
                  >
                    <button onClick={() => showPreview('bi')}>
                      <IconLayoutGrid />
                      当前看板
                    </button>
                    <button onClick={() => showPanel('boards')}>选择看板…</button>
                    <button onClick={() => void explore()}>数据探查</button>
                    <button onClick={() => showPreview('memory')}>记忆与口径</button>
                    <button onClick={() => showPanel('files')}>文件</button>
                    <button onClick={() => showPanel('data')}>数据与视图</button>
                  </Dropdown>
                  <span className="hs-spacer" />
                  {activeTabId === 'bi' && canvasPage && (
                    <>
                      {!focus && (
                        <>
                          <button
                            className="hs-icon hs-history"
                            title="撤销 ⌘Z"
                            disabled={!history.undo || !!busy}
                            onClick={() => void restore()}
                          >
                            ↶
                          </button>
                          <button
                            className="hs-icon hs-history"
                            title="重做 ⇧⌘Z"
                            disabled={!history.redo || !!busy}
                            onClick={() => void restore(true)}
                          >
                            ↷
                          </button>
                        </>
                      )}
                      {board && (
                        <button
                          className="hs-save"
                          title="保存看板 (Ctrl/⌘+S)"
                          disabled={!!documentAction}
                          onClick={() => void fileAction('save')}
                        >
                          <Glyph name="save" />
                          {documentAction === 'save' ? '保存中' : board.dirty ? '保存 •' : '保存'}
                        </button>
                      )}
                    </>
                  )}
                  <Dropdown title="预览操作" className="hs-icon" label={<IconMore />}>
                    {board && (
                      <>
                        <button
                          title="Ctrl/⌘+Shift+S"
                          disabled={!!documentAction}
                          onClick={() => void fileAction('saveAs')}
                        >
                          看板另存为…
                        </button>
                        <button onClick={() => manageData(board.document_id)}>管理外部数据…</button>
                        {board.can_refresh && (
                          <button disabled={!!documentAction} onClick={() => void fileAction('refresh')}>
                            <IconRefresh />
                            刷新数据
                          </button>
                        )}
                        <button onClick={() => showPanel('data')}>数据与视图</button>
                        <button onClick={openMaterializeWizard}>导入数据</button>
                      </>
                    )}
                    {canvasPage && <button onClick={openExport}>导出 HTML</button>}
                    <button onClick={newBoard}>新建看板</button>
                    <button onClick={pickBoard}>打开看板…</button>
                    {board && <button onClick={() => void changeDocument('')}>解除看板绑定</button>}
                    {dynamicTabs.length > 0 && (
                      <>
                        <button onClick={handleCloseOtherTabs}>关闭其他已保存标签</button>
                        <button onClick={handleCloseAllFileTabs}>关闭全部文件标签</button>
                      </>
                    )}
                  </Dropdown>
                  {activeTabId === 'bi' && canvasPage && overview.document_id && (
                    <button
                      className="hs-icon"
                      title="在独立窗口打开看板"
                      aria-label="在独立窗口打开看板"
                      onClick={() => void detachBoard()}
                    >
                      <Glyph name="detach" />
                    </button>
                  )}
                  <button
                    className="hs-icon"
                    title={focus ? '退出全屏 · Esc' : activeTabId === 'bi' ? '原始看板 · Esc 退出' : '全屏预览'}
                    onClick={() => setCanvas({ focus: !focus, selected: null, editing: false })}
                  >
                    <Glyph name={focus ? 'restore' : 'expand'} />
                  </button>
                  <button className="hs-icon" title="关闭预览" onClick={hidePreview}>
                    <IconClose size={18} />
                  </button>
                </header>
              )}
              {!focus && dynamicTabs.length > 0 && (
                <div className="hs-file-tabs" role="tablist" aria-label="已打开的文件">
                  <button role="tab" aria-selected={activeTabId === 'bi'} onClick={() => showPreview('bi')}>
                    {board?.title || '看板'}
                  </button>
                  {dynamicTabs.map((t) => (
                    <div key={t.id} data-selected={activeTabId === t.id}>
                      <button
                        role="tab"
                        aria-selected={activeTabId === t.id}
                        title={t.path}
                        onClick={() => showPreview(t.id)}
                      >
                        {t.label}
                        {dirtyFiles[t.path] ? ' •' : ''}
                      </button>
                      <button title={`关闭 ${t.label}`} onClick={() => handleCloseDynamicTab(t)}>
                        <IconClose size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <main className="cdx-center-scroll">
                {activeTabId === 'explore' && (
                  <div role="tabpanel" aria-label="数据探查">
                    <ExploreWorkbench
                      key={overview.document_id}
                      documentId={overview.document_id}
                      projectId={overview.project_id}
                      phase={overview.state.phase}
                      themeId={(canvasPage?.theme || 'exec_brief') as ThemeId}
                      sources={overview.sources || []}
                      assets={overview.assets || []}
                      imageTags={overview.image_tags || {}}
                      cards={overview.explore_cards || []}
                      onRefresh={async () => {
                        await loadProjectOverview(overview.project_id);
                      }}
                      onOpenMaterializeWizard={openMaterializeWizard}
                    />
                  </div>
                )}

                {activeTabId === 'bi' && (
                  <div role="tabpanel" aria-label="看板预览">
                    {preview && !settingsOpen && <PreviewBridge />}
                    {overview.patch_lock && !focus && (
                      <div className="st-lock">
                        旧版编辑锁 · {overview.patch_lock.target_widget_id}
                        {!runningGlobalJobs.some((j) => j.project_id === selectedProjectId) && (
                          <button className="cdx-btn" onClick={() => void handleReleasePatch()}>
                            解除旧版编辑锁
                          </button>
                        )}
                      </div>
                    )}
                    {canvasPage ? (
                      <StudioHtml visible={preview && !settingsOpen}>
                        <StudioCanvas
                          key={overview.document_id}
                          inspect={inspect}
                          reference={reference}
                          catalog={() => showPanel('catalog')}
                          tree={overview.metric_tree}
                          custom={customComponentsMap}
                          lock={overview.patch_lock?.target_widget_id}
                        />
                      </StudioHtml>
                    ) : (
                      <BlankBoard
                        create={newBoard}
                        open={overview.documents.length > 0 ? () => showPanel('boards') : pickBoard}
                      />
                    )}
                  </div>
                )}
                {overview.memory && (
                  <div role="tabpanel" hidden={activeTabId !== 'memory'} aria-label="记忆与口径">
                    <MemoryWorkspace
                      key={overview.project_id}
                      projectId={overview.project_id}
                      memory={overview.memory}
                      onDirtyChange={handleDirtyChange}
                      onSaving={trackSave}
                      onRefresh={async () => {
                        await loadProjectOverview(overview.project_id);
                      }}
                    />
                  </div>
                )}

                {dynamicTabs.map((tab) => {
                  if (tab.kind !== 'code' && activeTabId !== tab.id) return null;
                  if (tab.kind === 'data') {
                    return (
                      <DataFilePreviewTab
                        ensureDocument={ensureDraft}
                        key={tab.id}
                        projectId={overview.project_id}
                        filePath={tab.path}
                        onMaterialized={() => {
                          void loadProjectOverview(overview.project_id, true, false);
                          void loadFileTree(overview.project_id);
                        }}
                        onOpenSqlForFile={(sql, name) => handleOpenSqlTabWithContent(sql, name, true)}
                      />
                    );
                  }
                  if (tab.kind === 'db' || tab.kind === 'html') {
                    return (
                      <SmartFilePreviewTab
                        key={tab.id}
                        projectId={overview.project_id}
                        filePath={tab.path}
                        kind={tab.kind}
                      />
                    );
                  }
                  return (
                    <div key={tab.id} hidden={activeTabId !== tab.id} className="editor-host">
                      <Suspense fallback={<div className="st-empty">正在加载编辑器…</div>}>
                        <CodeEditorTab
                          filePreview={tab.filePreview}
                          documentId={overview.document_id}
                          projectId={overview.project_id}
                          filePath={tab.path}
                          initialDraftContent={tab.draftContent}
                          isNewUnsaved={tab.isNewUnsaved}
                          darkTheme={document.documentElement.dataset.uiTheme === 'dark'}
                          onDirtyChange={handleDirtyChange}
                          onSaving={trackSave}
                          onSaved={(savedPath) => {
                            setDynamicTabs((prev) =>
                              prev.map((x) => (x.id === tab.id ? { ...x, isNewUnsaved: false, path: savedPath } : x)),
                            );
                            void loadFileTree(overview.project_id);
                          }}
                          onPinnedExploreCard={() => void loadProjectOverview(overview.project_id, true, false)}
                          onRelationsMutated={() => {
                            refreshViews();
                            void loadProjectOverview(overview.project_id, true, false);
                          }}
                        />
                      </Suspense>
                    </div>
                  );
                })}
              </main>
            </section>
            {right && !overlayTools && split('right', '拖动调节资源栏宽度')}
            {overlayTools && (
              <button
                className="hs-shade"
                aria-label="关闭资源菜单"
                onClick={() => updateUiState({ right_open: false })}
              />
            )}
            {right && (
              <aside
                className={`hs-tools ${overlayTools ? 'hs-overlay' : ''}`}
                aria-label="资源栏"
                style={{ width: uiState.right_width }}
              >
                <header className="hs-pane-head hs-tools-head">
                  {tools.map(([key, label, Icon]) => (
                    <button
                      className="hs-icon"
                      aria-pressed={rightPanel === key}
                      key={key}
                      title={label}
                      onClick={() => showPanel(key)}
                    >
                      <Icon size={17} />
                    </button>
                  ))}
                  <span className="hs-spacer" />
                  <button className="hs-icon" title="关闭资源栏" onClick={() => updateUiState({ right_open: false })}>
                    <IconClose size={16} />
                  </button>
                </header>
                {rightPanel === 'files' && (
                  <FilePanel
                    key={selectedProjectId}
                    projectId={selectedProjectId}
                    folderPath={overview.folder_path}
                    extraDirs={overview.extra_dirs}
                    layout={overview.layout}
                    initialized={overview.initialized}
                    fileRoots={fileRoots}
                    fileTree={fileTree}
                    dataDocs={overview.data_docs}
                    activeFilePath={activeFile?.path || null}
                    onRefreshTree={() => {
                      void loadFileTree(selectedProjectId);
                      void loadProjectOverview(selectedProjectId);
                    }}
                    onOpenFile={(node) => {
                      if (node.path.toLowerCase().endsWith('.bihx')) void openBoard(node.path, true);
                      else handleOpenFileNode(node);
                    }}
                    onCreateNewFile={handleCreateNewFile}
                    onCreateNewFolder={handleCreateNewFolder}
                    onAddExtraDir={handleAddExtraDir}
                    onError={showToast}
                  />
                )}
                {rightPanel === 'boards' && (
                  <BoardPanel
                    boards={overview.documents}
                    current={board}
                    create={newBoard}
                    open={pickBoard}
                    change={changeDocument}
                  />
                )}
                {rightPanel === 'data' && (
                  <DataPanel
                    key={overview.document_id}
                    pid={selectedProjectId}
                    board={board}
                    openBoards={() => showPanel('boards')}
                    files={() => showPanel('files')}
                    explore={() => void explore()}
                    onQuery={handleOpenSqlTabWithContent}
                    onUpdated={() => void loadProjectOverview(selectedProjectId)}
                  />
                )}
                {rightPanel === 'properties' && (
                  <WidgetInspector
                    key={overview.document_id}
                    componentIds={Object.keys(customComponentsMap)}
                    reference={reference}
                    relations={overview.relations.map((r) => r.name)}
                  />
                )}
                {uiState.right_panel === 'proposals' && (
                  <div className="cdx-sidepanel-inner">
                    <div className="cdx-sidepanel-head">
                      <span>共享记忆审批 ({pendingProposals.length})</span>
                    </div>
                    <div
                      className="cdx-sidepanel-scroll"
                      style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}
                    >
                      {proposals.length === 0 ? (
                        <div className="cdx-empty-card">
                          暂无待审批草案。可在「记忆口径」晋升口径，或由助手执行 <code>context_propose</code> 提交。
                        </div>
                      ) : (
                        proposals.map((prop) => (
                          <div key={prop.proposal_id} className="cdx-cat-card">
                            <div className="cdx-cat-card-top">
                              <strong>{prop.title}</strong>
                              <span className="cdx-cat-badge">{prop.status}</span>
                            </div>
                            <pre
                              style={{
                                margin: '4px 0',
                                fontSize: '11px',
                                whiteSpace: 'pre-wrap',
                                maxHeight: '140px',
                                overflow: 'auto',
                                color: '#3f3f46',
                              }}
                            >
                              {prop.content}
                            </pre>
                            {prop.status === 'pending' && (
                              <div style={{ display: 'flex', gap: '6px' }}>
                                <button
                                  type="button"
                                  className="cdx-btn cdx-btn-dark cdx-btn-sm"
                                  onClick={() => void handleProposalAction(prop.proposal_id, 'approve')}
                                >
                                  合入 shared/
                                </button>
                                <button
                                  type="button"
                                  className="cdx-btn cdx-btn-sm"
                                  onClick={() => void handleProposalAction(prop.proposal_id, 'reject')}
                                >
                                  驳回
                                </button>
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {uiState.right_panel === 'catalog' && (
                  <CatalogSidePanel
                    key={overview.document_id}
                    documentId={overview.document_id}
                    projectId={overview.project_id}
                    catalog={overview.catalog || null}
                    activeThemeId={canvasPage?.theme}
                    hasPage={Boolean(canvasPage)}
                    onApplyTheme={handleThemeSwitch}
                    onCatalogMutated={async () => {
                      await loadProjectOverview(overview.project_id);
                    }}
                    onAskAgentPrompt={(prompt) => {
                      setAgentDraftPrompt(prompt);
                      if (overlayTools) updateUiState({ right_open: false });
                      requestAnimationFrame(() =>
                        document.querySelector<HTMLTextAreaElement>('.cdx-composer-input')?.focus(),
                      );
                    }}
                  />
                )}
              </aside>
            )}
          </>
        )}
      </div>
      {projectAction && (
        <ProjectDialogs
          action={projectAction}
          recent={recentWorkspaces}
          defaultRoot={defaultRoot}
          project={overview || undefined}
          close={() => setProjectAction(undefined)}
          created={(pid) => {
            void openProjectDirect(pid);
            void loadRecentWorkspaces();
          }}
          updated={(root) => {
            setDefaultRoot(root);
            if (selectedProjectId) {
              void loadProjectOverview(selectedProjectId);
              void loadFileTree(selectedProjectId);
            } else void bootstrap();
          }}
          opened={(file, inside) => void openBoard(file, inside)}
        />
      )}
      {board && externalBoard === board.document_id && selectedProjectId && (
        <ExternalDataDialog
          pid={selectedProjectId}
          board={board}
          close={() => manageData(undefined)}
          onUpdated={() => void loadProjectOverview(selectedProjectId)}
        />
      )}
      {dialog && selectedProjectId && (
        <BoardDialog
          action={dialog === 'create' ? 'create' : 'save'}
          legacy={!!overview?.legacy_page_available || (!board && !!canvasPage)}
          project={selectedProjectId}
          board={dialog === 'create' ? undefined : dialog}
          close={() => boardDialog(undefined)}
          onSaving={trackSave}
          onComplete={(result) => {
            if (currentPid.current !== selectedProjectId) return;
            boardDialog(undefined);
            if (dialog === 'create') void changeDocument(result.document_id);
            else recordDocument(selectedProjectId, result, true);
          }}
        />
      )}
      <UnifiedSettingsModal
        open={settingsOpen}
        initialSection={settingsSection}
        projectId={selectedProjectId || undefined}
        onManageProject={navActions.onManage}
        layout={uiState}
        updateLayout={updateUiState}
        llmStatus={llmStatus}
        onClose={() => {
          setSettingsOpen(false);
          if (selectedProjectId) void loadProjectOverview(selectedProjectId);
        }}
        onLlmSaved={(next) => setLlmStatus(next)}
        onProvidersLoaded={providers}
        onGlobalSaved={() => {
          if (selectedProjectId) void loadProjectOverview(selectedProjectId, true, false);
        }}
      />

      {/* BI Stage Materialize & Gate Wizard Modal */}
      <NativeDialog
        open={materializeModalOpen}
        title={board ? '导入数据到当前看板' : 'BI 阶段物理建表 & 口径确认向导'}
        busy={matBusy}
        onClose={() => setMaterializeModalOpen(false)}
        footer={
          <>
            <button type="button" className="cdx-btn" onClick={() => setMaterializeModalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="cdx-btn"
              disabled={matBusy || !matRows.some((row) => row.checked)}
              onClick={() => void handleExecuteMaterialize(false)}
            >
              {matBusy ? '正在处理…' : board ? '导入看板' : '仅建表'}
            </button>
            {!board && (
              <button
                type="button"
                className="cdx-btn cdx-btn-dark"
                disabled={matBusy}
                onClick={() => void handleExecuteMaterialize(true)}
              >
                {matBusy ? '建表中...' : '物理建表并解锁 BI'}
              </button>
            )}
          </>
        }
      >
        {matError && (
          <div role="alert" className="bih-error-box">
            {matError}
          </div>
        )}
        <div>选择要导入的数据源</div>
        {matRows.length === 0 ? (
          <div style={{ fontSize: '12px', color: '#6b7280' }}>
            暂无待导入的数据，请先从项目文件中选择数据或在探查页上传文件。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '200px', overflowY: 'auto' }}>
            {matRows.map((row, idx) => (
              <div
                key={row.key}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'auto 1fr 140px 80px',
                  gap: '8px',
                  alignItems: 'center',
                  fontSize: '12px',
                }}
              >
                <Checkbox
                  checked={row.checked}
                  onChange={(e) =>
                    setMatRows((prev) => prev.map((r, i) => (i === idx ? { ...r, checked: e.target.checked } : r)))
                  }
                />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {row.filename}
                  {row.sheet ? ` [${row.sheet}]` : ''}
                </span>
                <input
                  type="text"
                  className="cdx-input"
                  value={row.table_name}
                  onChange={(e) =>
                    setMatRows((prev) => prev.map((r, i) => (i === idx ? { ...r, table_name: e.target.value } : r)))
                  }
                />
                <Select
                  className="hs-select"
                  value={row.mode}
                  onChange={(e) =>
                    setMatRows((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, mode: e.target.value as 'replace' | 'append' } : r)),
                    )
                  }
                >
                  <option value="replace">覆盖</option>
                  <option value="append">追加</option>
                </Select>
              </div>
            ))}
          </div>
        )}
        {!board && (
          <>
            <label className="cdx-field" style={{ marginTop: '6px' }}>
              <span> 口径决策 JSON（同步至 decisions.json 与 MEMORY.md）</span>
              <textarea
                className="cdx-textarea"
                style={{ fontFamily: 'var(--bih-font-mono)', minHeight: '90px' }}
                value={gateDecisionsText}
                onChange={(e) => setGateDecisionsText(e.target.value)}
              />
            </label>
            <input
              className="cdx-input"
              value={gateNote}
              onChange={(e) => setGateNote(e.target.value)}
              placeholder="确认备注"
            />
          </>
        )}
      </NativeDialog>

      {/* Export Static / Offline WASM HTML Modal */}
      <NativeDialog
        open={exportModalOpen}
        title="导出 HTML 报告"
        onClose={() => setExportModalOpen(false)}
        footer={
          <>
            <button type="button" className="cdx-btn" onClick={() => setExportModalOpen(false)}>
              关闭
            </button>
            <button
              type="button"
              className="cdx-btn cdx-btn-dark"
              disabled={exportBusy}
              onClick={() => void handleExport()}
            >
              {exportBusy ? '打包中...' : '立即导出'}
            </button>
          </>
        }
      >
        <div className="export-choices">
          <button
            disabled={exportBusy}
            aria-pressed={exportMode === 'snapshot'}
            onClick={() => {
              setExportMode('snapshot');
              setExportAllowPii(false);
              setExportResult(null);
            }}
          >
            静态快照 · Snapshot<small>固定当前筛选结果。文件较小，可离线查看，适合发给同事。</small>
          </button>
          <button
            disabled={exportBusy}
            aria-pressed={exportMode === 'wasm'}
            onClick={() => {
              setExportMode('wasm');
              setExportAllowPii(false);
              setExportResult(null);
            }}
          >
            交互分析 · WASM<small>内嵌所需数据列。从当前筛选开始，打开后可重新筛选计算。</small>
          </button>
        </div>
        {exportBusy && <progress aria-label="正在生成报告" />}
        {exportMode === 'wasm' && (
          <label className="cdx-field">
            <span>DuckDB-WASM 运行时</span>
            <Select
              className="hs-select"
              disabled={exportBusy}
              value={exportWasmRuntime}
              onChange={(e) => setExportWasmRuntime(e.target.value as 'inline' | 'cdn')}
            >
              <option value="inline">内嵌运行时（HTTP 预览可离线重算）</option>
              <option value="cdn">CDN（轻量，打开报告需联网）</option>
            </Select>
            <small>直接双击本地 HTML 将显示静态快照。请通过 HTTP 或「新标签页预览」启用重算。</small>
          </label>
        )}
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
          <Checkbox
            disabled={exportBusy}
            checked={exportWithLineage}
            onChange={(e) => setExportWithLineage(e.target.checked)}
          />
          附带表关系与视图血缘追溯图
        </label>

        {exportResult && (
          <div className="cdx-muted-box">
            {exportResult.error ? (
              <div style={{ color: '#dc2626', fontSize: '12.5px' }}>
                <div>
                  <strong>导出拦截：</strong> {String(exportResult.message)}
                </div>
                {/pii|敏感/i.test(String(exportResult.message || '')) && (
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      marginTop: '10px',
                      color: 'var(--ui-fg)',
                    }}
                  >
                    <Checkbox
                      disabled={exportBusy}
                      checked={exportAllowPii}
                      onChange={(e) => setExportAllowPii(e.target.checked)}
                    />
                    我已确认脱敏或获得授权，允许导出含疑似敏感字段的离线报告
                  </label>
                )}
              </div>
            ) : (
              <div style={{ fontSize: '12.5px' }}>
                <div style={{ color: '#15803d', fontWeight: 600 }}>
                  导出成功（{String(exportResult.file_size_mb)} MB）
                </div>
                {Array.isArray(exportResult.omitted_datasets) && exportResult.omitted_datasets.length > 0 && (
                  <div style={{ marginTop: '6px', color: 'var(--ui-muted)', fontSize: '12px' }}>
                    已跳过「仅引用」数据集及其派生视图（不会写入离线 HTML）：
                    {(exportResult.omitted_datasets as string[]).join('、')}
                  </div>
                )}
                <div style={{ marginTop: '4px', wordBreak: 'break-all', fontSize: '11.5px', color: 'var(--ui-muted)' }}>
                  <code>{String(exportResult.output_path)}</code>
                </div>
                {selectedProjectId &&
                  typeof exportResult.output_path === 'string' &&
                  (() => {
                    const name = exportResult.output_path.split(/[/\\]/).pop() || '';
                    const relativePath = (overview?.layout === 'folder' ? 'exports/' : 'artifacts/exports/') + name;
                    return (
                      <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="cdx-btn cdx-btn-dark cdx-btn-sm"
                          onClick={() =>
                            void openPreviewInNewTab({
                              project_id: selectedProjectId,
                              kind: 'export',
                              filename: name,
                              download: true,
                            }).catch((e) => setExportResult({ error: true, message: String(e) }))
                          }
                        >
                          下载 HTML
                        </button>
                        <button
                          type="button"
                          className="cdx-btn cdx-btn-sm"
                          onClick={() =>
                            void openPreviewInNewTab({
                              project_id: selectedProjectId,
                              kind: 'export',
                              filename: name,
                              download: false,
                            }).catch((e) => setExportResult({ error: true, message: String(e) }))
                          }
                        >
                          新标签页预览 ↗
                        </button>
                        {getConnectionSync().isTauri && (
                          <button
                            className="cdx-btn"
                            onClick={() =>
                              void request(path(selectedProjectId) + '/files/reveal', 'POST', {
                                path: relativePath,
                              }).catch((e) => setExportResult({ error: true, message: String(e) }))
                            }
                          >
                            在文件管理器中显示
                          </button>
                        )}
                      </div>
                    );
                  })()}
              </div>
            )}
          </div>
        )}
      </NativeDialog>

      {/* Open-Folder Picker Modal (Web fallback) */}
      <FolderPickerModal
        open={folderPickerOpen}
        recent={recentWorkspaces}
        onClose={() => setFolderPickerOpen(false)}
        onSelectPath={async (path, init) => {
          guardSwitchWorkspace(() => openLocalFolder(path, init));
        }}
      />

      {/* Dirty / Background Agent Exit & Switch Guard Confirmation Modal */}
      <NativeDialog
        open={Boolean(guardDialog)}
        title={guardDialog?.title || '确认操作'}
        onClose={() => setGuardDialog(null)}
        footer={
          <>
            <button type="button" className="cdx-btn" onClick={() => setGuardDialog(null)}>
              取消
            </button>
            <button type="button" className="cdx-btn cdx-btn-dark" onClick={() => guardDialog?.onConfirm()}>
              {guardDialog?.confirmLabel || '确认'}
            </button>
          </>
        }
      >
        <div style={{ fontSize: '13px', lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>{guardDialog?.body}</div>
      </NativeDialog>
    </div>
  );
}
