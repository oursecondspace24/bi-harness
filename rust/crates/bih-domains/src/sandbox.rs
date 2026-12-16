//! Controlled Python exploration sandbox (read-only main DB, rw scratch DB, stdout circuit breaker).
//! Mirrors `bi_harness.sandbox.runner`.

use crate::fs::find_host_python;
use bih_core::env::sanitized_subprocess_env;
use bih_core::{utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BLOCKED_PATTERNS: &[&str] = &[
    "os.system(",
    "subprocess.",
    "shutil.rmtree(",
    "socket.",
];

pub fn run_python_sandbox(
    _workspace: &Workspace,
    project: &ProjectPaths,
    script_path: &Path,
    hypothesis: &str,
) -> HarnessResult<Value> {
    if !script_path.is_file() {
        return Err(HarnessError::not_found(format!(
            "脚本文件不存在: {}",
            script_path.display()
        )));
    }
    let code = fs::read_to_string(script_path)?;
    for pat in BLOCKED_PATTERNS {
        if code.contains(pat) {
            return Err(HarnessError::sandbox_violation(format!(
                "沙箱拒绝执行高风险调用: {pat}"
            )));
        }
    }
    let python = find_host_python()
        .ok_or_else(|| HarnessError::new("未在本机找到可用的 python3 解释器"))?;

    let mut cmd = Command::new(&python);
    cmd.arg("-u")
        .arg(script_path)
        .current_dir(&project.root)
        .env_clear()
        .envs(sanitized_subprocess_env(None))
        .env("BIH_DUCKDB_PATH", project.duckdb_path().to_string_lossy().as_ref())
        .env("BIH_SCRATCH_DB_PATH", project.scratch_duckdb_path().to_string_lossy().as_ref())
        .env("BIH_READ_ONLY", "1")
        .env("MPLBACKEND", "Agg")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| HarnessError::new(format!("启动 Python 沙箱失败: {e}")))?;
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    timed_out = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(HarnessError::new(e.to_string())),
        }
    }
    let output = child
        .wait_with_output()
        .map_err(|e| HarnessError::new(e.to_string()))?;
    let raw_stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let truncated = raw_stdout.len() > 24_000;
    let stdout: String = raw_stdout.chars().take(24_000).collect();
    let exit_code = output.status.code().unwrap_or(if timed_out { 124 } else { -1 });

    // Append run record to runs.jsonl
    let record = json!({
        "at": utc_now_iso(),
        "script": script_path.to_string_lossy(),
        "hypothesis": hypothesis,
        "exit_code": exit_code,
        "timed_out": timed_out,
    });
    if let Some(parent) = project.runs_log_path().parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(project.runs_log_path())
    {
        let _ = writeln!(f, "{}", record);
    }

    Ok(json!({
        "status": if exit_code == 0 && !timed_out { "ok" } else { "error" },
        "hypothesis": hypothesis,
        "exit_code": exit_code,
        "timed_out": timed_out,
        "stdout": stdout,
        "stdout_truncated": truncated,
        "stderr": stderr.chars().take(12_000).collect::<String>(),
    }))
}
