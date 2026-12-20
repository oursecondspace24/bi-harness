//! Controlled Python exploration sandbox (read-only main DB, rw scratch DB, stdout circuit breaker).
//! Mirrors `bi_harness.sandbox.runner`.

use crate::fs::find_host_python;
use bih_core::env::sanitized_subprocess_env;
use bih_core::{utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BLOCKED_PATTERNS: &[&str] = &["os.system(", "subprocess.", "shutil.rmtree(", "socket."];

pub(crate) struct ScriptOutput {
    pub exit_code: i32,
    pub timed_out: bool,
    pub stdout: String,
    pub stdout_truncated: bool,
    pub stderr: String,
}

// Read at most four UTF-8 bytes per character plus a truncation sentinel.
// Keep draining excess output so Python cannot block writing to a full pipe.
fn drain(mut pipe: impl Read, limit: usize) -> io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    pipe.by_ref()
        .take((limit * 4 + 1) as u64)
        .read_to_end(&mut bytes)?;
    io::copy(&mut pipe, &mut io::sink())?;
    let decoded = String::from_utf8_lossy(&bytes);
    let mut chars = decoded.chars();
    let text = chars.by_ref().take(limit).collect();
    Ok((text, chars.next().is_some()))
}

pub(crate) fn capture_python(
    cmd: &mut Command,
    timeout: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
) -> HarnessResult<ScriptOutput> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| HarnessError::new(format!("启动 Python 失败: {e}")))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let out = std::thread::spawn(move || drain(stdout, stdout_limit));
    let err = std::thread::spawn(move || drain(stderr, stderr_limit));
    let deadline = Instant::now() + timeout;
    let (status, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (status, false),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            Ok(None) => {
                let _ = child.kill();
                break (child.wait()?, true);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.into());
            }
        }
    };
    let read_error = |_| HarnessError::new("读取 Python 输出失败");
    let (stdout, stdout_truncated) = out.join().map_err(read_error)??;
    let (stderr, _) = err.join().map_err(read_error)??;
    Ok(ScriptOutput {
        exit_code: if timed_out {
            124
        } else {
            status.code().unwrap_or(-1)
        },
        timed_out,
        stdout,
        stdout_truncated,
        stderr,
    })
}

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
    let python =
        find_host_python().ok_or_else(|| HarnessError::new("未在本机找到可用的 python3 解释器"))?;

    let mut cmd = Command::new(&python);
    cmd.arg("-u")
        .arg(script_path)
        .current_dir(&project.root)
        .env_clear()
        .envs(sanitized_subprocess_env(None))
        .env(
            "BIH_DUCKDB_PATH",
            project.duckdb_path().to_string_lossy().as_ref(),
        )
        .env(
            "BIH_SCRATCH_DB_PATH",
            project.scratch_duckdb_path().to_string_lossy().as_ref(),
        )
        .env("BIH_READ_ONLY", "1")
        .env("MPLBACKEND", "Agg");

    let ScriptOutput {
        stdout,
        stderr,
        stdout_truncated,
        exit_code,
        timed_out,
    } = capture_python(&mut cmd, Duration::from_secs(60), 24_000, 12_000)?;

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
        "stdout_truncated": stdout_truncated,
        "stderr": stderr,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_output_counts_unicode_characters() {
        assert_eq!(drain("示例".as_bytes(), 2).unwrap(), ("示例".into(), false));
        assert_eq!(
            drain("示例文".as_bytes(), 2).unwrap(),
            ("示例".into(), true)
        );
    }

    #[test]
    fn drains_both_pipes_before_waiting_for_python() {
        let Some(python) = find_host_python() else {
            return;
        };
        let mut cmd = Command::new(python);
        cmd.args([
            "-c",
            "import sys; print('a'*1048576); print('b'*1048576,file=sys.stderr)",
        ]);
        let result = capture_python(&mut cmd, Duration::from_secs(5), 100, 80).unwrap();
        assert!(!result.timed_out);
        assert_eq!(result.exit_code, 0);
        assert_eq!(result.stdout, "a".repeat(100));
        assert_eq!(result.stderr, "b".repeat(80));
        assert!(result.stdout_truncated);
    }
}
