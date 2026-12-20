//! Native Rust `bih-server` binary entry point (`serve`, `mcp`, and core CLI subcommands).

use axum::body::Body;
use axum::http::Request;
use axum::ServiceExt;
use bih_agent::build_system_prompt;
use bih_core::{set_local_server, HarnessError, StateManager, Workspace};
use bih_db::{ingest_data, list_views, refresh_all_views, upsert_view};
use bih_domains::{discover_relationships, reconcile_metrics, SkillManager};
use bih_mcp::run_stdio_mcp_server;
use bih_page::export::{export_with_options, ExportOptions};
use bih_page::{documents, models, PageManager};
use bih_server::build_app;
use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use tokio::net::TcpListener;

#[derive(Parser)]
#[command(name = "bih-server", version, about = "BI Harness native Rust backend")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the HTTP/SSE API server (compatible with Tauri sidecar protocol)
    Serve {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8765)]
        port: u16,
        #[arg(long = "dir", short = 'd')]
        directory: Option<String>,
        #[arg(long)]
        workspace: Option<PathBuf>,
        #[arg(long)]
        token_stdin: bool,
        #[arg(long)]
        sidecar: bool,
    },
    /// Start the BI Harness Studio MCP Server over stdio
    Mcp {
        #[arg(long, default_value = "stdio")]
        transport: String,
    },
    /// Print the assembled live Agent System Prompt
    Prompt {
        #[arg(long, short = 'p')]
        project: Option<String>,
    },
    /// Project management
    Project {
        #[command(subcommand)]
        action: ProjectAction,
    },
    /// Data ingestion
    Data {
        #[command(subcommand)]
        action: DataAction,
    },
    /// View modeling
    View {
        #[command(subcommand)]
        action: ViewAction,
    },
    /// Data audit
    Audit {
        #[command(subcommand)]
        action: AuditAction,
    },
    /// Page inspection & export
    Page {
        #[command(subcommand)]
        action: PageAction,
    },
    /// Domain skills
    Skill {
        #[command(subcommand)]
        action: SkillAction,
    },
    /// Two-phase HITL gate
    Gate {
        #[command(subcommand)]
        action: GateAction,
    },
}

#[derive(Subcommand)]
enum ProjectAction {
    List,
    Init {
        project_id: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, default_value = "")]
        description: String,
    },
}

#[derive(Subcommand)]
enum DataAction {
    Ingest {
        source: String,
        #[arg(long)]
        table: String,
        #[arg(long)]
        sheet: Option<String>,
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
        #[arg(long, default_value = "replace")]
        mode: String,
        #[arg(long)]
        revision: Option<String>,
    },
}

#[derive(Subcommand)]
enum ViewAction {
    List {
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
    },
    Upsert {
        view_name: String,
        #[arg(long)]
        sql_file: PathBuf,
        #[arg(long)]
        strict: bool,
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
        #[arg(long)]
        revision: Option<String>,
    },
    RefreshAll {
        #[arg(long)]
        strict: bool,
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
    },
}

#[derive(Subcommand)]
enum AuditAction {
    Discover {
        #[arg(long)]
        tables: Option<String>,
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
    },
    Reconcile {
        #[arg(long)]
        left: String,
        #[arg(long)]
        right: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        metric: String,
        #[arg(long)]
        right_key: Option<String>,
        #[arg(long)]
        right_metric: Option<String>,
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
    },
}

#[derive(Subcommand)]
enum PageAction {
    Inspect {
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
    },
    Export {
        #[arg(long, default_value = "snapshot")]
        mode: String,
        #[arg(long, default_value = "inline")]
        wasm_runtime: String,
        #[arg(long)]
        with_lineage: bool,
        /// Explicitly authorize inclusion of potentially sensitive columns.
        #[arg(long)]
        allow_pii: bool,
        #[arg(long, short = 'o')]
        output: Option<PathBuf>,
        #[arg(long, short = 'p')]
        project: Option<String>,
        #[arg(long)]
        document_id: Option<String>,
    },
}

#[derive(Subcommand)]
enum SkillAction {
    List,
    Load { skill_name: String },
}

#[derive(Subcommand)]
enum GateAction {
    Status {
        #[arg(long, short = 'p')]
        project: Option<String>,
    },
}

fn print_guarded(res: Result<Value, HarnessError>) {
    match res {
        Ok(v) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string())
            );
        }
        Err(e) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&e.to_payload())
                    .unwrap_or_else(|_| json!({"error": true, "message": e.message}).to_string())
            );
            std::process::exit(1);
        }
    }
}

#[cfg(unix)]
fn spawn_parent_watchdog() {
    let orig_ppid = std::os::unix::process::parent_id();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(250));
        let cur = std::os::unix::process::parent_id();
        if cur == 1 || cur != orig_ppid {
            std::process::exit(0);
        }
    });
}

#[cfg(not(unix))]
fn spawn_parent_watchdog() {}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();

    // Never pollute stdout when running stdio MCP!
    let log_level = match &cli.command {
        Commands::Serve { sidecar: true, .. } | Commands::Mcp { .. } => "warn",
        _ => "info",
    };
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(log_level)),
        )
        .with_writer(io::stderr)
        .init();

    match cli.command {
        Commands::Serve {
            host,
            port,
            directory,
            workspace,
            token_stdin,
            sidecar,
        } => {
            let auth_token = if token_stdin {
                let mut line = String::new();
                io::stdin().lock().read_line(&mut line)?;
                let trimmed = line.trim().to_string();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            } else {
                std::env::var("BIH_AUTH_TOKEN")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            };

            let ws = Workspace::new(workspace.as_deref());
            let mut opened_id: Option<String> = None;
            let mut initial_folder: Option<String> = None;
            if let Some(dir) = directory {
                let expanded = bih_core::expand_tilde(Path::new(&dir));
                let target = std::fs::canonicalize(&expanded).unwrap_or(expanded);
                let target_str = target.to_string_lossy().to_string();
                initial_folder = Some(target_str);
                let is_bihx = target.is_file()
                    && target
                        .extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("bihx"));
                if !is_bihx {
                    let p = ws.open_folder_opts(&target, false, true)?;
                    opened_id = Some(p.project_id);
                }
            }

            set_local_server(true);
            let meta_file = ws.server_meta_file.clone();
            let has_token = auth_token.is_some();
            let (service, state) = build_app(ws, auth_token, initial_folder);

            let addr: SocketAddr = format!("{host}:{port}").parse()?;
            let listener = TcpListener::bind(addr).await?;
            let bound = listener.local_addr()?;
            let actual_port = bound.port();
            state.set_port(actual_port);

            let notify_url: Value = if sidecar || has_token {
                Value::Null
            } else {
                json!(format!("http://{host}:{actual_port}/api/internal/notify"))
            };
            let meta_payload = json!({
                "host": host,
                "port": actual_port,
                "notify_url": notify_url,
                "opened_folder_id": opened_id,
            });
            if let Some(parent) = meta_file.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(&meta_file, meta_payload.to_string());

            if sidecar || port == 0 {
                let handshake = json!({
                    "ready": true,
                    "host": host,
                    "port": actual_port,
                    "folder_id": opened_id,
                });
                let mut out = io::stdout().lock();
                writeln!(out, "{handshake}")?;
                out.flush()?;
            } else {
                tracing::info!("bih-server listening on http://{bound}");
            }

            if sidecar {
                spawn_parent_watchdog();
            }

            let make_svc =
                ServiceExt::<Request<Body>>::into_make_service_with_connect_info::<SocketAddr>(
                    service,
                );
            axum::serve(listener, make_svc).await?;
        }

        Commands::Mcp { transport } => {
            if transport != "stdio" {
                eprintln!("Unsupported MCP transport: {transport} (only stdio is supported)");
                std::process::exit(1);
            }
            let ws = Workspace::new(None);
            if let Err(e) = run_stdio_mcp_server(ws) {
                eprintln!("{}", e.message);
                std::process::exit(1);
            }
        }

        Commands::Prompt { project } => {
            let ws = Workspace::new(None);
            let p = project.as_deref().and_then(|pid| ws.get_project(pid).ok());
            println!("{}", build_system_prompt(&ws, p.as_ref(), "bi", "direct"));
        }

        Commands::Project { action } => {
            let ws = Workspace::new(None);
            match action {
                ProjectAction::List => {
                    print_guarded(Ok(json!({ "projects": ws.discover_projects() })));
                }
                ProjectAction::Init {
                    project_id,
                    title,
                    description,
                } => {
                    print_guarded(
                        ws.init_project(&project_id, title.as_deref(), &description)
                            .map(|p| {
                                json!({
                                    "status": "ok",
                                    "project_id": p.project_id,
                                    "root": p.root.to_string_lossy(),
                                })
                            }),
                    );
                }
            }
        }

        Commands::Data { action } => {
            let ws = Workspace::new(None);
            match action {
                DataAction::Ingest {
                    source,
                    table,
                    sheet,
                    project,
                    document_id,
                    mode,
                    revision,
                } => {
                    let did = document_id.unwrap_or_default();
                    let res = models::scope(&ws, project.as_deref(), &did).and_then(|p| {
                        if !p.document_id.is_empty() {
                            models::ingest(
                                &ws,
                                &p,
                                &source,
                                &table,
                                sheet.as_deref(),
                                &mode,
                                revision.as_deref(),
                                None,
                                None,
                                None,
                            )
                        } else {
                            ingest_data(&p, Path::new(&source), &table, sheet.as_deref())
                        }
                    });
                    print_guarded(res);
                }
            }
        }

        Commands::View { action } => {
            let ws = Workspace::new(None);
            match action {
                ViewAction::List {
                    project,
                    document_id,
                } => {
                    let did = document_id.unwrap_or_default();
                    print_guarded(
                        models::scope(&ws, project.as_deref(), &did)
                            .and_then(|p| list_views(&p))
                            .map(|views| json!({ "views": views })),
                    );
                }
                ViewAction::Upsert {
                    view_name,
                    sql_file,
                    strict,
                    project,
                    document_id,
                    revision,
                } => {
                    let did = document_id.unwrap_or_default();
                    let res = models::scope(&ws, project.as_deref(), &did).and_then(|p| {
                        if !p.document_id.is_empty() {
                            let sql = std::fs::read_to_string(&sql_file)?;
                            models::upsert(
                                &ws,
                                &p,
                                &view_name,
                                &sql,
                                strict,
                                revision.as_deref(),
                            )
                        } else {
                            upsert_view(&ws, &p, &view_name, None, Some(&sql_file), strict)
                        }
                    });
                    print_guarded(res);
                }
                ViewAction::RefreshAll {
                    strict,
                    project,
                    document_id,
                } => {
                    let did = document_id.unwrap_or_default();
                    let res = models::scope(&ws, project.as_deref(), &did)
                        .and_then(|p| refresh_all_views(&ws, &p, strict));
                    print_guarded(res);
                }
            }
        }

        Commands::Audit { action } => {
            let ws = Workspace::new(None);
            match action {
                AuditAction::Discover {
                    tables,
                    project,
                    document_id,
                } => {
                    let did = document_id.unwrap_or_default();
                    let tvec: Option<Vec<String>> = tables.map(|s| {
                        s.split(',')
                            .map(|x| x.trim().to_string())
                            .filter(|x| !x.is_empty())
                            .collect()
                    });
                    print_guarded(
                        models::scope(&ws, project.as_deref(), &did)
                            .and_then(|p| discover_relationships(&ws, &p, tvec.as_deref())),
                    );
                }
                AuditAction::Reconcile {
                    left,
                    right,
                    key,
                    metric,
                    right_key,
                    right_metric,
                    project,
                    document_id,
                } => {
                    let did = document_id.unwrap_or_default();
                    print_guarded(models::scope(&ws, project.as_deref(), &did).and_then(|p| {
                        reconcile_metrics(
                            &ws,
                            &p,
                            &left,
                            &right,
                            &key,
                            &metric,
                            right_key.as_deref(),
                            right_metric.as_deref(),
                            None,
                            false,
                        )
                    }));
                }
            }
        }

        Commands::Page { action } => {
            let ws = Workspace::new(None);
            match action {
                PageAction::Inspect {
                    project,
                    document_id,
                } => {
                    let did = document_id.unwrap_or_default();
                    print_guarded(
                        models::scope(&ws, project.as_deref(), &did)
                            .and_then(|p| PageManager::new(&ws, p).inspect_page()),
                    );
                }
                PageAction::Export {
                    mode,
                    wasm_runtime,
                    with_lineage,
                    allow_pii,
                    output,
                    project,
                    document_id,
                } => {
                    let did = document_id.unwrap_or_default();
                    let options = ExportOptions {
                        mode,
                        wasm_runtime,
                        with_lineage,
                        allow_pii,
                        ..Default::default()
                    };
                    print_guarded(
                        models::scope(&ws, project.as_deref(), &did)
                            .and_then(|p| export_with_options(&ws, &p, output, &options)),
                    );
                }
            }
        }

        Commands::Skill { action } => {
            let ws = Workspace::new(None);
            match action {
                SkillAction::List => {
                    print_guarded(Ok(json!({ "skills": SkillManager::new(&ws, None).list_skills() })));
                }
                SkillAction::Load { skill_name } => {
                    print_guarded(SkillManager::new(&ws, None).load_skill(&skill_name));
                }
            }
        }

        Commands::Gate { action } => {
            let ws = Workspace::new(None);
            match action {
                GateAction::Status { project } => {
                    print_guarded(ws.get_project_opt(project.as_deref()).map(|p| {
                        let sm = StateManager::new(p);
                        json!({ "state": sm.load_state(), "decisions": sm.get_decisions() })
                    }));
                }
            }
        }
    }

    let _ = documents::listing;
    Ok(())
}
