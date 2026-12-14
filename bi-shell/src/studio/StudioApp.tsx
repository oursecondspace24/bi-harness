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
  SessionList,
  models,
  type Board,
  type Mode,
  type Provider,
  type Session,
  type HarnessOverview,
} from './Harness';
import { StudioHome } from './StudioHome';
import { StudioCanvas } from './StudioCanvas';
import { WidgetInspector } from './WidgetInspector';
import {
  checkDisk,
  clearCanvas,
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
  confirmAction,
  confirmAppExitNative,
  reportDirty,
  unwatchFolders,
  getConnectionSync,
  openFolderDialogNative,
  openFolderInNewWindow,
  startNativeFolderWatch,
  subscribeNativeEvents,
} from '../platform/bridge';
import {
  IconClose,
  IconCode,
  IconDatabase,
  IconFile,
  IconGlobe,
  IconMore,
  IconPanelRight,
  IconSettings,
  IconSparkles,
  IconTable,
} from '../components/Icons';
import { CatalogSidePanel } from './CatalogSidePanel';
import { DataFilePreviewTab } from './DataFilePreviewTab';
import { ExploreWorkbench } from './ExploreWorkbench';
import { FolderPickerModal } from './FolderPickerModal';
import {
  LeftSidebar,
  type DataDocSummary,
  type FileRootTree,
  type FileTreeNode,
  type RecentWorkspaceEntry,
} from './LeftSidebar';
import { MemoryWorkspace } from './MemoryWorkspace';
import { NativeDialog } from './NativeDialog';
import { NewWorkspaceModal } from './NewWorkspaceModal';
import { SmartFilePreviewTab } from './SmartFilePreviewTab';
import { StreamingChatPanel } from './StreamingChatPanel';
import { UnifiedSettingsModal } from './UnifiedSettingsModal';

const CodeEditorTab = lazy(() => import('./CodeEditorTab').then((m) => ({ default: m.CodeEditorTab })));

interface OpenDynamicTab {
  id: string;
  kind: 'data' | 'code' | 'db' | 'html';
  path: string;
  label: string;
  draftContent?: string;
  isNewUnsaved?: boolean;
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
  chat_history: Array<{
    role: string;
    kind?: string;
    content: string;
    command_mode?: string;
    image_ids?: string[];
    tool_calls?: Array<{ tool: string; error?: boolean; result_preview?: string }>;
    at?: string;
  }>;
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
  left_width: 268,
  right_panel: 'agent',
  right_open: true,
  right_width: 420,
  last_project_id: '',
};

const UI_STATE_STORAGE_KEY = 'bih_studio_2_layout';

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
  const sid = useRef('default'),
    did = useRef('');
  const [dialog, boardDialog] = useState<'create' | Board>();
  const [documentAction, setDocumentAction] = useState<'save' | 'refresh'>();
  const [providerList, providers] = useState<Provider[]>([]);
  const [temporary, setTemporary] = useState<Record<string, Mode | undefined>>({});
  const [workspaceTab, setWorkspaceTab] = useState<'explore' | 'bi' | 'memory'>('explore');
  const currentPid = useRef<string | null>(null);
  const switching = useRef(0),
    overviewSeq = useRef(0),
    selectionSeq = useRef(0),
    documentsSeq = useRef(0),
    treeSeq = useRef(0),
    started = useRef(false);
  const [opening, setOpening] = useState(false);
  const [width, setWidth] = useState(window.innerWidth);
  const [menu, setMenu] = useState(false);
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

  // Project and file tree state
  const [recentWorkspaces, setRecentWorkspaces] = useState<RecentWorkspaceEntry[]>([]);
  const [fileTree, setFileTree] = useState<FileTreeNode[]>([]);
  const [fileRoots, setFileRoots] = useState<FileRootTree[]>([]);
  const [dynamicTabs, setDynamicTabs] = useState<OpenDynamicTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('explore');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenu(false);
        if (!document.querySelector('dialog[open]')) setCanvas({ focus: false });
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'z' &&
        activeTabId === 'bi' &&
        !(e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable],dialog')
      ) {
        e.preventDefault();
        if (!busy && (e.shiftKey ? history.redo : history.undo)) void restore(e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeTabId, busy, history]);
  const [dirtyFiles, setDirtyFiles] = useState<Record<string, boolean>>({});
  const [tabMenuOpen, setTabMenuOpen] = useState(false);

  // Background jobs across all projects
  const [allJobs, setAllJobs] = useState<AgentJobSummary[]>([]);
  const [bgToast, setBgToast] = useState<string | null>(null);

  // Modals & Guard Dialogs
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [newWsModalOpen, setNewWsModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<'llm' | 'general' | 'skills_mcp'>('llm');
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
  const [exportResult, setExportResult] = useState<Record<string, unknown> | null>(null);
  const [exportBusy, setExportBusy] = useState(false);

  // Keep refs for event listeners (Tauri close guard / drag resize)
  const dirtyFilesRef = useRef(dirtyFiles);
  dirtyFilesRef.current = dirtyFiles;
  const allJobsRef = useRef(allJobs);
  allJobsRef.current = allJobs;

  const updateUiState = useCallback((patch: Partial<UIStateConfig>) => {
    setUiState((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore quota errors
      }
      if (uiSaveTimerRef.current) window.clearTimeout(uiSaveTimerRef.current);
      uiSaveTimerRef.current = window.setTimeout(() => {
        void request('/api/ui-state', 'POST', next).catch(() => setBgToast('布局已在本机应用，但未能同步到项目设置。'));
      }, 220);
      return next;
    });
  }, []);

  const showToast = useCallback((msg: string) => {
    setBgToast(msg);
    window.setTimeout(() => setBgToast((cur) => (cur === msg ? null : cur)), 4200);
  }, []);

  // Load persisted UI state from backend ~/.bi-harness/ui_state.json on startup
  useEffect(() => {
    void (async () => {
      try {
        const r = await apiFetch('/api/ui-state');
        if (r.ok) {
          const d = await r.json();
          if (d.ui_state) {
            setUiState((prev) => {
              const merged = { ...prev, ...d.ui_state };
              if (merged.right_panel === 'patch' || merged.right_panel === 'properties') merged.right_panel = 'agent';
              try {
                localStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(merged));
              } catch {
                // ignore
              }
              return merged;
            });
          }
        }
      } catch {
        // ignore
      }
    })();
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

  const loadLlmStatus = useCallback(async () => {
    try {
      const r = await apiFetch('/api/llm/config');
      if (r.ok) setLlmStatus(await r.json());
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    let current = true;
    if (!settingsOpen)
      void request<{ providers: Provider[] }>('/api/llm/providers')
        .then((d) => {
          if (current) providers(d.providers);
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [settingsOpen, llmStatus]);
  const quickModelOptions = useMemo(() => {
    if (providerList.length) return models(providerList);
    const seen = new Set<string>();
    const list: Array<{ id: string; label: string }> = [];
    const add = (id: string, label?: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      list.push({ id, label: label || id });
    };
    if (llmStatus?.model) add(llmStatus.model);
    for (const m of llmStatus?.claude_code.models || []) add(m.id, m.label);
    for (const cm of llmStatus?.manual.custom_models || []) add(cm, `${cm} (自定义)`);
    return list;
  }, [llmStatus, providerList]);

  const loadRecentWorkspaces = useCallback(async () => {
    try {
      const r = await apiFetch('/api/workspaces/recent');
      if (r.ok) setRecentWorkspaces((await r.json()).workspaces || []);
    } catch {
      // ignore
    }
  }, []);

  const loadFileTree = useCallback(async (projectId: string) => {
    if (projectId !== currentPid.current) return;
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
      const target = select?.document ?? (enter ? '' : did.current),
        session = select?.session ?? (enter ? 'default' : sid.current);
      const data = await request<ProjectOverviewResponse>(`${path(projectId, target)}/overview?session_id=${session}`);
      if (
        nav !== switching.current ||
        (!enter && (projectId !== currentPid.current || seq !== (select ? selectionSeq.current : overviewSeq.current)))
      )
        return;
      if (enter || select) {
        overviewSeq.current++;
        sid.current = session;
        did.current = target;
      }
      if (enter) {
        selectionSeq.current++;
        documentsSeq.current++;
        boardDialog(undefined);
        treeSeq.current++;
        currentPid.current = projectId;
        setSelectedProjectId(projectId);
        setDynamicTabs([]);
        setDirtyFiles({});
        setFileTree([]);
        setFileRoots([]);
        setAgentDraftPrompt(null);
        setExportResult(null);
        const tab = data.state.phase === 'phase_2_modeling' && data.page ? 'bi' : 'explore';
        setWorkspaceTab(tab);
        setActiveTabId('chat');
        updateUiState({ last_project_id: projectId, right_panel: 'agent', left_open: true, left_panel: 'files' });
        void loadFileTree(projectId);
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
    [loadFileTree, updateUiState, showToast],
  );
  const enterWorkspace = useCallback(
    async (resolve: () => Promise<string>, session?: string) => {
      const nav = ++switching.current;
      setOpening(true);
      try {
        const pid = await resolve();
        if (nav === switching.current) await loadProjectOverview(pid, false, true, nav, false, { session });
      } catch (e) {
        if (nav === switching.current) showToast(`打开失败：${String(e)}`);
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
      const currentRunningJob = selectedProjectId
        ? allJobsRef.current.find(
            (j) =>
              j.project_id === selectedProjectId &&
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
    [selectedProjectId, showToast],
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
    (pid: string, session?: string) => enterWorkspace(async () => pid, session),
    [enterWorkspace],
  );

  const openProject = useCallback(
    (pid: string) => {
      if (pid === selectedProjectId) return;
      guardSwitchWorkspace(() => openProjectDirect(pid));
    },
    [selectedProjectId, guardSwitchWorkspace, openProjectDirect],
  );

  const handleTriggerOpenFolder = useCallback(async () => {
    const res = await openFolderDialogNative();
    if (res === '__WEB_PICKER__') {
      setFolderPickerOpen(true);
    } else if (typeof res === 'string') {
      guardSwitchWorkspace(() => openLocalFolder(res, false));
    }
  }, [guardSwitchWorkspace, openLocalFolder]);

  useEffect(() => {
    if (activeTabId !== 'chat' && width - uiState.right_width - uiState.left_width < 660) {
      updateUiState({ left_open: false });
    }
  }, [activeTabId]);
  const changeDocument = useCallback(
    async (id: string) => {
      const pid = currentPid.current;
      if (!pid) return;
      try {
        if (id === did.current) selectionSeq.current++;
        else if (!(await loadProjectOverview(pid, true, false, switching.current, false, { document: id }))) return;
        setActiveTabId('bi');
        setWorkspaceTab('bi');
        updateUiState({
          right_panel: 'agent',
          right_open: true,
          ...(window.innerWidth < 1360 ? { left_open: false } : {}),
        });
      } catch (e) {
        if (pid === currentPid.current) showToast(String(e));
      }
    },
    [loadProjectOverview, updateUiState, showToast],
  );
  const openBoard = useCallback(
    async (file?: string, inProject = false) => {
      try {
        if (!file) {
          if (getConnectionSync().isTauri) {
            const { open } = await import('@tauri-apps/plugin-dialog');
            file =
              (await open({ multiple: false, filters: [{ name: 'BI Harness', extensions: ['bihx'] }] })) || undefined;
          } else file = window.prompt('本地 .bihx 文件路径') || undefined;
        }
        if (!file) return;
        const result = await request<{ project_id: string; document_id: string }>('/api/documents/open', 'POST', {
          path: file,
          project_id: inProject ? currentPid.current : undefined,
        });
        if (result.project_id !== currentPid.current) await openProjectDirect(result.project_id);
        if (currentPid.current === result.project_id) await changeDocument(result.document_id);
      } catch (e) {
        showToast(String(e));
      }
    },
    [changeDocument, openProjectDirect, showToast],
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
      try {
        if (!(await settleCanvas()) || !visible()) return;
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
      } catch (e) {
        if (visible()) showToast(String(e));
      } finally {
        setDocumentAction(undefined);
      }
    },
    [selectedProjectId, board, documentAction, dialog, readDocuments, recordDocument, showToast],
  );
  useEffect(() => {
    if (activeTabId !== 'bi' || !board) return;
    const save = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (e.repeat || e.isComposing || document.querySelector('dialog[open]')) return;
      void fileAction(e.shiftKey ? 'saveAs' : 'save');
    };
    window.addEventListener('keydown', save);
    return () => window.removeEventListener('keydown', save);
  }, [activeTabId, board, fileAction]);
  const switchSession = async (s: string) => {
    const pid = currentPid.current;
    if (!pid) return;
    try {
      if (!(await loadProjectOverview(pid, true, false, switching.current, false, { session: s }))) return;
      setCanvas({ target: null, selected: null, focus: false });
      setAgentDraftPrompt(null);
      setActiveTabId('chat');
      updateUiState({ right_panel: 'agent' });
    } catch (e) {
      if (pid === currentPid.current) showToast(String(e));
    }
  };
  const editSession = async (s: string, patch: Partial<Session>) => {
    const pid = currentPid.current;
    if (!pid) return;
    try {
      await request(path(pid) + '/sessions/' + s, 'PATCH', patch);
      await loadProjectOverview(pid);
    } catch (e) {
      showToast(String(e));
    }
  };
  const openRunningJob = (job: AgentJobSummary) => {
    const session = job.session_id || 'default';
    if (job.project_id === selectedProjectId) void switchSession(session);
    else guardSwitchWorkspace(() => openProjectDirect(job.project_id, session));
  };
  // Initial load
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void loadProjects();
    void loadRecentWorkspaces();
    void loadProposals();
    void loadLlmStatus();
    void loadJobs();
    const initialFolder = getConnectionSync().initialFolder;
    if (initialFolder) {
      if (initialFolder.toLowerCase().endsWith('.bihx')) void openBoard(initialFolder);
      else void openLocalFolder(initialFolder, false);
    }
  }, [loadProjects, loadRecentWorkspaces, loadProposals, loadLlmStatus, loadJobs, openLocalFolder]);

  useEffect(() => {
    void reportDirty(Object.keys(dirtyFiles).filter((f) => dirtyFiles[f]));
  }, [dirtyFiles]);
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
      const hasDirty = Object.values(dirtyFilesRef.current).some(Boolean);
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
  }, []);

  useEffect(() => {
    let cleanup: (() => void) | null = null;
    let disposed = false;
    let treeTimer = 0,
      pageTimer = 0;
    void subscribeNativeEvents({
      onFsChanged: (ev) => {
        if (selectedProjectId && ev.project_id === selectedProjectId) {
          if (ev.paths?.some((p) => p.endsWith('/page.json'))) {
            window.clearTimeout(pageTimer);
            pageTimer = window.setTimeout(() => {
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
      onCloseRequested: ({ quit, files }) => {
        const unsaved = Object.entries(dirtyFilesRef.current)
          .filter(([, v]) => v)
          .map(([k]) => k);
        unsaved.push(...files);
        const running = !quit
          ? []
          : allJobsRef.current.filter(
              (j) => j.status === 'running' || j.status === 'waiting_approval' || j.status === 'waiting_user',
            );
        if (unsaved.length === 0 && running.length === 0) {
          void confirmAppExitNative(quit);
          return;
        }
        const parts: string[] = [];
        if (running.length > 0) {
          parts.push(`后台任务（${running.length} 个）：${running.map((j) => j.project_title).join('、')}`);
        }
        if (unsaved.length > 0) {
          parts.push(`尚未保存的内容（${unsaved.length} 个）：${unsaved.join('、')}`);
        }
        setGuardDialog({
          title: quit ? '确认退出 BI Harness Studio？' : '关闭这个窗口？',
          body: `检测到以下未完成状态：\n${parts.join('\n')}\n${quit ? '退出将停止后台任务并放弃未保存更改。' : '关闭将放弃本窗口未保存的更改。'}`,
          confirmLabel: quit ? '放弃并退出' : '放弃并关闭',
          onConfirm: () => {
            setGuardDialog(null);
            void confirmAppExitNative(quit);
          },
        });
      },
    }).then((unsub) => {
      if (disposed) unsub();
      else cleanup = unsub;
    });
    return () => {
      disposed = true;
      window.clearTimeout(treeTimer);
      window.clearTimeout(pageTimer);
      cleanup?.();
    };
  }, [selectedProjectId, loadFileTree, loadProjectOverview, handleTriggerOpenFolder]);

  // Live SSE hot-reload subscription
  useEffect(() => {
    const es = new EventSource(apiUrl('/api/events'));
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);
    es.onmessage = (msg) => {
      try {
        const ev = JSON.parse(msg.data);
        if (ev.type === 'connected') return;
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
    loadJobs,
    loadProjects,
    loadRecentWorkspaces,
    loadProposals,
    loadFileTree,
    loadProjectOverview,
  ]);

  // Left & Right Sidebar Drag Resize
  const startDragResize = (side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = side === 'left' ? uiState.left_width : uiState.right_width;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (side === 'left') {
        const nextW = Math.max(200, Math.min(440, startW + dx));
        updateUiState({ left_width: Math.round(nextW), left_open: true });
      } else {
        const nextW = Math.max(320, Math.min(600, startW - dx));
        updateUiState({ right_width: Math.round(nextW), right_open: true });
      }
    };
    const onUp = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Dual Sidecar Rail Toggles (click active = collapse; click inactive = switch & expand)
  const handleLeftRailClick = (panel: UIStateConfig['left_panel']) => {
    if (uiState.left_open && uiState.left_panel === panel) {
      updateUiState({ left_open: false });
    } else {
      updateUiState({ left_panel: panel, left_open: true });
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
    setActiveTabId(tabId);
  };

  const handleCreateNewFile = async (relPath: string) => {
    if (!selectedProjectId) return;
    const clean = relPath.replace(/^\/+/, '');
    const ext = clean.split('.').pop()?.toLowerCase() || '';
    const starter =
      ext === 'sql'
        ? '-- 在当前项目执行 DuckDB SQL (Cmd+Enter 运行, Cmd+S 保存)\nSHOW TABLES;\n'
        : ext === 'py'
          ? '# 在当前项目执行 Python (Cmd+Enter 运行, 支持 bih_show & matplotlib)\nimport duckdb\nprint("DB:", BIH_DB_PATH)\n'
          : '';
    const r = await apiFetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/files/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: clean, content: starter, create: true }),
    });
    if (!r.ok) {
      showToast((await r.json()).message || '创建失败');
      return;
    }
    if (r.ok && selectedProjectId === currentPid.current) {
      await loadFileTree(selectedProjectId);
      const tabId = `code:${clean}`;
      setDynamicTabs((prev) =>
        prev.some((t) => t.id === tabId)
          ? prev
          : [...prev, { id: tabId, kind: 'code', path: clean, label: clean.split('/').pop() || clean }],
      );
      setActiveTabId(tabId);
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
      showToast(`已挂载目录：${dirPath.split('/').pop()}`);
    }
  };

  const handleOpenSqlTabWithContent = (sql: string, suggestedName: string) => {
    const path = `scripts/${suggestedName}`;
    const tabId = `code:${path}`;
    if (dynamicTabs.some((t) => t.id === tabId)) {
      setActiveTabId(tabId);
      return;
    }
    setDynamicTabs((prev) => [
      ...prev,
      { id: tabId, kind: 'code', path, label: suggestedName, draftContent: sql, isNewUnsaved: true },
    ]);
    setActiveTabId(tabId);
  };

  const handleDirtyChange = useCallback((path: string, isDirty: boolean) => {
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
    setTabMenuOpen(false);
    setDynamicTabs((prev) => prev.filter((t) => t.id === activeTabId || dirtyFiles[t.path]));
  };

  const handleCloseAllFileTabs = () => {
    setTabMenuOpen(false);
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
    await apiFetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    await loadProjectOverview(selectedProjectId, true, false);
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
    setCanvas({ target: w.id, selected: w.id });
    updateUiState({ right_panel: 'agent', right_open: true });
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.cdx-composer-input')?.focus());
  };
  const leave = () =>
    guardSwitchWorkspace(() => {
      currentPid.current = null;
      switching.current++;
      clearCanvas();
      setDynamicTabs([]);
      setDirtyFiles({});
      setOverview(null);
      setSelectedProjectId(null);
      void loadProjects();
      void loadRecentWorkspaces();
    });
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
    setMaterializeModalOpen(true);
  };

  const handleExecuteMaterialize = async (unlockPhase2: boolean) => {
    if (!selectedProjectId) return;
    let parsedDecisions: Record<string, unknown> = {};
    try {
      parsedDecisions = JSON.parse(gateDecisionsText || '{}');
    } catch {
      alert('决策 JSON 格式有误，请检查。');
      return;
    }
    setMatBusy(true);
    try {
      const specs = matRows
        .filter((r) => r.checked)
        .map((r) => ({ source_id: r.source_id, sheet: r.sheet, table_name: r.table_name, mode: r.mode }));
      const r = await apiFetch(`/api/projects/${encodeURIComponent(selectedProjectId)}/materialize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ specs, unlock_phase_2: unlockPhase2, decisions: parsedDecisions, note: gateNote }),
      });
      if (!r.ok) {
        alert((await r.json()).message || '建表失败');
        return;
      }
      setMaterializeModalOpen(false);
      await loadProjects();
      await loadProjectOverview(selectedProjectId, true, false);
      if (unlockPhase2) {
        setWorkspaceTab('bi');
        setActiveTabId('bi');
      }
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

  const createCanvas = async () => {
    if (!selectedProjectId) return;
    try {
      await request(`${path(selectedProjectId)}/canvas/create`, 'POST');
      await loadProjectOverview(selectedProjectId, true);
    } catch (e) {
      showToast(String(e));
    }
  };

  const handleExport = async () => {
    if (!selectedProjectId) return;
    setExportBusy(true);
    setExportResult(null);
    try {
      const r = await apiFetch(`${path(selectedProjectId, did.current)}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          active_global_filters: useCanvas.getState().filters,
          mode: exportMode,
          with_lineage: exportWithLineage,
          wasm_runtime: exportWasmRuntime,
        }),
      });
      const data = await r.json();
      if (!r.ok || !data.output_path) throw Error(data.message || data.detail || '导出失败');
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

  const runningGlobalJobs = allJobs.filter(
    (j) => j.status === 'running' || j.status === 'waiting_approval' || j.status === 'waiting_user',
  );

  const chat = activeTabId === 'chat';
  const rightWidth = chat
    ? 0
    : uiState.right_open && !focus
      ? Math.min(uiState.right_width, Math.max(340, width - 818))
      : 0;
  const overlay = uiState.left_open && width - rightWidth - uiState.left_width < 660;
  const rightPanel = chat ? 'agent' : uiState.right_panel === 'patch' ? 'agent' : uiState.right_panel;
  const homeSettings = () => {
    setSettingsSection('llm');
    setSettingsOpen(true);
  };
  const job = allJobs.find((j) => j.project_id === selectedProjectId && j.session_id === overview?.session.session_id);
  const sessionKey = selectedProjectId + ':' + overview?.session.session_id;
  const currentMode = temporary[sessionKey] || overview?.permission || 'strict';
  return (
    <div className={`cdx-app-root ${chat ? 'hs-chat' : ''} ${focus ? 'st-focus' : ''} ${overlay ? 'st-overlay' : ''}`}>
      <header className="cdx-topbar">
        <div className="cdx-topbar-left">
          <button className="cdx-brand-btn" onClick={leave} title="项目首页">
            <span className="cdx-brand-mark">
              <svg
                width="17"
                height="17"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
              >
                <path d="M4 15V9 M10 15V4 M16 15V7" />
              </svg>
            </span>
            {!focus && <span>BI Harness</span>}
          </button>
          {overview && (
            <>
              <span className="cdx-sep-slash">/</span>
              <select
                value={overview.project_id}
                aria-label="快速切换项目"
                className="cdx-ws-switcher"
                onChange={(e) => openProject(e.target.value)}
              >
                {!projects.some((p) => p.project_id === overview.project_id) && (
                  <option value={overview.project_id}>{overview.state.title}</option>
                )}
                {projects.map((p) => (
                  <option key={p.project_id} value={p.project_id}>
                    {p.title || p.project_id}
                  </option>
                ))}
              </select>
              <span className="sync-state" role="status">
                <i className={`cdx-sse-dot ${sseConnected ? 'online' : 'offline'}`} />
                {busy || documentAction
                  ? documentAction === 'refresh'
                    ? '更新快照中'
                    : documentAction === 'save'
                      ? '保存中'
                      : '同步草稿中'
                  : !sseConnected
                    ? '重连中'
                    : Object.values(dirtyFiles).some(Boolean) || board?.dirty
                      ? '有未保存更改'
                      : '已连接'}
              </span>
            </>
          )}
        </div>
        <div className="cdx-topbar-right">
          {overview && !focus && (
            <>
              {board && activeTabId === 'bi' && (
                <>
                  <button
                    className="cdx-btn"
                    title="保存看板 (Ctrl/⌘+S)"
                    disabled={!!documentAction}
                    onClick={() => void fileAction('save')}
                  >
                    保存{board.dirty ? ' •' : ''}
                  </button>
                  {board.can_refresh && (
                    <button className="cdx-btn" disabled={!!documentAction} onClick={() => void fileAction('refresh')}>
                      刷新数据
                    </button>
                  )}
                </>
              )}
              {runningGlobalJobs.length > 0 && (
                <button className="cdx-btn cdx-btn-sm" onClick={() => handleLeftRailClick('workspaces')}>
                  {runningGlobalJobs.length} 个任务
                </button>
              )}
              {canvasPage && activeTabId === 'bi' && (
                <>
                  <button
                    className="cdx-icon-ghost"
                    title="撤销 ⌘Z"
                    disabled={!history.undo || !!busy}
                    onClick={() => void restore()}
                  >
                    ↶
                  </button>
                  <button
                    className="cdx-icon-ghost"
                    title="重做 ⇧⌘Z"
                    disabled={!history.redo || !!busy}
                    onClick={() => void restore(true)}
                  >
                    ↷
                  </button>
                  <button className="cdx-btn cdx-btn-sm" onClick={() => setCanvas({ focus: true })}>
                    预览
                  </button>
                </>
              )}
              {canvasPage && (
                <button
                  className="cdx-btn cdx-btn-dark cdx-btn-sm"
                  onClick={() => {
                    if (!exportBusy) setExportResult(null);
                    setExportModalOpen(true);
                  }}
                >
                  导出 HTML
                </button>
              )}
              <button
                className="cdx-icon-ghost"
                aria-label="切换右侧边栏"
                onClick={() => updateUiState({ right_open: !uiState.right_open })}
              >
                <IconPanelRight />
              </button>
              <div
                className="st-menu-wrap"
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget)) setMenu(false);
                }}
              >
                <button className="cdx-icon-ghost" aria-label="更多操作" onClick={() => setMenu(!menu)}>
                  <IconMore />
                </button>
                {menu && (
                  <div className="st-menu" onClick={() => setMenu(false)}>
                    {board && activeTabId === 'bi' && (
                      <button
                        title="Ctrl/⌘+Shift+S"
                        disabled={!!documentAction}
                        onClick={() => void fileAction('saveAs')}
                      >
                        看板另存为…
                      </button>
                    )}
                    <button onClick={() => setNewWsModalOpen(true)}>新建项目</button>
                    <button onClick={() => void handleTriggerOpenFolder()}>打开目录</button>
                    {overview.folder_path && (
                      <button onClick={() => void openFolderInNewWindow(overview.folder_path!)}>在新窗口打开</button>
                    )}
                    <button onClick={openMaterializeWizard}>建表与刷新</button>
                    <button onClick={() => updateUiState({ right_panel: 'catalog', right_open: true })}>
                      主题与组件库
                    </button>
                    <button onClick={() => updateUiState({ right_panel: 'proposals', right_open: true })}>
                      共享审批 · {pendingProposals.length}
                    </button>
                    <button onClick={homeSettings}>设置</button>
                  </div>
                )}
              </div>
            </>
          )}
          {focus && (
            <button className="cdx-btn" onClick={() => setCanvas({ focus: false })}>
              退出预览 · Esc
            </button>
          )}
          {!overview && (
            <button aria-label="设置" className="cdx-icon-ghost" onClick={homeSettings}>
              <IconSettings />
            </button>
          )}
        </div>
      </header>
      {opening && (
        <div className="st-opening" role="status">
          正在打开项目…
        </div>
      )}
      {(bgToast || notice) && (
        <div role="alert" className="cdx-floating-toast">
          {notice || bgToast}
          <button
            onClick={() => {
              setCanvas({ notice: '' });
              setBgToast(null);
            }}
          >
            ×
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
      {!selectedProjectId || !overview ? (
        <StudioHome
          projects={projects}
          recent={recentWorkspaces}
          jobs={runningGlobalJobs}
          open={openProject}
          openJob={openRunningJob}
          folder={(fp) => (fp ? void openLocalFolder(fp) : void handleTriggerOpenFolder())}
          create={() => setNewWsModalOpen(true)}
          openBoard={() => void openBoard()}
          settings={homeSettings}
        />
      ) : (
        /* 3-Column Fixed 100vh IDE Workbench */
        <div className="cdx-workbench" key={overview.project_id}>
          {overlay && (
            <button
              aria-label="收起资源"
              className="resource-shade"
              onClick={() => updateUiState({ left_open: false })}
            />
          )}
          {/* Left Sidecar */}
          <LeftSidebar
            sessions={
              <SessionList
                info={overview}
                project={overview.project_id}
                select={switchSession}
                edit={editSession}
                openDoc={changeDocument}
                createBoard={() => boardDialog('create')}
                running={runningGlobalJobs
                  .filter((j) => j.project_id === selectedProjectId)
                  .map((j) => j.session_id || 'default')}
              />
            }
            projectId={overview.project_id}
            folderPath={overview.folder_path}
            extraDirs={overview.extra_dirs || []}
            layout={overview.layout}
            initialized={overview.initialized}
            inheritGlobalCalibers={overview.state.inherit_global_calibers ?? true}
            activePanel={uiState.left_panel}
            open={uiState.left_open}
            width={uiState.left_width}
            fileRoots={fileRoots}
            fileTree={fileTree}
            relations={overview.relations || []}
            views={(overview.views || []).map((v) => ({ view_name: v.view_name || v.view }))}
            dataDocs={overview.data_docs || []}
            skills={overview.skills || []}
            projects={projects}
            recentWorkspaces={recentWorkspaces}
            allJobs={allJobs}
            openJob={openRunningJob}
            activeFilePath={activeTabId.includes(':') ? activeTabId.split(':').slice(1).join(':') : null}
            onChangePanel={handleLeftRailClick}
            onRefreshTree={() => {
              void loadFileTree(overview.project_id);
              void loadProjectOverview(overview.project_id, true, false);
            }}
            onOpenFile={(node) => {
              if (node.path.toLowerCase().endsWith('.bihx')) void openBoard(node.path, true);
              else handleOpenFileNode(node);
              if (overlay) updateUiState({ left_open: false });
            }}
            onCreateNewFile={handleCreateNewFile}
            onCreateNewFolder={handleCreateNewFolder}
            onAddExtraDir={handleAddExtraDir}
            onQueryRelation={(relName) =>
              handleOpenSqlTabWithContent(
                `-- 查询 ${relName} 前 100 行\nSELECT * FROM "${relName}" LIMIT 100;\n`,
                `preview_${relName}.sql`,
              )
            }
            onToggleInheritGlobal={(next) => void handleUpdateFolderSettings({ inherit_global_calibers: next })}
            onSwitchProject={openProject}
            onOpenFolderPath={(fp) => guardSwitchWorkspace(() => openLocalFolder(fp, false))}
            onOpenNewWorkspaceModal={() => setNewWsModalOpen(true)}
            onOpenUnifiedSettings={(sec) => {
              setSettingsSection(sec || 'llm');
              setSettingsOpen(true);
            }}
            onOpenMemoryTab={() => {
              setWorkspaceTab('memory');
              setActiveTabId('memory');
            }}
          />

          {/* Draggable Left Splitter */}
          {uiState.left_open && !overlay && (
            <div
              className="cdx-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调节左侧栏宽度"
              onPointerDown={(e) => startDragResize('left', e)}
            />
          )}

          {/* Center Pane: Fixed Two-Segment Tab Bar + Sole Vertically Scrolling Main Canvas */}
          <div className="cdx-center-col" hidden={chat}>
            <div className="cdx-two-seg-tabbar" role="tablist" aria-label="核心视图与打开的文件标签页">
              {/* Segment 1: Pinned Core Views — NEVER Scrolls Off-Screen! */}
              <div className="cdx-tabs-pinned">
                <button
                  className="cdx-core-pill"
                  onClick={() => {
                    setActiveTabId('chat');
                    setCanvas({ focus: false });
                  }}
                >
                  会话
                </button>
                <button
                  type="button"
                  id="tab-explore"
                  role="tab"
                  aria-selected={activeTabId === 'explore'}
                  className={`cdx-core-pill ${activeTabId === 'explore' ? 'active' : ''}`}
                  onClick={() => {
                    setWorkspaceTab('explore');
                    setActiveTabId('explore');
                  }}
                >
                  探查
                  <span className="cdx-tab-cnt">{overview.explore_cards.length}</span>
                </button>
                <button
                  type="button"
                  id="tab-bi"
                  role="tab"
                  aria-selected={activeTabId === 'bi'}
                  className={`cdx-core-pill ${activeTabId === 'bi' ? 'active' : ''}`}
                  onClick={() => {
                    setWorkspaceTab('bi');
                    setActiveTabId('bi');
                  }}
                >
                  看板
                  <span className="cdx-tab-cnt">{canvasPage?.widgets?.length || 0}</span>
                </button>
                <button
                  type="button"
                  id="tab-memory"
                  role="tab"
                  aria-selected={activeTabId === 'memory'}
                  className={`cdx-core-pill ${activeTabId === 'memory' ? 'active' : ''}`}
                  onClick={() => {
                    setWorkspaceTab('memory');
                    setActiveTabId('memory');
                  }}
                >
                  口径
                  <span className="cdx-tab-cnt">{overview.memory?.calibers?.length || 0}</span>
                </button>
              </div>

              {/* Segment 2: Independent Horizontal Scrolling File Tabs */}
              <div className="cdx-tabs-files">
                {dynamicTabs.map((t) => {
                  const isDirty = Boolean(dirtyFiles[t.path]);
                  return (
                    <div key={t.id} className={`cdx-file-tab ${activeTabId === t.id ? 'active' : ''}`}>
                      <button
                        type="button"
                        className="cdx-file-tab-btn"
                        onClick={() => setActiveTabId(t.id)}
                        title={t.path}
                      >
                        {t.kind === 'data' ? (
                          <IconTable size={13} />
                        ) : t.kind === 'db' ? (
                          <IconDatabase size={13} />
                        ) : t.kind === 'html' ? (
                          <IconGlobe size={13} />
                        ) : t.path.endsWith('.sql') || t.path.endsWith('.py') ? (
                          <IconCode size={13} />
                        ) : (
                          <IconFile size={13} />
                        )}
                        <span>{t.label}</span>
                        {isDirty && <span className="cdx-dirty-dot" title="未保存" />}
                      </button>
                      <button
                        type="button"
                        className="cdx-file-tab-close"
                        aria-label={`关闭 ${t.label}`}
                        onClick={() => handleCloseDynamicTab(t)}
                      >
                        <IconClose size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>

              {dynamicTabs.length > 0 && (
                <div className="cdx-tab-menu-wrap">
                  <button
                    type="button"
                    className="cdx-icon-ghost"
                    title="文件标签操作"
                    aria-label="文件标签菜单"
                    onClick={() => setTabMenuOpen((v) => !v)}
                  >
                    <IconMore size={14} />
                  </button>
                  {tabMenuOpen && (
                    <div className="cdx-tab-dropdown">
                      <button type="button" onClick={handleCloseOtherTabs}>
                        关闭其他文件标签
                      </button>
                      <button type="button" onClick={handleCloseAllFileTabs}>
                        关闭全部文件标签
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Sole Vertically Scrolling Center Viewport */}
            <main className="cdx-center-scroll">
              {activeTabId === 'explore' && (
                <div role="tabpanel" aria-labelledby="tab-explore">
                  <ExploreWorkbench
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
                <div role="tabpanel" aria-labelledby="tab-bi">
                  {!focus && (
                    <div className="board-tabs">
                      <button data-active={!board} onClick={() => void changeDocument('')}>
                        项目页面
                      </button>
                      {overview.documents.map((d) => (
                        <button
                          key={d.document_id}
                          data-active={d.document_id === overview.document_id}
                          onClick={() => void changeDocument(d.document_id)}
                        >
                          {d.title}
                          {d.dirty ? ' •' : ''}
                        </button>
                      ))}
                      <button onClick={() => boardDialog('create')}>＋ 新建</button>
                      <button onClick={() => void openBoard(undefined, true)}>打开…</button>
                    </div>
                  )}
                  {!board && overview.state.phase !== 'phase_2_modeling' && (
                    <div style={{ maxWidth: '1360px', margin: '14px auto 0', padding: '0 20px' }}>
                      <div className="gate-banner">
                        <div>
                          <strong>当前项目尚未解锁 BI 正式建表阶段</strong>
                          <div style={{ fontSize: '12.5px', marginTop: '4px' }}>
                            请先在「探查画布」或左侧文件树完成数据探查，确认后点击右侧按钮建表并解锁 BI 阶段。
                          </div>
                        </div>
                        <button type="button" className="cdx-btn cdx-btn-dark" onClick={openMaterializeWizard}>
                          建表并解锁 BI
                        </button>
                      </div>
                    </div>
                  )}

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
                    <StudioCanvas
                      key={overview.document_id}
                      inspect={inspect}
                      reference={reference}
                      catalog={() => updateUiState({ right_panel: 'catalog', right_open: true })}
                      tree={overview.metric_tree}
                      custom={customComponentsMap}
                      lock={overview.patch_lock?.target_widget_id}
                    />
                  ) : (
                    <div className="bih-page-container">
                      <div className="bih-section-card">
                        <h2>开始制作第一张看板</h2>
                        {overview.state.phase === 'phase_2_modeling' && (
                          <button className="cdx-btn cdx-btn-dark" onClick={() => void createCanvas()}>
                            创建空白看板
                          </button>
                        )}
                        <p style={{ color: 'var(--bih-text-muted)' }}>
                          已建物理表/视图：
                          {overview.relations.map((r) => `${r.name}(${r.kind})`).join('、') ||
                            '暂无（点击左侧数据文件可一键建表）'}
                          。在右侧会话中输入需求或 <code>/plan</code> 即可实时生成并渲染看板。
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {overview.memory && (
                <div role="tabpanel" hidden={activeTabId !== 'memory'} aria-labelledby="tab-memory">
                  <MemoryWorkspace
                    projectId={overview.project_id}
                    memory={overview.memory}
                    onDirtyChange={handleDirtyChange}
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
                      key={tab.id}
                      projectId={overview.project_id}
                      filePath={tab.path}
                      onMaterialized={() => {
                        void loadProjectOverview(overview.project_id, true, false);
                        void loadFileTree(overview.project_id);
                      }}
                      onOpenSqlForFile={handleOpenSqlTabWithContent}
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
                      onOpenSqlForTable={handleOpenSqlTabWithContent}
                    />
                  );
                }
                return (
                  <div key={tab.id} hidden={activeTabId !== tab.id} className="editor-host">
                    <Suspense fallback={<div className="st-empty">正在加载编辑器…</div>}>
                      <CodeEditorTab
                        projectId={overview.project_id}
                        filePath={tab.path}
                        initialDraftContent={tab.draftContent}
                        isNewUnsaved={tab.isNewUnsaved}
                        darkTheme={false}
                        onDirtyChange={handleDirtyChange}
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
          </div>

          {/* Draggable Right Splitter */}
          {uiState.right_open && !chat && (
            <div
              className="cdx-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调节右侧栏宽度"
              onPointerDown={(e) => startDragResize('right', e)}
            />
          )}

          {/* Conversation and property inspector */}
          <aside
            className="cdx-right-shell"
            style={{ width: rightWidth }}
            hidden={!rightWidth && !chat}
            aria-label="协作与组件属性"
          >
            <div className="cdx-side-body">
              {chat ? (
                <div className="panel-switch hs-header">
                  <b>{overview.session.title}</b>
                  <span />
                  <button onClick={() => setActiveTabId('explore')}>探查</button>
                  <button onClick={() => setActiveTabId('bi')}>看板</button>
                  <button onClick={() => boardDialog('create')}>＋ 新建看板</button>
                </div>
              ) : (
                <div className="panel-switch">
                  <button aria-pressed={rightPanel === 'agent'} onClick={() => updateUiState({ right_panel: 'agent' })}>
                    <IconSparkles />
                    助手{job?.status === 'waiting_user' ? ' · 待回答' : ''}
                  </button>
                  <button
                    aria-pressed={rightPanel === 'properties'}
                    onClick={() => updateUiState({ right_panel: 'properties' })}
                  >
                    属性
                  </button>
                  <span />
                  <button title="设置" onClick={homeSettings}>
                    <IconSettings />
                  </button>
                </div>
              )}
              <div className="agent-host" hidden={rightPanel !== 'agent'}>
                <StreamingChatPanel
                  key={sessionKey}
                  session={overview.session}
                  projectMode={overview.state.permission_mode}
                  queued={overview.queued}
                  documentId={overview.document_id}
                  onBoard={changeDocument}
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
                  onChangePermissionMode={(mode) => setTemporary((prev) => ({ ...prev, [sessionKey]: mode }))}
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
                    updateUiState({
                      right_panel: 'agent',
                      right_open: true,
                      ...(window.innerWidth < 1360 ? { left_open: false } : {}),
                    });
                  }}
                />
              )}
            </div>
          </aside>
        </div>
      )}

      {/* New Multi-Directory Workspace Modal (Auto-ID, Multi-Dir Picker) */}
      <NewWorkspaceModal
        open={newWsModalOpen}
        onClose={() => setNewWsModalOpen(false)}
        beforeCreate={async () =>
          !Object.values(dirtyFilesRef.current).some(Boolean) ||
          confirmAction('有未保存更改，确认创建成功后放弃更改并切换？')
        }
        onCreated={async (res) => {
          await openProjectDirect(res.project_id);
          void loadProjects();
          void loadRecentWorkspaces();
        }}
      />

      {/* Unified Bottom-Left Settings Modal (LLM API + Global Knowledge + Skills & MCP) */}
      {dialog && selectedProjectId && (
        <BoardDialog
          action={dialog === 'create' ? 'create' : 'save'}
          legacy={!board && !!canvasPage}
          project={selectedProjectId}
          board={dialog === 'create' ? undefined : dialog}
          close={() => boardDialog(undefined)}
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
        layout={uiState}
        updateLayout={updateUiState}
        llmStatus={llmStatus}
        onClose={() => setSettingsOpen(false)}
        onLlmSaved={(next) => setLlmStatus(next)}
        onGlobalSaved={() => {
          if (selectedProjectId) void loadProjectOverview(selectedProjectId, true, false);
        }}
      />

      {/* BI Stage Materialize & Gate Wizard Modal */}
      <NativeDialog
        open={materializeModalOpen}
        title="BI 阶段物理建表 & 口径确认向导"
        onClose={() => setMaterializeModalOpen(false)}
        footer={
          <>
            <button type="button" className="cdx-btn" onClick={() => setMaterializeModalOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="cdx-btn"
              disabled={matBusy}
              onClick={() => void handleExecuteMaterialize(false)}
            >
              仅建表
            </button>
            <button
              type="button"
              className="cdx-btn cdx-btn-dark"
              disabled={matBusy}
              onClick={() => void handleExecuteMaterialize(true)}
            >
              {matBusy ? '建表中...' : '物理建表并解锁 BI'}
            </button>
          </>
        }
      >
        <div style={{ fontSize: '12.5px', fontWeight: 600 }}>1. 勾选要落盘至 DuckDB 的源文件：</div>
        {matRows.length === 0 ? (
          <div style={{ fontSize: '12px', color: '#6b7280' }}>
            当前 `sources/` 无待建表文件（若已通过目录数据预览或 SQL 建表，可直接点右侧解锁 BI）。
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
                <input
                  type="checkbox"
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
                <select
                  className="cdx-select"
                  value={row.mode}
                  onChange={(e) =>
                    setMatRows((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, mode: e.target.value as 'replace' | 'append' } : r)),
                    )
                  }
                >
                  <option value="replace">覆盖</option>
                  <option value="append">追加</option>
                </select>
              </div>
            ))}
          </div>
        )}
        <label className="cdx-field" style={{ marginTop: '6px' }}>
          <span>2. 口径决策 JSON（同步至 decisions.json 与 MEMORY.md）</span>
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
            <select
              className="cdx-select"
              disabled={exportBusy}
              value={exportWasmRuntime}
              onChange={(e) => setExportWasmRuntime(e.target.value as 'inline' | 'cdn')}
            >
              <option value="inline">内嵌运行时（HTTP 预览可离线重算）</option>
              <option value="cdn">CDN（轻量，打开报告需联网）</option>
            </select>
            <small>直接双击本地 HTML 将显示静态快照。请通过 HTTP 或「新标签页预览」启用重算。</small>
          </label>
        )}
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
          <input
            type="checkbox"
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
                <strong>导出拦截：</strong> {String(exportResult.message)}
              </div>
            ) : (
              <div style={{ fontSize: '12.5px' }}>
                <div style={{ color: '#15803d', fontWeight: 600 }}>
                  导出成功（{String(exportResult.file_size_mb)} MB）
                </div>
                <div style={{ marginTop: '4px', wordBreak: 'break-all', fontSize: '11.5px', color: '#52525b' }}>
                  <code>{String(exportResult.output_path)}</code>
                </div>
                {selectedProjectId &&
                  typeof exportResult.output_path === 'string' &&
                  (() => {
                    const name = exportResult.output_path.split('/').pop() || '';
                    const exportFile = encodeURIComponent(name);
                    const relativePath = (overview?.layout === 'folder' ? 'exports/' : 'artifacts/exports/') + name;
                    const exportBase = `/api/projects/${encodeURIComponent(selectedProjectId)}/exports/${exportFile}`;
                    return (
                      <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
                        <a
                          className="cdx-btn cdx-btn-dark cdx-btn-sm"
                          style={{ textDecoration: 'none' }}
                          href={apiUrl(exportBase)}
                          download
                        >
                          下载 HTML
                        </a>
                        <a
                          className="cdx-btn cdx-btn-sm"
                          style={{ textDecoration: 'none' }}
                          href={apiUrl(`${exportBase}?preview=1`)}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          新标签页预览 ↗
                        </a>
                        {getConnectionSync().isTauri && (
                          <button
                            className="cdx-btn"
                            onClick={() =>
                              void request(path(selectedProjectId) + '/files/reveal', 'POST', {
                                path: relativePath,
                              }).catch((e) => setExportResult({ error: true, message: String(e) }))
                            }
                          >
                            在 Finder 中显示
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
        <div style={{ fontSize: '13px', lineHeight: 1.65, whiteSpace: 'pre-wrap', color: '#27272a' }}>
          {guardDialog?.body}
        </div>
      </NativeDialog>
    </div>
  );
}
