mod launch;

use launch::LaunchTargets;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

static WIN_COUNTER: AtomicUsize = AtomicUsize::new(1);
static CLOSE_SEQ: AtomicU64 = AtomicU64::new(1);
const BOARD_PREFIX: &str = "bih_board_";
const CLOSE_ACK_TIMEOUT_SECS: u64 = 4;
static BOARD_OPEN: Mutex<()> = Mutex::new(());
static EXIT_CONFIRMED: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Clone)]
struct BackendConnection {
    base_url: String,
    token: String,
    initial_folder: Option<String>,
}

#[derive(Deserialize)]
struct SidecarHandshake {
    ready: bool,
    host: String,
    port: u16,
}

#[derive(Serialize, Clone)]
struct FsChangedPayload {
    project_id: String,
    paths: Vec<String>,
}

struct SidecarState {
    base_url: String,
    token: String,
    child: Mutex<Option<Child>>,
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    dirty: Mutex<HashMap<String, Vec<String>>>,
    close_ready: Mutex<HashSet<String>>,
    pending_close_ack: Mutex<HashMap<String, u64>>,
}

impl SidecarState {
    fn terminate_sidecar(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut wguard) = self.watchers.lock() {
            wguard.clear();
        }
    }
}

impl Drop for SidecarState {
    fn drop(&mut self) {
        self.terminate_sidecar();
    }
}

fn generate_session_token() -> String {
    let mut rng = rand::thread_rng();
    let bytes: [u8; 32] = rng.gen();
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn resolve_workspace_root() -> PathBuf {
    if let Ok(env_ws) = std::env::var("BIH_WORKSPACE") {
        let p = PathBuf::from(env_ws);
        if p.is_dir() {
            return std::path::absolute(&p).unwrap_or(p);
        }
    }
    // Compile-time project root fallback (ideal for local dev & self-use .app)
    let manifest_parent = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf);
    if let Some(ref p) = manifest_parent {
        if p.join("rust/Cargo.toml").is_file() {
            return p.clone();
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn spawn_sidecar(
    ws_root: &Path,
    token: &str,
    bundled: bool,
    data: &Path,
) -> Result<(String, Child), String> {
    let executable = format!("bih-server{}", std::env::consts::EXE_SUFFIX);
    let server = if bundled {
        std::env::current_exe()
            .map_err(|e| e.to_string())?
            .with_file_name(executable)
    } else if let Some(path) = std::env::var_os("BIH_SERVER_BIN") {
        PathBuf::from(path)
            .canonicalize()
            .map_err(|e| format!("BIH_SERVER_BIN: {e}"))?
    } else {
        let target = ws_root.join("rust/target");
        let debug = target.join("debug").join(&executable);
        if debug.is_file() {
            debug
        } else {
            target.join("release").join(executable)
        }
    };
    if !server.is_file() && !bundled {
        return Err("请先执行 cargo build --locked --manifest-path rust/Cargo.toml --bin bih-server，或设置 BIH_SERVER_BIN".into());
    }
    let mut cmd = Command::new(&server);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if bundled {
        cmd.env("BIH_DATA_DIR", data);
    }
    cmd.arg("serve")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("0")
        .arg("--token-stdin")
        .arg("--sidecar")
        .current_dir(data)
        .env("BIH_WORKSPACE", ws_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn bih-server ({:?}): {}", server, e))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = writeln!(stdin, "{}", token);
        let _ = stdin.flush();
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Sidecar stdout pipe unavailable".to_string())?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        let mut ready = false;
        for line in reader.lines().map_while(Result::ok) {
            if !ready {
                if let Ok(hs) = serde_json::from_str::<SidecarHandshake>(line.trim()) {
                    if hs.ready {
                        let _ = tx.send(format!("http://{}:{}", hs.host, hs.port));
                        ready = true;
                    }
                }
            }
        }
    });
    match rx.recv_timeout(std::time::Duration::from_secs(120)) {
        Ok(url) => Ok((url, child)),
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("bih-server not ready: {}", err))
        }
    }
}

#[derive(Serialize, Clone)]
struct CloseRequest {
    quit: bool,
    files: Vec<String>,
}

fn other_edits(dirty: &Mutex<HashMap<String, Vec<String>>>, label: &str) -> Vec<String> {
    let Ok(map) = dirty.lock() else {
        return vec!["无法确认其他窗口的保存状态".into()];
    };
    let mut files = Vec::new();
    for (key, paths) in map.iter() {
        if key != label {
            files.extend(paths.iter().map(|p| format!("{} · {}", key, p)))
        }
    }
    files.sort();
    files
}

// Only Studio windows handle editor checks, app quit and project commands.
// A read-only board must never keep the sidecar alive after the last Studio closes.
fn is_studio(label: &str) -> bool {
    !label.starts_with(BOARD_PREFIX)
}

fn ensure_studio(label: &str) -> Result<(), String> {
    if is_studio(label) {
        Ok(())
    } else {
        Err("此操作仅限主编辑窗口使用。".into())
    }
}

fn validate_external_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err("链接地址无效。".into());
    }
    if trimmed
        .bytes()
        .any(|b| b < 0x20 || b == 0x7f || b.is_ascii_whitespace())
    {
        return Err("链接地址包含非法字符。".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "链接地址格式无效。".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.host_str().is_none() {
                return Err("链接缺少有效主机名。".into());
            }
            Ok(parsed.to_string())
        }
        "mailto" => Ok(parsed.to_string()),
        _ => Err("仅允许打开 http/https/mailto 链接。".into()),
    }
}

fn is_close_ready(ready: &Mutex<HashSet<String>>, label: &str) -> bool {
    ready.lock().map(|set| set.contains(label)).unwrap_or(false)
}

fn begin_close_ack(pending: &Mutex<HashMap<String, u64>>, label: &str, seq: u64) {
    if let Ok(mut map) = pending.lock() {
        map.insert(label.to_owned(), seq);
    }
}

fn clear_close_ack(pending: &Mutex<HashMap<String, u64>>, label: &str) {
    if let Ok(mut map) = pending.lock() {
        map.remove(label);
    }
}

fn is_close_ack_still_pending(
    pending: &Mutex<HashMap<String, u64>>,
    label: &str,
    seq: u64,
) -> bool {
    pending
        .lock()
        .map(|map| map.get(label) == Some(&seq))
        .unwrap_or(false)
}

fn studios<T>(windows: HashMap<String, T>) -> impl Iterator<Item = T> {
    windows
        .into_iter()
        .filter(|(label, _)| is_studio(label))
        .map(|(_, win)| win)
}

fn focus_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    if window.is_minimized()? {
        window.unminimize()?;
    }
    window.show()?;
    window.set_focus()
}

fn active_studio(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let win = studios(app.webview_windows())
        .max_by_key(|win| (win.is_focused().unwrap_or(false), win.label() == "main"))?;
    // A quit confirmation must be visible even when invoked from the second monitor.
    let _ = focus_window(&win);
    Some(win)
}

// A webview can recover while the native confirmation is visible. A stale
// dialog must never consume a newer close request or discard the user's work.
fn take_close_ack(pending: &Mutex<HashMap<String, u64>>, label: &str, seq: u64) -> bool {
    let Ok(mut map) = pending.lock() else {
        return false;
    };
    if map.get(label) != Some(&seq) {
        return false;
    }
    map.remove(label);
    true
}

fn confirm_unresponsive_close(app: AppHandle, label: String, seq: u64, quit: bool) {
    let Some(state) = app.try_state::<SidecarState>() else {
        return;
    };
    if EXIT_CONFIRMED.load(Ordering::SeqCst)
        || !is_close_ack_still_pending(&state.pending_close_ack, &label, seq)
    {
        return;
    }
    let (message, action) = if quit {
        (
            "无法确认保存状态。强制退出会停止后台任务，所有窗口未保存的更改可能丢失。",
            "强制退出",
        )
    } else {
        (
            "无法确认保存状态。强制关闭可能丢失此窗口未保存的更改。",
            "强制关闭",
        )
    };
    app.dialog()
        .message(message)
        .title("BI Harness Studio 暂无响应")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            action.into(),
            "取消".into(),
        ))
        .show(move |confirmed| {
            let Some(state) = app.try_state::<SidecarState>() else {
                return;
            };
            if !take_close_ack(&state.pending_close_ack, &label, seq) || !confirmed {
                return;
            }
            match close_action(quit, studios(app.webview_windows()).count()) {
                CloseAction::Window => {
                    if let Some(win) = app.get_webview_window(&label) {
                        let _ = win.destroy();
                    }
                }
                CloseAction::CheckQuit => {
                    ask_close(&app, &label, true);
                }
                CloseAction::Exit => {
                    EXIT_CONFIRMED.store(true, Ordering::SeqCst);
                    app.exit(0);
                }
            }
        });
}

fn ask_close(app: &AppHandle, label: &str, quit: bool) -> bool {
    let Some(state) = app.try_state::<SidecarState>() else {
        return false;
    };
    let seq = CLOSE_SEQ.fetch_add(1, Ordering::SeqCst);
    begin_close_ack(&state.pending_close_ack, label, seq);
    let files = if quit {
        other_edits(&state.dirty, label)
    } else {
        Vec::new()
    };
    if !is_close_ready(&state.close_ready, label)
        || app
            .emit_to(label, "bih-close-requested", CloseRequest { quit, files })
            .is_err()
    {
        confirm_unresponsive_close(app.clone(), label.to_owned(), seq, quit);
        return true;
    }
    // A timeout is not consent to discard edits. Use a native fallback even
    // when the Studio webview is too busy to present its own confirmation.
    let app_clone = app.clone();
    let label_owned = label.to_owned();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(CLOSE_ACK_TIMEOUT_SECS));
        confirm_unresponsive_close(app_clone, label_owned, seq, quit);
    });
    true
}

fn pending_count(dirty: &Mutex<HashMap<String, Vec<String>>>) -> Result<usize, String> {
    let map = dirty.lock().map_err(|_| "无法确认所有窗口的保存状态")?;
    Ok(map.values().map(Vec::len).sum())
}

#[tauri::command]
fn pending_editor_count(
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
) -> Result<usize, String> {
    ensure_studio(window.label())?;
    pending_count(&state.dirty)
}

#[tauri::command]
fn window_dirty(
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
    files: Vec<String>,
) -> Result<(), String> {
    ensure_studio(window.label())?;
    if let Ok(mut map) = state.dirty.lock() {
        map.insert(window.label().into(), files);
    }
    Ok(())
}

#[tauri::command]
fn mark_close_handler_ready(
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
) -> Result<(), String> {
    ensure_studio(window.label())?;
    if let Ok(mut set) = state.close_ready.lock() {
        set.insert(window.label().into());
    }
    Ok(())
}

#[tauri::command]
fn ack_close_request(
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
) -> Result<(), String> {
    ensure_studio(window.label())?;
    clear_close_ack(&state.pending_close_ack, window.label());
    Ok(())
}

#[derive(Debug, PartialEq)]
enum CloseAction {
    Window,
    CheckQuit,
    Exit,
}

fn close_action(quit: bool, windows: usize) -> CloseAction {
    if quit {
        CloseAction::Exit
    } else if windows > 1 {
        CloseAction::Window
    } else {
        // Another window closed while this window was awaiting confirmation.
        // A window-only check didn't include running jobs.
        CloseAction::CheckQuit
    }
}

#[tauri::command]
fn confirm_app_exit(app: AppHandle, window: tauri::Window, quit: bool, files: Vec<String>) {
    if !is_studio(window.label()) {
        let _ = window.destroy();
        return;
    }
    if let Some(state) = app.try_state::<SidecarState>() {
        clear_close_ack(&state.pending_close_ack, window.label());
    }
    match close_action(quit, studios(app.webview_windows()).count()) {
        CloseAction::Window => {
            let _ = window.destroy();
        }
        CloseAction::CheckQuit => {
            if !ask_close(&app, window.label(), true) {
                EXIT_CONFIRMED.store(true, Ordering::SeqCst);
                app.exit(0);
            }
        }
        CloseAction::Exit => {
            // A different window may have started another edit while we
            // waited for the backend or the user's decision in this window.
            let latest = other_edits(&app.state::<SidecarState>().dirty, window.label());
            if latest.iter().any(|file| !files.contains(file)) {
                if ask_close(&app, window.label(), true) {
                    return;
                }
            }
            EXIT_CONFIRMED.store(true, Ordering::SeqCst);
            app.exit(0);
        }
    }
}

#[tauri::command]
fn unwatch_folders(
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
) -> Result<(), String> {
    ensure_studio(window.label())?;
    if let Ok(mut map) = state.watchers.lock() {
        map.retain(|key, _| !key.starts_with(&format!("{}:", window.label())));
    }
    Ok(())
}

#[tauri::command]
fn get_backend_connection(
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
    launch: tauri::State<'_, Mutex<LaunchTargets>>,
) -> Result<BackendConnection, String> {
    Ok(BackendConnection {
        base_url: state.base_url.clone(),
        token: state.token.clone(),
        initial_folder: if window.label() == "main" {
            launch.lock().map_err(|_| "无法读取启动文件")?.claim_main()
        } else {
            None
        },
    })
}

fn spawn_studio_window(app: &AppHandle, folder: Option<&str>) -> Result<String, String> {
    let idx = WIN_COUNTER.fetch_add(1, Ordering::SeqCst);
    let label = format!("bih_win_{}", idx);
    let (rel_url, title) = studio_window_target(folder);

    WebviewWindowBuilder::new(app, &label, WebviewUrl::App(PathBuf::from(rel_url)))
        .title(title)
        .inner_size(1420.0, 900.0)
        .min_inner_size(1024.0, 680.0)
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| format!("Failed to open new window: {}", e))?;
    Ok(label)
}

fn studio_window_target(folder: Option<&str>) -> (String, String) {
    let Some(path) = folder else {
        return ("index.html".into(), "BI Harness Studio".into());
    };
    let suffix = Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Workspace");
    (
        format!("index.html?folder={}", url_encode(path)),
        format!("BI Harness Studio — {suffix}"),
    )
}

// WebView2 can deadlock if a synchronous IPC or native event handler
// creates another webview. Keep all three Studio entry points off that thread.
#[tauri::command]
async fn open_folder_window(
    app: AppHandle,
    window: tauri::Window,
    folder_path: String,
) -> Result<String, String> {
    ensure_studio(window.label())?;
    spawn_studio_window(&app, Some(&folder_path))
}

fn board_window_target(project: &str, document: &str) -> Result<(String, String), String> {
    if project.trim().is_empty() || document.trim().is_empty() {
        return Err("请先打开看板。".into());
    }
    // Hex keeps the label valid and distinguishes all (project, document) pairs,
    // including IDs containing separators, without a global window registry.
    let hex = |id: &str| id.bytes().map(|b| format!("{b:02x}")).collect::<String>();
    let label = format!("{BOARD_PREFIX}{}_{}", hex(project), hex(document));
    let url = format!(
        "index.html?display=board&project={}&document={}",
        url_encode(project),
        url_encode(document)
    );
    Ok((label, url))
}

#[tauri::command]
async fn open_board_window(
    app: AppHandle,
    window: tauri::Window,
    project_id: String,
    document_id: String,
) -> Result<String, String> {
    ensure_studio(window.label())?;
    let (label, url) = board_window_target(&project_id, &document_id)?;
    // Serialize look-up and creation for simultaneous clicks from two editors.
    let _guard = BOARD_OPEN.lock().map_err(|_| "无法创建看板窗口。")?;
    if let Some(win) = app.get_webview_window(&label) {
        focus_window(&win).map_err(|e| format!("无法激活看板窗口：{e}"))?;
    } else {
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(PathBuf::from(url)))
            .title("看板 — BI Harness Studio")
            .on_document_title_changed(|win, title| {
                if !title.trim().is_empty() {
                    let _ = win.set_title(&title);
                }
            })
            .inner_size(1200.0, 800.0)
            .min_inner_size(360.0, 240.0)
            .resizable(true)
            .maximizable(true)
            .disable_drag_drop_handler()
            .build()
            .map_err(|e| format!("无法创建看板窗口：{e}"))?;
    }
    Ok(label)
}

fn open_pending_windows(app: &AppHandle) {
    if app.try_state::<SidecarState>().is_none() {
        return;
    }
    let launch = app.state::<Mutex<LaunchTargets>>();
    let pending = match launch.lock() {
        Ok(mut targets) => targets.take_windows(),
        Err(_) => {
            app.dialog().message("无法读取待打开的文件。").show(|_| {});
            return;
        }
    };
    if !pending.is_empty() {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            for target in pending {
                if let Err(error) = spawn_studio_window(&handle, Some(&target)) {
                    handle
                        .dialog()
                        .message(format!("无法打开 {target}：{error}"))
                        .show(|_| {});
                }
            }
        });
    }
}

#[tauri::command]
fn watch_folder(
    app: AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, SidecarState>,
    folder_path: String,
    project_id: String,
) -> Result<(), String> {
    ensure_studio(window.label())?;
    let target = PathBuf::from(&folder_path);
    if !target.is_dir() {
        return Err(format!("Watch target is not a directory: {}", folder_path));
    }
    let mut guard = state
        .watchers
        .lock()
        .map_err(|_| "Watcher lock poisoned".to_string())?;
    let label = window.label().to_owned();
    let watcher_key = format!("{}:{}:{}", label, project_id, folder_path);
    if guard.contains_key(&watcher_key) {
        return Ok(());
    }

    let app_clone = app.clone();
    let pid_clone = project_id.clone();
    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            if let Ok(ev) = res {
                let paths: Vec<String> = ev
                    .paths
                    .iter()
                    .filter(|p| {
                        let s = p.to_string_lossy();
                        !s.contains("/.bih/")
                            && !s.contains("/.studio-runtime/")
                            && !s.contains("/.bih-tmp-")
                            && !s.contains("\\.bih\\")
                            && !s.contains("/.git/")
                            && !s.ends_with(".duckdb")
                            && !s.ends_with(".duckdb.wal")
                    })
                    .map(|p| p.to_string_lossy().to_string())
                    .collect();
                if !paths.is_empty() {
                    let _ = app_clone.emit_to(
                        &label,
                        "bih-fs-changed",
                        FsChangedPayload {
                            project_id: pid_clone.clone(),
                            paths,
                        },
                    );
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| format!("Failed to create FS watcher: {}", e))?;

    watcher
        .watch(&target, RecursiveMode::Recursive)
        .map_err(|e| format!("Failed watching folder {}: {}", folder_path, e))?;
    guard.insert(watcher_key, watcher);
    Ok(())
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

// Receive a binary PNG, never a destination path supplied by a webview.
#[tauri::command]
async fn save_card_png(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    use tauri::ipc::InvokeBody;

    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("截图格式无效".into());
    };
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("截图格式无效".into());
    }
    let name = request
        .headers()
        .get("x-card-name")
        .and_then(|v| v.to_str().ok())
        .filter(|s| {
            s.ends_with(".png")
                && s.len() <= 100
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        })
        .unwrap_or("card.png");
    if let Some(file) = app
        .dialog()
        .file()
        .set_file_name(name)
        .add_filter("PNG", &["png"])
        .blocking_save_file()
    {
        let path = file.into_path().map_err(|err| err.to_string())?;
        if !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("png"))
        {
            return Err("请选择 .png 文件名".into());
        }
        std::fs::write(path, bytes).map_err(|err| err.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn updates_enabled(app: AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty())
}

fn spawn_os_open(url: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut command = Command::new("/usr/bin/open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut cmd = Command::new("rundll32.exe");
        cmd.arg("url.dll,FileProtocolHandler");
        cmd
    };
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = Command::new("xdg-open");
    match command.arg(&url).status() {
        Ok(status) if status.success() => Ok(()),
        _ => Err("无法使用系统浏览器打开链接".to_string()),
    }
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    let validated = validate_external_url(&url)?;
    tauri::async_runtime::spawn_blocking(move || spawn_os_open(validated))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_release_page() -> Result<(), String> {
    const RELEASES: &str = "https://github.com/oursecondspace24/bi-harness/releases";
    tauri::async_runtime::spawn_blocking(|| {
        spawn_os_open(RELEASES.to_string()).map_err(|_| "无法打开正式发布页".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn restart_updated_app(app: AppHandle, window: tauri::Window) -> Result<(), String> {
    ensure_studio(window.label())?;
    let state = app.state::<SidecarState>();
    if pending_count(&state.dirty)? > 0 {
        return Err("仍有未保存的内容，请先保存再重启。".into());
    }
    EXIT_CONFIRMED.store(true, Ordering::SeqCst);
    state.terminate_sidecar();
    app.restart();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launch = LaunchTargets::from_args(std::env::args_os().skip(1).map(PathBuf::from));
    let app = tauri::Builder::default()
        .manage(Mutex::new(launch))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            get_backend_connection,
            save_card_png,
            updates_enabled,
            pending_editor_count,
            open_external_url,
            open_release_page,
            restart_updated_app,
            open_folder_window,
            open_board_window,
            watch_folder,
            unwatch_folders,
            window_dirty,
            mark_close_handler_ready,
            ack_close_request,
            confirm_app_exit
        ])
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. }
                if is_studio(window.label()) && !EXIT_CONFIRMED.load(Ordering::SeqCst) =>
            {
                let is_last = studios(window.app_handle().webview_windows()).count() <= 1;
                if ask_close(window.app_handle(), window.label(), is_last) {
                    api.prevent_close();
                } else if is_last {
                    EXIT_CONFIRMED.store(true, Ordering::SeqCst);
                }
            }
            WindowEvent::Destroyed => {
                if let Some(state) = window.try_state::<SidecarState>() {
                    if let Ok(mut d) = state.dirty.lock() {
                        d.remove(window.label());
                    }
                    if let Ok(mut w) = state.watchers.lock() {
                        w.retain(|k, _| !k.starts_with(&format!("{}:", window.label())));
                    }
                    if let Ok(mut r) = state.close_ready.lock() {
                        r.remove(window.label());
                    }
                    clear_close_ack(&state.pending_close_ack, window.label());
                }
            }
            _ => {}
        })
        .setup(|app| {
            let runtime = app.path().resource_dir()?.join("runtime");
            let bundled = runtime.join("prompts/system_prompt.md").is_file();
            let ws_root = if bundled {
                runtime
            } else {
                resolve_workspace_root()
            };
            let data = if bundled {
                app.path().app_data_dir()?
            } else {
                ws_root.clone()
            };
            std::fs::create_dir_all(&data)?;
            let token = generate_session_token();
            let (base_url, child) =
                spawn_sidecar(&ws_root, &token, bundled, &data).map_err(std::io::Error::other)?;
            app.manage(SidecarState {
                base_url,
                token,
                child: Mutex::new(Some(child)),
                watchers: Mutex::new(HashMap::new()),
                dirty: Mutex::new(HashMap::new()),
                close_ready: Mutex::new(HashSet::new()),
                pending_close_ack: Mutex::new(HashMap::new()),
            });
            let open_folder_item = MenuItemBuilder::with_id("open_folder", "打开分析目录...")
                .accelerator("CmdOrCtrl+O")
                .build(app)?;
            let new_win_item = MenuItemBuilder::with_id("new_window", "新建窗口")
                .accelerator("CmdOrCtrl+Shift+N")
                .build(app)?;
            // Native macOS Quit calls terminate: directly, bypassing the
            // application-wide unsaved work and background job check.
            let quit_item = MenuItemBuilder::with_id("quit_app", "退出 BI Harness Studio")
                .accelerator("CmdOrCtrl+Q")
                .build(app)?;

            let file_menu = SubmenuBuilder::new(app, "文件")
                .item(&open_folder_item)
                .item(&new_win_item)
                .separator()
                .item(&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?)
                .build()?;

            let edit_menu = SubmenuBuilder::new(app, "编辑")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?;

            let app_menu = SubmenuBuilder::new(app, "BI Harness Studio")
                .about(None)
                .separator()
                .hide()
                .hide_others()
                .show_all()
                .separator()
                .item(&quit_item)
                .build()?;

            let menu = MenuBuilder::new(app)
                .items(&[&app_menu, &file_menu, &edit_menu])
                .build()?;
            app.set_menu(menu)?;

            app.on_menu_event(|app_handle, event| match event.id().as_ref() {
                "quit_app" => app_handle.exit(0),
                "open_folder" => {
                    if let Some(win) = active_studio(app_handle) {
                        let _ = app_handle.emit_to(win.label(), "bih-menu-open-folder", ());
                    }
                }
                "new_window" => {
                    let handle = app_handle.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(error) = spawn_studio_window(&handle, None) {
                            handle.dialog().message(error).show(|_| {});
                        }
                    });
                }
                _ => {}
            });

            Ok(())
        })
        .build(app_context())
        .expect("error while building BI Harness Studio Tauri app");

    app.run(|app_handle, event| {
        if let RunEvent::Ready = event {
            open_pending_windows(app_handle);
        }
        #[cfg(target_os = "macos")]
        if let RunEvent::Opened { ref urls } = event {
            if let Ok(mut targets) = app_handle.state::<Mutex<LaunchTargets>>().lock() {
                targets.add_finder_urls(urls);
            }
            open_pending_windows(app_handle);
        }
        if let RunEvent::ExitRequested { ref api, .. } = event {
            if !EXIT_CONFIRMED.load(Ordering::SeqCst) {
                if let Some(win) = active_studio(app_handle) {
                    if ask_close(app_handle, win.label(), true) {
                        api.prevent_exit();
                    } else {
                        EXIT_CONFIRMED.store(true, Ordering::SeqCst);
                    }
                }
            }
        }
        if let RunEvent::Exit = event {
            if let Some(st) = app_handle.try_state::<SidecarState>() {
                st.terminate_sidecar();
            }
        }
    });
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recheck_jobs_when_window_becomes_last() {
        assert_eq!(close_action(false, 2), CloseAction::Window);
        assert_eq!(close_action(false, 1), CloseAction::CheckQuit);
        assert_eq!(close_action(true, 1), CloseAction::Exit);
        assert_eq!(close_action(true, 2), CloseAction::Exit);
    }

    #[test]
    fn update_checks_include_other_windows() {
        let dirty = Mutex::new(HashMap::new());
        assert_eq!(pending_count(&dirty), Ok(0));
        dirty
            .lock()
            .unwrap()
            .insert("main".into(), vec!["one.md".into()]);
        dirty
            .lock()
            .unwrap()
            .insert("win2".into(), vec!["one.md".into(), "另存看板".into()]);
        assert_eq!(pending_count(&dirty), Ok(3));
        assert_eq!(other_edits(&dirty, "win2"), vec!["main · one.md"]);
        dirty.lock().unwrap().remove("win2");
        assert_eq!(pending_count(&dirty), Ok(1));
        assert!(other_edits(&dirty, "main").is_empty());
    }

    #[test]
    fn board_windows_are_unique_and_roundtrip_their_document_scope() {
        let (project, document) = ("含空格 #?&%+", "board_预算/收入");
        let (label, url) = board_window_target(project, document).unwrap();
        assert!(!is_studio(&label));
        assert!(label
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_'));
        assert_eq!(label, board_window_target(project, document).unwrap().0);
        assert_ne!(label, board_window_target("other", document).unwrap().0);
        assert_ne!(label, board_window_target(project, "other").unwrap().0);
        assert_ne!(
            board_window_target("a_b", "c").unwrap().0,
            board_window_target("a", "b_c").unwrap().0
        );
        assert!(board_window_target("", "d").is_err());
        assert!(board_window_target("p", "  ").is_err());
        let url = tauri::Url::parse(&format!("tauri://localhost/{url}")).unwrap();
        let scope: HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(scope.len(), 3);
        assert_eq!(scope["display"], "board");
        assert_eq!(scope["project"], project);
        assert_eq!(scope["document"], document);
    }

    #[test]
    fn read_only_displays_do_not_mask_the_last_studio_window() {
        let board = board_window_target("project", "board").unwrap().0;
        let mut windows = HashMap::from([
            ("main".to_string(), 1),
            ("bih_win_2".to_string(), 2),
            (board, 3),
        ]);
        assert_eq!(
            close_action(false, studios(windows.clone()).count()),
            CloseAction::Window
        );
        windows.remove("main");
        assert_eq!(studios(windows.clone()).collect::<Vec<_>>(), vec![2]);
        assert_eq!(
            close_action(false, studios(windows).count()),
            CloseAction::CheckQuit
        );
    }

    #[test]
    fn studio_windows_preserve_folder_and_new_window_opens_empty() {
        assert_eq!(
            studio_window_target(None),
            ("index.html".into(), "BI Harness Studio".into())
        );
        let path = "项目/报表 +#%.bihx";
        let (target, title) = studio_window_target(Some(path));
        let url = tauri::Url::parse(&format!("https://localhost/{target}")).unwrap();
        assert_eq!(url.query_pairs().next().unwrap().1, path);
        assert_eq!(title, "BI Harness Studio — 报表 +#%.bihx");
    }

    #[test]
    fn window_query_roundtrips_special_characters() {
        let name = "/含空格 路径/收入#预算+30%&费用.BIHX";
        let url = tauri::Url::parse(&format!(
            "tauri://localhost/index.html?folder={}",
            url_encode(name)
        ))
        .unwrap();
        let (key, value) = url.query_pairs().next().unwrap();
        assert_eq!(key, "folder");
        assert_eq!(value, name);
    }

    #[test]
    fn external_url_validation_allows_only_safe_schemes() {
        assert_eq!(
            validate_external_url("https://example.com/docs?q=1").unwrap(),
            "https://example.com/docs?q=1"
        );
        assert_eq!(
            validate_external_url("http://127.0.0.1:8765/preview-doc/abc/r.html").unwrap(),
            "http://127.0.0.1:8765/preview-doc/abc/r.html"
        );
        assert_eq!(
            validate_external_url("mailto:bi@example.com").unwrap(),
            "mailto:bi@example.com"
        );
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
        assert!(validate_external_url("   ").is_err());
    }

    #[test]
    fn studio_guard_and_close_ack_lifecycle() {
        assert!(ensure_studio("main").is_ok());
        assert!(ensure_studio("bih_win_1").is_ok());
        assert!(ensure_studio("bih_board_70_64").is_err());

        let ready = Mutex::new(HashSet::new());
        assert!(!is_close_ready(&ready, "main"));
        ready.lock().unwrap().insert("main".into());
        assert!(is_close_ready(&ready, "main"));

        let pending = Mutex::new(HashMap::new());
        begin_close_ack(&pending, "main", 7);
        assert!(is_close_ack_still_pending(&pending, "main", 7));
        assert!(!is_close_ack_still_pending(&pending, "main", 8));
        clear_close_ack(&pending, "main");
        assert!(!is_close_ack_still_pending(&pending, "main", 7));
    }

    #[test]
    fn native_close_decision_is_single_use_and_invalidated_by_ack_or_new_request() {
        let pending = Mutex::new(HashMap::new());
        begin_close_ack(&pending, "main", 1);
        begin_close_ack(&pending, "main", 2);
        assert!(!take_close_ack(&pending, "main", 1));
        assert!(take_close_ack(&pending, "main", 2));
        assert!(!take_close_ack(&pending, "main", 2));
        begin_close_ack(&pending, "main", 3);
        clear_close_ack(&pending, "main");
        assert!(!take_close_ack(&pending, "main", 3));
    }

    #[test]
    fn csp_allows_srcdoc_inline_scripts_without_auto_hashes() {
        let raw = include_str!("../tauri.conf.json");
        let cfg: serde_json::Value = serde_json::from_str(raw).unwrap();
        let security = &cfg["app"]["security"];
        let csp = security["csp"]
            .as_str()
            .expect("explicit CSP must be configured");
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("script-src 'self' 'unsafe-inline'"));
        assert!(csp.contains("object-src 'none'"));
        assert!(csp.contains("base-uri 'none'"));

        // Tauri's automatic script-src/style-src sha256/nonce injection silently
        // disables 'unsafe-inline' per CSP2/3, which blanks srcdoc HtmlCards in WKWebView.
        let disabled = &security["dangerousDisableAssetCspModification"];
        let disables_directive = |dir: &str| {
            disabled.as_bool() == Some(true)
                || disabled
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(dir)))
        };
        assert!(
            disables_directive("script-src"),
            "script-src asset CSP modification must be disabled for srcdoc HtmlCard iframes"
        );
        assert!(
            disables_directive("style-src"),
            "style-src asset CSP modification must be disabled for srcdoc HtmlCard iframes"
        );

        let ctx = app_context();
        let key = tauri::utils::assets::AssetKey::from("index.html");
        let injected: Vec<_> = ctx.assets().csp_hashes(&key).collect();
        assert!(
            injected.is_empty(),
            "Tauri must not inject script/style CSP hashes into index.html: {injected:?}"
        );
        if let Some(html_bytes) = ctx.assets().get(&key) {
            let html = String::from_utf8_lossy(&html_bytes);
            assert!(
                !html.contains("__TAURI_SCRIPT_NONCE__") && !html.contains("__TAURI_STYLE_NONCE__"),
                "index.html must not contain Tauri CSP nonce placeholders"
            );
        }
    }
}
