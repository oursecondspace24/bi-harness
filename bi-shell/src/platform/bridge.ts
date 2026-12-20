/**
 * Unified Web Studio / Tauri v2 Desktop Platform Bridge.
 * - In Tauri Desktop: connects to the single shared Python Sidecar via random loopback port + Bearer token,
 *   and unlocks native folder dialog, multi-window, Finder/VS Code reveal, file drop, and Rust `notify` FS watch.
 * - In Browser Web Studio (`bih serve`): seamlessly falls back to relative HTTP + Web FolderPickerModal + SSE.
 */

export interface BackendConnection {
  baseUrl: string;
  token: string;
  initialFolder: string | null;
  isTauri: boolean;
}

let _conn: BackendConnection = {
  baseUrl: '',
  token: '',
  initialFolder: null,
  isTauri: false,
};

let _initPromise: Promise<BackendConnection> | null = null;
let _initialized = false;

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getConnectionSync(): BackendConnection {
  return _conn;
}

export async function initPlatformConnection(): Promise<BackendConnection> {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    const urlParams = new URLSearchParams(window.location.search);
    const queryFolder = urlParams.get('folder');

    if (isTauriRuntime()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const info = await invoke<{
          base_url: string;
          token: string;
          initial_folder?: string | null;
        }>('get_backend_connection');
        _conn = {
          baseUrl: info.base_url.replace(/\/$/, ''),
          token: info.token || '',
          initialFolder: queryFolder || info.initial_folder || null,
          isTauri: true,
        };
        _initialized = true;
        return _conn;
      } catch (err) {
        console.warn('[BIH bridge] Failed to query Tauri backend connection, falling back to relative URL:', err);
      }
    }

    _conn = {
      baseUrl: '',
      token: '',
      initialFolder: queryFolder || null,
      isTauri: false,
    };
    _initialized = true;
    return _conn;
  })();
  return _initPromise;
}

export interface EmbeddedStudio {
  fetch(path: string, init?: RequestInit): Promise<Response>;
  changes(after: number): Pick<EventSource, 'onmessage' | 'close'>;
  send(action: string, value?: unknown): void;
}
export let embedded: EmbeddedStudio | undefined;
export function installStudio(adapter: EmbeddedStudio) {
  embedded = adapter;
}

export function apiUrl(path: string): string {
  if (embedded && path.startsWith('data:image/')) return path;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const full = `${_conn.baseUrl}${normalized}`;
  if (!_conn.token) return full;
  const sep = full.includes('?') ? '&' : '?';
  return `${full}${sep}token=${encodeURIComponent(_conn.token)}`;
}

export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  if (embedded) return embedded.fetch(path, init);
  if (isTauriRuntime() && !_initialized) {
    await initPlatformConnection();
  }
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const url = `${_conn.baseUrl}${normalized}`;
  const headers = new Headers(init?.headers || {});
  if (_conn.token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${_conn.token}`);
  }
  return fetch(url, { ...init, headers });
}

export async function openExternalUrl(rawUrl: string): Promise<void> {
  const url = String(rawUrl || '').trim();
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return;
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_external_url', { url });
      return;
    } catch (err) {
      console.warn('[BIH bridge] open_external_url failed:', err);
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export interface PreviewTicketParams {
  project_id: string;
  kind: 'export' | 'doc' | 'file';
  filename?: string;
  doc_id?: string;
  path?: string;
  download?: boolean;
}

export async function mintPreviewTicketUrl(params: PreviewTicketParams): Promise<string> {
  const res = await apiFetch('/api/preview-tickets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    throw new Error(await res.text());
  }
  const data = (await res.json()) as { url: string };
  return `${_conn.baseUrl}${data.url}`;
}

export async function openPreviewInNewTab(params: PreviewTicketParams): Promise<void> {
  if (isTauriRuntime()) {
    const url = await mintPreviewTicketUrl(params);
    await openExternalUrl(url);
    return;
  }
  const popup = params.download ? null : window.open('about:blank', '_blank');
  try {
    const url = await mintPreviewTicketUrl(params);
    if (params.download) {
      const a = document.createElement('a');
      a.href = url;
      a.download = params.filename || 'export.html';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } else if (popup) {
      popup.opener = null;
      popup.location.replace(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  } catch (err) {
    popup?.close();
    throw err;
  }
}

/**
 * Open native OS folder dialog in Tauri; returns `null` if cancelled, or `'__WEB_PICKER__'` in browser mode.
 */
export async function openFolderDialogNative(): Promise<string | '__WEB_PICKER__' | null> {
  if (!isTauriRuntime()) return '__WEB_PICKER__';
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await open({
      directory: true,
      multiple: false,
      title: '打开项目目录',
    });
    if (typeof selected === 'string' && selected.trim()) return selected;
    return null;
  } catch (err) {
    console.warn('[BIH bridge] Native folder dialog failed, falling back to web picker:', err);
    return '__WEB_PICKER__';
  }
}

export async function openMultiFoldersDialogNative(): Promise<string[] | '__WEB_PICKER__' | null> {
  if (!isTauriRuntime()) return '__WEB_PICKER__';
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const raw: unknown = await open({
      directory: true,
      multiple: true,
      title: '选择本地分析目录（可多选）',
    });
    if (Array.isArray(raw)) {
      const cleaned = raw.filter((s): s is string => typeof s === 'string' && Boolean(s.trim()));
      return cleaned.length > 0 ? cleaned : null;
    }
    if (typeof raw === 'string' && raw.trim()) return [raw];
    return null;
  } catch (err) {
    console.warn('[BIH bridge] Native multi-folder dialog failed, falling back to web picker:', err);
    return '__WEB_PICKER__';
  }
}

export async function reportDirty(files: string[]) {
  if (!isTauriRuntime()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('window_dirty', { files });
}
export async function unwatchFolders() {
  if (!isTauriRuntime()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('unwatch_folders');
}
export async function confirmAppExitNative(quit: boolean, files: string[]): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('confirm_app_exit', { quit, files });
  } catch (err) {
    console.warn('[BIH bridge] confirm_app_exit failed:', err);
  }
}

export async function openBoardWindow(projectId: string, documentId: string): Promise<void> {
  if (isTauriRuntime()) {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_board_window', { projectId, documentId });
    return;
  }
  // Open synchronously during the click. Reusing a named window without navigating
  // preserves its scroll position and local filters on subsequent opens.
  const url = new URL(window.location.pathname, window.location.origin);
  url.search = new URLSearchParams({ display: 'board', project: projectId, document: documentId }).toString();
  const popup = window.open('', `bih-board-${url.search}`, 'popup,width=1200,height=800,resizable=yes');
  if (!popup) throw Error('浏览器阻止了看板窗口，请允许此站点弹出窗口后重试。');
  if (popup.location.href.split('#')[0] !== url.href) popup.location.replace(url.href);
  popup.focus();
}

export async function openFolderInNewWindow(folderPath: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('open_folder_window', { folderPath });
      return;
    } catch (err) {
      console.warn('[BIH bridge] open_folder_window failed:', err);
    }
  }
  window.open(`/?folder=${encodeURIComponent(folderPath)}`, '_blank', 'noopener');
}

export async function startNativeFolderWatch(folderPath: string, projectId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('watch_folder', { folderPath, projectId });
  } catch (err) {
    console.warn('[BIH bridge] watch_folder failed:', err);
  }
}

export async function subscribeNativeEvents(handlers: {
  onFsChanged?: (payload: { project_id?: string; paths?: string[] }) => void;
  onMenuOpenFolder?: () => void;
  onNativeDropFiles?: (paths: string[]) => void;
  onCloseRequested?: (payload: { quit: boolean; files: string[] }) => void;
}): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  const unsubs: Array<() => void> = [];
  try {
    const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
    const current = getCurrentWebviewWindow();
    const listen = current.listen.bind(current);
    if (handlers.onFsChanged) {
      unsubs.push(
        await listen<{ project_id?: string; paths?: string[] }>('bih-fs-changed', (ev) => {
          handlers.onFsChanged?.(ev.payload || {});
        }),
      );
    }
    if (handlers.onMenuOpenFolder) {
      unsubs.push(
        await listen('bih-menu-open-folder', () => {
          handlers.onMenuOpenFolder?.();
        }),
      );
    }
    if (handlers.onCloseRequested) {
      const { invoke } = await import('@tauri-apps/api/core');
      unsubs.push(
        await listen<{ quit: boolean; files: string[] }>('bih-close-requested', (ev) => {
          void invoke('ack_close_request').catch(() => {});
          handlers.onCloseRequested?.(ev.payload);
        }),
      );
      void invoke('mark_close_handler_ready').catch(() => {});
    }
    if (handlers.onNativeDropFiles) {
      unsubs.push(
        await listen<{ paths?: string[] }>('tauri://drag-drop', (ev) => {
          if (ev.payload?.paths?.length) {
            handlers.onNativeDropFiles?.(ev.payload.paths);
          }
        }),
      );
    }
  } catch (err) {
    console.warn('[BIH bridge] Native event subscription failed:', err);
  }
  return () => {
    for (const u of unsubs) {
      try {
        u();
      } catch {
        // ignore
      }
    }
  };
}

export async function confirmAction(message: string): Promise<boolean> {
  const { confirmInApp } = await import('../components/confirm');
  return confirmInApp(message);
}
