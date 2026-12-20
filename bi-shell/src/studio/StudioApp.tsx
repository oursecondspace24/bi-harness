import { Button, Checkbox } from '@crackrammer/prism-design-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { PreviewBridge } from './PreviewBridge';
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
import { FolderPickerModal } from './FolderPickerModal';
import {
  FilePanel,
  type DataDocSummary,
  type FileRootTree,
  type FileTreeNode,
  type RecentWorkspaceEntry,
} from './FilePanel';
import { NativeDialog } from './NativeDialog';
import { LocalPreview } from './LocalPreview';
import { MemoryWorkspace } from './MemoryWorkspace';
import { SmartFilePreviewTab } from './SmartFilePreviewTab';
import { focusMarkdownComposer } from './MarkdownComposer';
import { StreamingChatPanel, type ChatMsg } from './StreamingChatPanel';

import { ContextBar, Glyph, ProjectNav, type NavProject } from './ProjectNav';
import { ProjectDialogs, type ProjectAction } from './ProjectDialogs';
import { BoardPanel, DataPanel, BlankBoard } from './BoardPanel';
import { Dropdown, Select, Toast } from '../components/ui';
import './shell.css';

const BoardPreview = lazy(() => import('./BoardPreview'));
const WidgetInspector = lazy(() => import('./WidgetInspector').then((m) => ({ default: m.WidgetInspector })));
const ExploreWorkbench = lazy(() => import('./ExploreWorkbench').then((m) => ({ default: m.ExploreWorkbench })));
const UnifiedSettingsModal = lazy(() => import('./UnifiedSettingsModal').then((m) => ({ default: m.UnifiedSettingsModal })));
const ExternalDataDialog = lazy(() => import('./ExternalDataDialog').then((m) => ({ default: m.ExternalDataDialog })));
const CodeEditorTab = lazy(() => import('./CodeEditorTab').then((m) => ({ default: m.CodeEditorTab })));

interface WorkbenchTab {
  id: string;
  kind: 'bihx' | 'code' | 'data' | 'db' | 'html' | 'preview' | 'explore' | 'memory';
  path?: string;
  documentId?: string;
  label: string;
  draftContent?: string;
  isNewUnsaved?: boolean;
  filePreview?: boolean;
  size?: number;
}

interface ComposerPrefs {
  default_planner?: string;
  default_effort?: string;
  default_permission_mode?: Mode;
}

const COMPOSER_PREFS_KEY = 'bih:composer-prefs';

function loadCachedComposerPrefs(): ComposerPrefs {
  try {
    const raw = localStorage.getItem(COMPOSER_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveCachedComposerPrefs(patch: ComposerPrefs): ComposerPrefs {
  const next: ComposerPrefs = { ...loadCachedComposerPrefs() };
  if (patch.default_planner !== undefined) next.default_planner = patch.default_planner;
  if (patch.default_effort !== undefined) next.default_effort = patch.default_effort;
  if (patch.default_permission_mode !== undefined) next.default_permission_mode = patch.default_permission_mode;
  try {
    localStorage.setItem(COMPOSER_PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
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
  const composerPrefsRef = useRef<ComposerPrefs>(loadCachedComposerPrefs());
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
  const [fileTree, setFileTree] = useState<FileTreeNode[]>([]);
  const [fileRoots, setFileRoots] = useState<FileRootTree[]>([]);
  const [openTabs, setOpenTabs] = useState<WorkbenchTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const activeTab = useMemo(() => openTabs.find((t) => t.id === activeTabId) || null, [openTabs, activeTabId]);
  const activeIsBihx = activeTab?.kind === 'bihx';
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
        activeIsBihx &&
        !(e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable],dialog')
      ) {
        e.preventDefault();
        if (!busy && (e.shiftKey ? history.redo : history.undo)) void restore(e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeIsBihx, busy, history, uiState.preview_open]);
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

  // Patch mode state + pasted reference images + inline @file refs
  const [llmStatus, setLlmStatus] = useState<PublicLLMStatus | null>(null);
  const [agentDraftPrompt, setAgentDraftPrompt] = useState<string | null>(null);
  const [pendingFileRef, setPendingFileRef] = useState<{ path: string; seq: number } | null>(null);
  const fileRefSeq = useRef(0);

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

  const persistComposerPrefs = useCallback((patch: ComposerPrefs) => {
    composerPrefsRef.current = saveCachedComposerPrefs(patch);
    const body: Record<string, unknown> = {};
    if (patch.default_planner !== undefined) body.default_planner = patch.default_planner;
    if (patch.default_effort !== undefined) body.default_effort = patch.default_effort;
    if (patch.default_permission_mode !== undefined) body.default_permission_mode = patch.default_permission_mode;
    if (Object.keys(body).length > 0) {
      void request('/api/settings/global', 'POST', body).catch(() => {
        // Keep localStorage preference mirror even if backend sync fails.
      });
    }
  }, []);

  const upsertWorkbenchTab = useCallback(
    (tab: WorkbenchTab, activate = true, revealPane = true) => {
      setOpenTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tab.id);
        if (idx >= 0) {
          const cur = prev[idx];
          if (cur.label === tab.label && cur.path === tab.path && cur.documentId === tab.documentId) return prev;
          const next = [...prev];
          next[idx] = { ...cur, ...tab };
          return next;
        }
        return [...prev, tab];
      });
      if (activate) setActiveTabId(tab.id);
      if (revealPane) {
        updateUiState({ preview_open: true, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
        setShowNav(false);
      }
    },
    [updateUiState],
  );

  const openBihxTab = useCallback(
    (doc: Pick<Board, 'document_id' | 'title' | 'path'>, activate = true, revealPane = true) => {
      const fallback = doc.path?.split(/[/\\]/).pop() || '看板';
      upsertWorkbenchTab(
        {
          id: `bihx:${doc.document_id}`,
          kind: 'bihx',
          documentId: doc.document_id,
          path: doc.path || undefined,
          label: doc.title || fallback,
        },
        activate,
        revealPane,
      );
    },
    [upsertWorkbenchTab],
  );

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
      const previousOverviewSeq = overviewSeq.current;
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
      const refreshAfterSelection = select && !navigating && previousOverviewSeq !== overviewSeq.current;
      if (enter || select) overviewSeq.current++;
      // Sync latest persisted global defaults when backend reports them.
      if (data.default_planner || data.default_effort) {
        const synced: ComposerPrefs = {};
        if (data.default_planner && !composerPrefsRef.current.default_planner)
          synced.default_planner = data.default_planner;
        if (data.default_effort && !composerPrefsRef.current.default_effort)
          synced.default_effort = data.default_effort;
        if (Object.keys(synced).length > 0) composerPrefsRef.current = saveCachedComposerPrefs(synced);
      }
      if (navigating) {
        draftSession.current = {};
        sid.current = session;
        setShowNav(false);
        setCanvas({ target: null, targetSubcard: null, selected: null, focus: false });
        setAgentDraftPrompt(null);
      }
      did.current = data.document_id || '';
      if (session === 'new') {
        const cached = composerPrefsRef.current;
        const resolvedPlanner = draftSession.current.planner ?? data.session.planner ?? cached.default_planner ?? '';
        const resolvedEffort =
          draftSession.current.effort ?? data.session.effort ?? cached.default_effort ?? 'default';
        const resolvedPermission =
          draftSession.current.permission_mode ??
          (data.permission_source === 'project'
            ? data.permission
            : (cached.default_permission_mode ?? data.permission));
        data.session = {
          ...data.session,
          ...draftSession.current,
          session_id: 'new',
          document_id: did.current,
          planner: resolvedPlanner,
          effort: resolvedEffort,
        };
        if (resolvedPermission) data.permission = resolvedPermission;
      }
      if (enter) {
        selectionSeq.current++;
        documentsSeq.current++;
        boardDialog(undefined);
        manageData(undefined);
        treeSeq.current++;
        currentPid.current = projectId;
        setSelectedProjectId(projectId);
        const initialDoc = data.document_id
          ? data.documents.find((d) => d.document_id === data.document_id)
          : undefined;
        if (initialDoc) {
          const initialTabId = `bihx:${initialDoc.document_id}`;
          setOpenTabs([
            {
              id: initialTabId,
              kind: 'bihx',
              documentId: initialDoc.document_id,
              path: initialDoc.path || undefined,
              label: initialDoc.title || initialDoc.path?.split(/[/\\]/).pop() || '看板',
            },
          ]);
          setActiveTabId(initialTabId);
        } else {
          setOpenTabs([]);
          setActiveTabId(null);
        }
        setDirtyFiles({});
        setFileTree([]);
        setFileRoots([]);
        setAgentDraftPrompt(null);
        setExportResult(null);
        updateUiState({ last_project_id: projectId });
      } else if (data.document_id) {
        const doc = data.documents.find((d) => d.document_id === data.document_id);
        if (doc) {
          const docTabId = `bihx:${doc.document_id}`;
          setOpenTabs((prev) => {
            const exists = prev.some((t) => t.id === docTabId);
            if (exists) {
              return prev.map((t) =>
                t.id === docTabId
                  ? {
                      ...t,
                      path: doc.path || undefined,
                      label: doc.title || doc.path?.split(/[/\\]/).pop() || '看板',
                    }
                  : t,
              );
            }
            if (select?.session || select?.document) {
              return [
                ...prev,
                {
                  id: docTabId,
                  kind: 'bihx',
                  documentId: doc.document_id,
                  path: doc.path || undefined,
                  label: doc.title || doc.path?.split(/[/\\]/).pop() || '看板',
                },
              ];
            }
            return prev;
          });
          // Switching sessions keeps any open text/file tab untouched; only switch active tab if user is already viewing a .bihx tab (or nothing).
          if (select?.session) {
            setActiveTabId((cur) => (!cur || cur.startsWith('bihx:') ? docTabId : cur));
          }
        }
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
      // A document selection invalidates reads of the previous board. Replay a
      // concurrent refresh on the selected board so we don't lose queue updates.
      if (refreshAfterSelection) {
        void loadProjectOverview(projectId, true, false, nav).catch((e) => showToast(String(e)));
      }
      return data;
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
          let loaded: ProjectOverviewResponse | undefined;
          if (id !== did.current) {
            if (!(await settleCanvas()) || !valid()) throw Error('请先处理未同步的看板修改。');
            if (session !== 'new') await request(`${path(pid)}/sessions/${session}`, 'PATCH', { document_id: id });
            loaded = await loadProjectOverview(pid, true, false, nav, false, { document: id });
            if (!valid() || !loaded) return;
            if (session === 'new') draftSession.current.document_id = id;
          }
          if (!valid()) return;
          if (reveal) {
            if (id) {
              const docs = loaded?.documents || overviewRef.current?.documents || [];
              const doc = docs.find((d) => d.document_id === id);
              openBihxTab(doc || { document_id: id, title: '看板', path: '' }, true, true);
            } else {
              updateUiState({ preview_open: false });
            }
          }
        });
      } catch (e) {
        if (valid()) showToast(String(e));
      }
    },
    [loadProjectOverview, enqueueWrite, showToast, updateUiState, openBihxTab],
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
      const loaded = await loadProjectOverview(pid, true, false, nav, false, {});
      if (loaded && did.current === id) {
        const doc = loaded.documents.find((d) => d.document_id === id);
        openBihxTab(doc || { document_id: id, title: '看板', path: '' }, true, true);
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
      const existing = new Set(
        (overviewRef.current?.documents || []).map((b) => (b.path || '').split(/[/\\]/).pop()?.toLowerCase()),
      );
      let fileName = '分析看板.bihx';
      let suffix = 2;
      while (existing.has(fileName.toLowerCase())) {
        fileName = `分析看板_${suffix++}.bihx`;
      }
      const d = await request<Board>(path(pid) + '/documents', 'POST', {
        title: fileName.replace(/\.bihx$/i, ''),
        path: fileName,
        datasets: [],
      });
      if (nav !== switching.current || pid !== currentPid.current || sid.current !== session || did.current)
        throw Error('会话或看板已切换，请重新选择。');
      await changeDocument(d.document_id, false);
      void loadFileTree(pid);
      if (did.current !== d.document_id) throw Error('无法绑定看板，请重新选择。');
      return d.document_id;
    };
    try {
      return await (creatingDraft.current = task());
    } finally {
      creatingDraft.current = null;
    }
  }, [changeDocument, loadFileTree]);
  const openBoard = useCallback(
    async (file?: string, inProject = false) => {
      if (!file && !getConnectionSync().isTauri) {
        setProjectAction('open-board');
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
          if (result.project_id !== pid) {
            void loadRecentWorkspaces();
            await openProjectDirect(result.project_id, 'new', result.document_id);
          }
          if (currentPid.current === result.project_id) {
            await changeDocument(result.document_id, true);
          }
        } catch (e) {
          if (!currentPid.current) setBootError(String(e));
          else showToast(String(e));
        }
      };
      if (!inProject && pid) guardSwitchWorkspace(run);
      else await run();
    },
    [changeDocument, openProjectDirect, guardSwitchWorkspace, loadRecentWorkspaces, showToast],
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
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.kind === 'bihx' && t.documentId === result.document_id
            ? { ...t, label: result.title || t.label, path: result.path || t.path }
            : t,
        ),
      );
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
  useLayoutEffect(() => {
    if (focus || settingsOpen || !uiState.preview_open || !activeIsBihx || !board) return;
    const save = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (e.repeat || e.isComposing || document.querySelector('dialog[open]')) return;
      void fileAction(e.shiftKey ? 'saveAs' : 'save');
    };
    window.addEventListener('keydown', save);
    return () => window.removeEventListener('keydown', save);
  }, [activeIsBihx, board, fileAction, uiState.preview_open, settingsOpen, focus]);
  const switchSession = async (session: string, document = '') => {
    const pid = currentPid.current;
    if (!pid || (sid.current === session && session !== 'new')) {
      setShowNav(false);
      return;
    }
    const nav = ++switching.current;
    try {
      await writes.current.catch(() => {});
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
      void switchSession(s || 'new', document);
    }
  };
  const patchSession = async (pid: string, s: string, patch: Partial<Session>) => {
    if (s === 'new') {
      draftSession.current = { ...draftSession.current, ...patch };
      setOverview((o) =>
        o?.project_id === pid && o.session.session_id === s
          ? {
              ...o,
              ...(patch.permission_mode ? { permission: patch.permission_mode, permission_source: 'session' } : {}),
              session: { ...o.session, ...patch },
            }
          : o,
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
                ...(o.session.session_id === s && value.permission_mode
                  ? { permission: value.permission_mode, permission_source: 'session' }
                  : {}),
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
    const globalPatch: ComposerPrefs = {};
    if (patch.planner !== undefined) globalPatch.default_planner = patch.planner;
    if (patch.effort !== undefined) globalPatch.default_effort = patch.effort;
    if (patch.permission_mode !== undefined && patch.permission_mode) {
      globalPatch.default_permission_mode = patch.permission_mode;
    }
    if (Object.keys(globalPatch).length > 0) persistComposerPrefs(globalPatch);
    try {
      await patchSession(selectedProjectId, s, patch);
    } catch (e) {
      showToast(String(e));
    }
  };
  const firstSend = async (promote: (sid: string) => void) => {
    const pid = currentPid.current,
      nav = switching.current;
    if (!pid || sid.current !== 'new') throw Error('当前会话已切换');
    const curOverview = overviewRef.current;
    const createPayload: Record<string, unknown> = {
      ...draftSession.current,
      document_id: did.current,
    };
    if (createPayload.planner === undefined && curOverview?.session.planner) {
      createPayload.planner = curOverview.session.planner;
    }
    if (createPayload.effort === undefined && curOverview?.session.effort) {
      createPayload.effort = curOverview.session.effort;
    }
    if (createPayload.permission_mode === undefined && curOverview?.permission) {
      createPayload.permission_mode = curOverview.permission;
    }
    const session = await trackSave(
      '新建会话',
      request<Session>(path(pid) + '/sessions', 'POST', createPayload),
    );
    if (nav !== switching.current || pid !== currentPid.current || sid.current !== 'new') throw Error('当前会话已切换');
    overviewSeq.current++;
    selectionSeq.current++;
    promote(session.session_id);
    sid.current = session.session_id;
    draftSession.current = {};
    setOverview((o) =>
      o?.project_id === pid
        ? {
            ...o,
            ...(session.permission_mode ? { permission: session.permission_mode, permission_source: 'session' } : {}),
            session,
          }
        : o,
    );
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
        const dirtyBihx = quit
          ? (curOv?.documents || []).filter((d) => d.dirty && d.path).map((d) => d.title)
          : [];
        if (quit && !running) parts.push('无法确认后台任务状态，退出可能中断正在运行的任务。');
        if (running?.length)
          parts.push(
            `后台任务（${running.length} 个）：${running.map((j) => j.project_title || j.project_id).join('、')}`,
          );
        if (unsaved.length) parts.push(`尚未保存的内容（${unsaved.length} 个）：${unsaved.join('、')}`);
        if (dirtyBihx.length)
          parts.push(`尚未保存到 .bihx 文件的看板修改：${dirtyBihx.join('、')}`);
        if (!parts.length) {
          void confirmAppExitNative(quit, files);
          return;
        }
        const onlyBihxNotice = !unsaved.length && !running?.length && !(quit && !running) && dirtyBihx.length > 0;
        setGuardDialog({
          title: quit ? '确认退出 BI Harness Studio？' : '关闭这个窗口？',
          body: onlyBihxNotice
            ? `提示：\n${parts.join('\n')}\n请先保存 .bihx 文件，或直接关闭。`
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
        if (ev.type === 'workspace_opened' || ev.type === 'project_removed') {
          void loadRecentWorkspaces();
          void loadProjects();
        }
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

  const openToolTab = (kind: 'explore' | 'memory') => {
    upsertWorkbenchTab(
      {
        id: kind,
        kind,
        label: kind === 'explore' ? '数据探查' : '记忆与口径',
      },
      true,
      true,
    );
  };
  const showPreview = (tab?: string | null) => {
    if (tab === 'explore' || tab === 'memory') {
      openToolTab(tab);
      return;
    }
    if (tab === 'bi') {
      if (board) {
        openBihxTab(board, true, true);
        return;
      }
      updateUiState({ preview_open: true, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
      setShowNav(false);
      return;
    }
    if (tab && openTabs.some((t) => t.id === tab)) {
      const target = openTabs.find((t) => t.id === tab)!;
      setActiveTabId(tab);
      if (target.kind === 'bihx' && target.documentId && target.documentId !== did.current) {
        void changeDocument(target.documentId, false);
      }
    } else if (!activeTabId && openTabs.length > 0) {
      setActiveTabId(openTabs[0].id);
    } else if (!activeTabId && board) {
      openBihxTab(board, true, true);
      return;
    }
    updateUiState({ preview_open: true, ...(window.innerWidth < 1130 ? { right_open: false } : {}) });
    setShowNav(false);
  };
  const explore = async () => {
    try {
      await ensureDraft();
      openToolTab('explore');
    } catch (e) {
      showToast(String(e));
    }
  };
  // Smart File Opening (routes .bihx, .duckdb, .html, data & text files into unified workbench tabs)
  const handleOpenFileNode = (node: FileTreeNode) => {
    const ext = (node.ext || `.${node.name.split('.').pop() || ''}`).toLowerCase();
    if (node.kind === 'bihx' || ext === '.bihx') {
      void openBoard(node.path, true);
      return;
    }
    let tabKind: WorkbenchTab['kind'] = 'code';
    if (node.kind === 'data') tabKind = 'data';
    else if (node.kind === 'image' || /\.(png|jpe?g|webp|gif|svg|pdf)$/i.test(node.name)) tabKind = 'preview';
    else if (node.kind === 'db' || ext === '.duckdb' || ext === '.db' || ext === '.sqlite' || ext === '.sqlite3') tabKind = 'db';
    else if (node.kind === 'html' || ext === '.html' || ext === '.htm') tabKind = 'html';

    const tabId = `${tabKind}:${node.path}`;
    upsertWorkbenchTab({ id: tabId, kind: tabKind, path: node.path, label: node.name, size: node.size }, true, true);
  };

  const handleCreateNewFile = async (relPath: string) => {
    if (!selectedProjectId) return;
    const clean = relPath.replace(/^\/+/, '');
    const ext = clean.split('.').pop()?.toLowerCase() || '';
    const starter =
      ext === 'sql'
        ? '-- 使用 DuckDB 查询当前看板或本地文件（Ctrl/⌘ + Enter 运行，Ctrl/⌘ + S 保存）\nSELECT table_name FROM information_schema.tables ORDER BY table_name;\n'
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
      upsertWorkbenchTab({ id: tabId, kind: 'code', path: clean, label: clean.split('/').pop() || clean }, true, true);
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
    const base = suggestedName.replace(/\.sql$/i,'');
    let label = suggestedName;
    let suffix = 2;
    while (openTabs.some(t => t.path === 'scripts/' + label)) label = base + '_' + suffix++ + '.sql';
    const filePath = 'scripts/' + label;
    const tabId = 'code:' + filePath;
    upsertWorkbenchTab(
      { id: tabId, kind: 'code', path: filePath, label, draftContent: sql, isNewUnsaved: true, filePreview },
      true,
      true,
    );
  };

  const handleDirtyChange = useCallback((filePath: string, isDirty: boolean) => {
    if (dirtyFilesRef.current[filePath] === isDirty) return;
    dirtyFilesRef.current = { ...dirtyFilesRef.current, [filePath]: isDirty };
    setDirtyFiles((prev) => (prev[filePath] === isDirty ? prev : { ...prev, [filePath]: isDirty }));
  }, []);

  const closeTabConfirmed = (tab: WorkbenchTab) => {
    if (tab.path) {
      setDirtyFiles((prev) => {
        const next = { ...prev };
        delete next[tab.path!];
        return next;
      });
    }
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tab.id);
      const next = prev.filter((t) => t.id !== tab.id);
      if (activeTabId === tab.id) {
        const fallback = next[Math.max(0, idx - 1)] || next[0] || null;
        setActiveTabId(fallback ? fallback.id : null);
        if (!fallback) {
          setCanvas({ focus: false });
          updateUiState({ preview_open: false });
        } else if (fallback.kind === 'bihx' && fallback.documentId && fallback.documentId !== did.current) {
          void changeDocument(fallback.documentId, false);
        }
      }
      return next;
    });
  };

  const handleCloseWorkbenchTab = (tab: WorkbenchTab) => {
    if (tab.kind === 'code' && tab.path && dirtyFiles[tab.path]) {
      setGuardDialog({
        title: '文件尚未保存',
        body: `「${tab.path}」存在未保存的修改。确认放弃修改并关闭标签页吗？`,
        confirmLabel: '放弃修改并关闭',
        onConfirm: () => {
          setGuardDialog(null);
          closeTabConfirmed(tab);
        },
      });
      return;
    }
    if (tab.kind === 'bihx' && tab.documentId) {
      const doc = overview?.documents.find((d) => d.document_id === tab.documentId);
      if (doc?.dirty) {
        setGuardDialog({
          title: '看板修改尚未保存到 .bihx',
          body: `「${tab.label}」有未写回 .bihx 文件的更改。确认关闭标签页吗？`,
          confirmLabel: '仍要关闭',
          onConfirm: () => {
            setGuardDialog(null);
            closeTabConfirmed(tab);
          },
        });
        return;
      }
    }
    closeTabConfirmed(tab);
  };

  const handleCloseOtherTabs = () => {
    setOpenTabs((prev) => prev.filter((t) => t.id === activeTabId || (t.path && dirtyFiles[t.path])));
  };

  const handleCloseAllTabs = () => {
    const hasDirty = openTabs.some((t) => t.path && dirtyFiles[t.path]);
    const finish = () => {
      setOpenTabs([]);
      setActiveTabId(null);
      setDirtyFiles((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([key]) => !openTabs.some((t) => t.path === key))),
      );
      setCanvas({ focus: false });
      updateUiState({ preview_open: false });
    };
    if (hasDirty) {
      setGuardDialog({
        title: '关闭全部标签页',
        body: '部分打开的代码文件尚未保存，确认放弃修改并关闭全部标签页吗？',
        confirmLabel: '全部关闭',
        onConfirm: () => {
          setGuardDialog(null);
          finish();
        },
      });
      return;
    }
    finish();
  };

  const handleReferenceFile = useCallback(
    (filePath: string) => {
      setPendingFileRef({ path: filePath, seq: ++fileRefSeq.current });
      if (window.innerWidth < 810) updateUiState({ preview_open: false, right_open: false });
    },
    [updateUiState],
  );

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
    focusMarkdownComposer();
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
      if (unlockPhase2 && board) {
        openBihxTab(board, true, true);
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
  const currentMode: Mode = overview?.session.permission_mode || overview?.permission || 'strict';
  const navProjects = useMemo(() => {
    const list = new Map<string, NavProject>();
    for (const w of recentWorkspaces)
      if (w.exists !== false) list.set(w.folder_id, { id: w.folder_id, title: w.name, folder: w.path });
    for (const p of projects) if (!list.has(p.project_id)) list.set(p.project_id, { id: p.project_id, title: p.title });
    if (overview)
      list.set(overview.project_id, {
        id: overview.project_id,
        title: overview.state.title || overview.project_id,
        folder: overview.folder_path,
      });
    return Array.from(list.values());
  }, [projects, recentWorkspaces, overview?.project_id, overview?.state.title, overview?.folder_path]);
  const handleRemoveProject = useCallback(
    (project: NavProject) => {
      setGuardDialog({
        title: '从侧边栏移除项目？',
        body: `确认从左侧项目列表中移除「${project.title}」吗？\n\n仅移除侧边栏记录，不会删除您电脑上的本地文件夹及任何文件。`,
        confirmLabel: '移除项目',
        onConfirm: () => {
          setGuardDialog(null);
          void (async () => {
            try {
              await request(`/api/projects/${encodeURIComponent(project.id)}`, 'DELETE');
              const remaining = navProjects.filter((p) => p.id !== project.id);
              setRecentWorkspaces((prev) => prev.filter((w) => w.folder_id !== project.id));
              setProjects((prev) => prev.filter((p) => p.project_id !== project.id));
              showToast(`已从侧边栏移除「${project.title}」（本地文件未受影响）`);
              if (currentPid.current === project.id) {
                if (remaining.length > 0) {
                  await openProjectDirect(remaining[0].id);
                } else {
                  currentPid.current = null;
                  did.current = '';
                  sid.current = 'new';
                  setSelectedProjectId(null);
                  setOverview(null);
                  setOpenTabs([]);
                  setActiveTabId(null);
                  setFileTree([]);
                  setFileRoots([]);
                  setBootError('');
                }
              }
              void loadRecentWorkspaces();
              void loadProjects();
            } catch (e) {
              showToast(`移除失败：${String(e)}`);
            }
          })();
        },
      });
    },
    [navProjects, openProjectDirect, loadRecentWorkspaces, loadProjects, showToast],
  );
  const navActions = {
    projects: navProjects,
    current: selectedProjectId || '',
    onManage: () => setProjectAction('manage'),
    onNewProject: () => guardSwitchWorkspace(() => setProjectAction('create')),
    onOpenFolder: () => void handleTriggerOpenFolder(),
    onRemoveProject: handleRemoveProject,
    select: selectSession,
  };
  const settings = () => {
    setSettingsSection('layout');
    setSettingsOpen(true);
  };
  const newBoard = () => boardDialog('create');
  const pickBoard = () => void openBoard(undefined, true);
  const rightPanel =
    uiState.right_panel === 'agent' || uiState.right_panel === 'patch' ? 'files' : uiState.right_panel;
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
  const activeFilePath = activeTab?.path || null;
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
    ['files', '文件', IconFolder],
    ['boards', '项目看板', IconLayoutGrid],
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
      {focus && preview && !settingsOpen && activeIsBihx && (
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
            visible={left}
            activePanel={right ? rightPanel : undefined}
            onPanel={(key) => {
              if (right && rightPanel === key) updateUiState({ right_open: false });
              else showPanel(key);
            }}
            onClose={toggleNav}
          />
        </aside>
        {left && !compact && split('left', '拖动调节项目栏宽度')}
        {!selectedProjectId || !overview ? (
          <div className="hs-loading">
            {bootError ? (
              <div role="alert">
                <h3>无法打开项目</h3>
                <p>{bootError}</p>
                <button className="cdx-btn" onClick={() => void bootstrap()}>
                  重试
                </button>
                <Button preset="secondary" onClick={navActions.onOpenFolder}>
                  打开文件夹
                </Button>
                <Button preset="secondary" onClick={navActions.onManage}>
                  更改默认项目
                </Button>
              </div>
            ) : !opening ? (
              <div className="hs-blank">
                <IconFolder size={28} />
                <h3>尚未打开项目</h3>
                <p>选择一个本地项目文件夹，或新建项目开始分析与制作看板。</p>
                <div>
                  <Button preset="primary" onClick={navActions.onOpenFolder}>
                    打开文件夹
                  </Button>
                  <Button preset="secondary" onClick={navActions.onNewProject}>
                    新建项目
                  </Button>
                </div>
              </div>
            ) : null}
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
                <svg className="hs-chat-symbol" aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                  <path d="M21 11.5a9 9 0 0 1-12.5 8.3L3 21l1.3-5.2A9 9 0 1 1 21 11.5Z" />
                </svg>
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
                  className="hs-icon hs-tool-toggle"
                  aria-pressed={preview}
                  aria-label={preview ? '收起预览' : '展开预览'}
                  title={preview ? '收起预览' : '展开预览'}
                  onClick={() => (preview ? hidePreview() : showPreview(activeTabId))}
                >
                  <IconLayoutGrid size={17} />
                  <span>预览</span>
                </button>
                <button
                  className="hs-icon hs-tool-toggle"
                  aria-label={right ? '收起资源栏' : '展开资源栏'}
                  title={right ? '收起资源栏' : '展开资源栏'}
                  aria-pressed={right}
                  onClick={() => updateUiState({ right_open: !right })}
                >
                  <IconPanelRight size={17} />
                  <span>资源</span>
                </button>
                <Dropdown title="更多操作" className="hs-icon" label={<IconMore size={18} />}>
                  <button onClick={newBoard}>
                    <IconPlus />
                    新建看板
                  </button>
                  <button onClick={pickBoard}>
                    <IconFolder />
                    打开 .bihx…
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
                  <button onClick={() => openToolTab('memory')}>
                    <IconBrain />
                    记忆与口径
                  </button>
                  <button onClick={() => showPanel('proposals')}>共享审批 · {pendingProposals.length}</button>
                  <button onClick={() => showPanel('catalog')}>主题与组件库</button>
                  <button onClick={navActions.onManage}>管理项目目录</button>
                  {overview.folder_path && (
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
                  key={selectedProjectId}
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
                  onRevealPreview={preview && activeIsBihx ? undefined : () => showPreview('bi')}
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
                    overview.session.permission_mode || overview.permission_source === 'session'
                      ? '会话'
                      : overview.permission_source === 'project'
                        ? '项目'
                        : '全局'
                  }
                  onProjectMode={(mode) => {
                    if (overview.session.session_id === 'new') {
                      draftSession.current = { ...draftSession.current, permission_mode: undefined };
                    } else if (overview.session.permission_mode) {
                      void patchSession(overview.project_id, overview.session.session_id, {
                        permission_mode: null as unknown as Mode,
                      });
                    }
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
                  pendingFileRef={pendingFileRef}
                  onConsumeFileRef={() => setPendingFileRef(null)}
                  onChangePermissionMode={(mode) => {
                    void editSession(overview.session.session_id, { permission_mode: mode });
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
              aria-label="工作区"
              hidden={!preview}
              style={{ width: previewWidth }}
            >
              {(!focus || !activeIsBihx) && (
                <header className="hs-pane-head hs-preview-head">
                  <div className="hs-unified-tabs" role="tablist" aria-label="已打开的标签页">
                    {openTabs.length === 0 ? (
                      <span className="hs-tabs-empty">工作区</span>
                    ) : (
                      openTabs.map((t) => {
                        const selected = activeTabId === t.id;
                        const isDirty =
                          t.kind === 'bihx'
                            ? Boolean(overview.documents.find((d) => d.document_id === t.documentId)?.dirty)
                            : Boolean(t.path && dirtyFiles[t.path]);
                        const TabIcon =
                          t.kind === 'bihx'
                            ? IconLayoutGrid
                            : t.kind === 'explore' || t.kind === 'db'
                              ? IconDatabase
                              : t.kind === 'memory'
                                ? IconBrain
                                : IconFile;
                        return (
                          <div
                            key={t.id}
                            className={`hs-utab ${t.kind === 'bihx' ? 'is-bihx' : ''}`}
                            data-selected={selected}
                          >
                            <button
                              type="button"
                              role="tab"
                              aria-selected={selected}
                              title={t.path || t.label}
                              onClick={() => showPreview(t.id)}
                            >
                              <TabIcon size={13} />
                              <span className="hs-utab-label">{t.label}</span>
                              {isDirty && <span className="hs-utab-dirty" aria-label="未保存">•</span>}
                            </button>
                            <button
                              type="button"
                              className="hs-utab-close"
                              title={`关闭 ${t.label}`}
                              aria-label={`关闭 ${t.label}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCloseWorkbenchTab(t);
                              }}
                            >
                              <IconClose size={11} />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                  <div className="hs-preview-actions">
                    {activeIsBihx && canvasPage && (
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
                    <Dropdown title="工作区操作" className="hs-icon" label={<IconMore />}>
                      {activeIsBihx && board && (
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
                          {canvasPage && <button onClick={openExport}>导出 HTML</button>}
                          <button onClick={() => void changeDocument('')}>解除看板绑定</button>
                        </>
                      )}
                      <button onClick={newBoard}>新建看板 (.bihx)</button>
                      <button onClick={pickBoard}>打开 .bihx…</button>
                      <button onClick={() => void explore()}>数据探查</button>
                      <button onClick={() => openToolTab('memory')}>记忆与口径</button>
                      <button onClick={() => showPanel('files')}>展开文件树</button>
                      {openTabs.length > 0 && (
                        <>
                          <button onClick={handleCloseOtherTabs}>关闭其他已保存标签</button>
                          <button onClick={handleCloseAllTabs}>关闭全部标签</button>
                        </>
                      )}
                    </Dropdown>
                    {activeIsBihx && canvasPage && overview.document_id && (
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
                      title={focus ? '退出全屏 · Esc' : activeIsBihx ? '原始看板 · Esc 退出' : '全屏预览'}
                      onClick={() => setCanvas({ focus: !focus, selected: null, editing: false })}
                    >
                      <Glyph name={focus ? 'restore' : 'expand'} />
                    </button>
                    <button className="hs-icon" title="关闭工作区" onClick={hidePreview}>
                      <IconClose size={18} />
                    </button>
                  </div>
                </header>
              )}
              <main className="cdx-center-scroll">
                {openTabs.length === 0 && (
                  <BlankBoard create={newBoard} open={pickBoard} files={() => showPanel('files')} />
                )}

                {activeTab?.kind === 'explore' && (
                  <div role="tabpanel" aria-label="数据探查">
                    <Suspense fallback={<div className="st-empty" role="status">正在加载数据探查…</div>}>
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
                    </Suspense>
                  </div>
                )}

                {activeIsBihx && (
                  <div role="tabpanel" aria-label="看板预览">
                    {preview && !settingsOpen && <PreviewBridge />}
                    {overview.patch_lock && !focus && (
                      <div className="st-lock">
                        旧版编辑锁 · {overview.patch_lock.target_widget_id}
                        {!runningGlobalJobs.some((j) => j.project_id === selectedProjectId) && (
                          <Button preset="secondary" onClick={() => void handleReleasePatch()}>
                            解除旧版编辑锁
                          </Button>
                        )}
                      </div>
                    )}
                    {canvasPage ? (
                      <Suspense fallback={<div className="st-empty" role="status">正在加载看板…</div>}>
                        <BoardPreview
                          visible={preview && !settingsOpen}
                          key={overview.document_id}
                          inspect={inspect}
                          reference={reference}
                          catalog={() => showPanel('catalog')}
                          tree={overview.metric_tree}
                          custom={customComponentsMap}
                          lock={overview.patch_lock?.target_widget_id}
                        />
                      </Suspense>
                    ) : (
                      <BlankBoard create={newBoard} open={pickBoard} files={() => showPanel('files')} />
                    )}
                  </div>
                )}

                {overview.memory && openTabs.some((t) => t.kind === 'memory') && (
                  <div role="tabpanel" hidden={activeTab?.kind !== 'memory'} aria-label="记忆与口径">
                    <Suspense fallback={<div className="st-empty" role="status">正在加载记忆与口径…</div>}>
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
                    </Suspense>
                  </div>
                )}

                {openTabs.map((tab) => {
                  if (tab.kind === 'bihx' || tab.kind === 'explore' || tab.kind === 'memory' || !tab.path) return null;
                  if (tab.kind !== 'code' && activeTabId !== tab.id) return null;
                  if (tab.kind === 'preview') {
                    return <LocalPreview key={tab.id} projectId={overview.project_id} filePath={tab.path} size={tab.size} />;
                  }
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
                            setOpenTabs((prev) =>
                              prev.map((x) => (x.id === tab.id ? { ...x, isNewUnsaved: false, path: savedPath } : x)),
                            );
                            void loadFileTree(overview.project_id);
                          }}
                          onPinnedExploreCard={() => void loadProjectOverview(overview.project_id, true, false)}
                          onRelationsMutated={() => {
                            refreshViews();
                            void loadProjectOverview(overview.project_id, true, false);
                          }}
                          onReferenceFile={handleReferenceFile}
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
                      {rightPanel === key && <span>{label}</span>}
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
                    activeFilePath={activeFilePath}
                    onRefreshTree={() => {
                      void loadFileTree(selectedProjectId);
                      void loadProjectOverview(selectedProjectId);
                    }}
                    onOpenFile={handleOpenFileNode}
                    onCreateNewFile={handleCreateNewFile}
                    onCreateNewFolder={handleCreateNewFolder}
                    onAddExtraDir={handleAddExtraDir}
                    onNewBoard={newBoard}
                    onOpenBoard={pickBoard}
                    onReferenceFile={handleReferenceFile}
                    onError={showToast}
                  />
                )}
                {rightPanel === 'boards' && (
                  <BoardPanel
                    boards={overview.documents}
                    current={board}
                    change={(id) => void changeDocument(id)}
                    create={newBoard}
                    open={pickBoard}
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
                  <Suspense fallback={<div className="st-empty" role="status">正在加载属性…</div>}>
                    <WidgetInspector
                      key={overview.document_id}
                      componentIds={Object.keys(customComponentsMap)}
                      reference={reference}
                      relations={overview.relations.map((r) => r.name)}
                    />
                  </Suspense>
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
                      focusMarkdownComposer();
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
          onRemoveProject={
            overview
              ? () =>
                  handleRemoveProject({
                    id: overview.project_id,
                    title: overview.state.title || overview.project_id,
                    folder: overview.folder_path,
                  })
              : undefined
          }
        />
      )}
      {board && externalBoard === board.document_id && selectedProjectId && (
        <Suspense fallback={<div className="st-empty" role="status">正在加载外部数据…</div>}>
          <ExternalDataDialog
            pid={selectedProjectId}
            board={board}
            close={() => manageData(undefined)}
            onUpdated={() => void loadProjectOverview(selectedProjectId)}
          />
        </Suspense>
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
            if (dialog === 'create') {
              void loadFileTree(selectedProjectId);
              void changeDocument(result.document_id, true);
            } else recordDocument(selectedProjectId, result, true);
          }}
        />
      )}
      {settingsOpen && (
        <Suspense fallback={<div className="st-empty" role="status">正在加载设置…</div>}>
          <UnifiedSettingsModal
            open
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
        </Suspense>
      )}

      {/* BI Stage Materialize & Gate Wizard Modal */}
      <NativeDialog
        open={materializeModalOpen}
        title={board ? '导入数据到当前看板' : 'BI 阶段物理建表 & 口径确认向导'}
        busy={matBusy}
        onClose={() => setMaterializeModalOpen(false)}
        footer={
          <>
            <Button type="button" preset="secondary" onClick={() => setMaterializeModalOpen(false)}>
              取消
            </Button>
            <Button
              type="button"
              preset="secondary"
              disabled={matBusy || !matRows.some((row) => row.checked)}
              onClick={() => void handleExecuteMaterialize(false)}
            >
              {matBusy ? '正在处理…' : board ? '导入看板' : '仅建表'}
            </Button>
            {!board && (
              <Button
                type="button"
                preset="primary"
                disabled={matBusy}
                onClick={() => void handleExecuteMaterialize(true)}
              >
                {matBusy ? '建表中...' : '物理建表并解锁 BI'}
              </Button>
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
                  wrapLabel={false}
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
            <Button type="button" preset="secondary" onClick={() => setExportModalOpen(false)}>
              关闭
            </Button>
            <Button
              type="button"
              preset="primary"
              disabled={exportBusy}
              onClick={() => void handleExport()}
            >
              {exportBusy ? '打包中...' : '立即导出'}
            </Button>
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
            wrapLabel={false}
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
                      wrapLabel={false}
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
                          <Button
                            preset="secondary"
                            onClick={() =>
                              void request(path(selectedProjectId) + '/files/reveal', 'POST', {
                                path: relativePath,
                              }).catch((e) => setExportResult({ error: true, message: String(e) }))
                            }
                          >
                            在文件管理器中显示
                          </Button>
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
            <Button type="button" preset="secondary" onClick={() => setGuardDialog(null)}>
              取消
            </Button>
            <Button type="button" preset="primary" onClick={() => guardDialog?.onConfirm()}>
              {guardDialog?.confirmLabel || '确认'}
            </Button>
          </>
        }
      >
        <div style={{ fontSize: '13px', lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>{guardDialog?.body}</div>
      </NativeDialog>
    </div>
  );
}
