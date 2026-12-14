"""Tests for controlled `py run` sandbox: hypothesis check, RO main DB, RW scratch DB, stdout breaker, AST guard."""

from __future__ import annotations

from pathlib import Path
import pytest

from bi_harness.core.errors import HarnessError, SandboxViolationError
from bi_harness.sandbox.runner import run_python_sandbox


def test_py_run_requires_hypothesis_and_blocks_protected_paths(saas_project, tmp_path: Path):
    ws, proj, _ = saas_project
    s_ok = tmp_path / "ok.py"
    s_ok.write_text("print('hi')\n", encoding="utf-8")

    with pytest.raises(HarnessError):
        run_python_sandbox(ws, proj, script_path=str(s_ok), hypothesis="   ")

    s_shared = tmp_path / "bad_shared.py"
    s_shared.write_text("open('shared/INDEX.md', 'w').write('hacked')\n", encoding="utf-8")
    with pytest.raises(SandboxViolationError):
        run_python_sandbox(ws, proj, script_path=str(s_shared), hypothesis="Attempt forbidden write")


def test_py_run_readonly_main_rw_scratch_and_stdout_circuit_breaker(saas_project, tmp_path: Path):
    ws, proj, _ = saas_project

    # 1. Attempting to mutate main workspace.duckdb must fail!
    s_mut = tmp_path / "mutate_main.py"
    s_mut.write_text("con.execute('DROP TABLE raw_orders')\n", encoding="utf-8")
    res_mut = run_python_sandbox(ws, proj, script_path=str(s_mut), hypothesis="Verify main DB is read-only")
    assert res_mut["status"] == "error"
    assert res_mut["exit_code"] != 0

    # 2. Reading main + writing scratch table + artifact + triggering stdout circuit breaker
    s_probe = tmp_path / "probe.py"
    s_probe.write_text(
        """
cnt = con.execute("SELECT COUNT(*) FROM raw_orders").fetchone()[0]
con.execute("CREATE OR REPLACE TABLE scratch.sandbox_summary AS SELECT ? AS total_orders", [cnt])
(ARTIFACT_DIR / "summary.txt").write_text(f"orders={cnt}", encoding="utf-8")
for i in range(250):
    print(f"row_{i}: sample_detail_payload_text_to_trigger_breaker")
""",
        encoding="utf-8",
    )
    res = run_python_sandbox(ws, proj, script_path=str(s_probe), hypothesis="Check order count and scratch write")
    assert res["status"] == "ok"
    assert res["stdout_truncated"] is True
    assert "STDOUT CIRCUIT BREAKER TRIGGERED" in res["stdout"]
    assert res["stdout_log"] is not None and Path(res["stdout_log"]).exists()
    assert any("summary.txt" in f for f in res["created_files"])
    assert proj.runs_log_path.exists()
