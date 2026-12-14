"""Tests for BI Harness v4 Phase A: Open-Folder, Directory Sandbox, Global ~/.bi-harness/, Auth Token & Approvals."""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi.testclient import TestClient

from bi_harness.agent.approvals import ApprovalBroker
from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.core.workspace import Workspace
from bi_harness.server.app import create_app


def test_open_folder_zero_pollution_and_legacy_compat(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    app = create_app(isolated_workspace)
    client = TestClient(app)

    # 1. Arbitrary fresh analyst folder with a local CSV
    analyst_dir = tmp_path / "q4_revenue_review"
    analyst_dir.mkdir()
    (analyst_dir / "sales.csv").write_text("dt,region,rev\n2026-10-01,East,1200\n2026-10-02,West,800\n", encoding="utf-8")

    r_open = client.post("/api/workspaces/open", json={"path": str(analyst_dir), "initialize": False})
    assert r_open.status_code == 200
    body = r_open.json()
    fid = body["project_id"]
    assert body["layout"] == "folder"
    assert body["initialized"] is False
    assert not (analyst_dir / ".bih").exists()

    # Reading overview & tree on uninitialized folder must NOT pollute the folder
    r_ov = client.get(f"/api/projects/{fid}/overview")
    assert r_ov.status_code == 200
    assert r_ov.json()["initialized"] is False
    assert not (analyst_dir / ".bih").exists()
    assert not (analyst_dir / "memory").exists()

    r_tree = client.get(f"/api/projects/{fid}/files/tree")
    assert r_tree.status_code == 200
    assert any(n["name"] == "sales.csv" and n["kind"] == "data" for n in r_tree.json()["nodes"])

    # 2. Path traversal must be strictly blocked
    r_esc = client.get(f"/api/projects/{fid}/files/read", params={"path": "../../etc/passwd"})
    assert r_esc.status_code >= 400
    assert "Access denied" in r_esc.text

    # 3. Zero-copy preview of CSV directly in opened folder
    r_prev = client.post(f"/api/projects/{fid}/files/preview-data", json={"path": "sales.csv", "limit": 10})
    assert r_prev.status_code == 200
    pv = r_prev.json()
    assert pv["row_count"] == 2
    assert pv["columns"] == ["dt", "region", "rev"]

    # 4. Write SQL file & run SQL directly against relative CSV path
    r_w = client.post(
        f"/api/projects/{fid}/files/write",
        json={"path": "scripts/check.sql", "content": "SELECT region, SUM(rev) AS total_rev FROM read_csv_auto('sales.csv') GROUP BY 1 ORDER BY 2 DESC"},
    )
    assert r_w.status_code == 200
    assert (analyst_dir / "scripts" / "check.sql").exists()

    r_sql = client.post(
        f"/api/projects/{fid}/files/run-sql",
        json={"sql": "SELECT SUM(rev) AS total_rev FROM read_csv_auto('sales.csv')", "read_only": True},
    )
    assert r_sql.status_code == 200
    assert r_sql.json()["rows"][0]["total_rev"] == 2000

    # 5. Run Python snippet in folder context emitting a bih_show table -> initializes .bih/ + .bih/.gitignore cleanly
    r_py = client.post(
        f"/api/projects/{fid}/files/run-python",
        json={
            "code": (
                "import duckdb\n"
                "rel = duckdb.sql(\"SELECT * FROM read_csv_auto('sales.csv')\")\n"
                "rows = rel.fetchall()\n"
                "print('TOTAL=', sum(r[2] for r in rows))\n"
                "bih_show(rel, 'Sales Sample')\n"
            )
        },
    )
    assert r_py.status_code == 200
    py_res = r_py.json()
    assert py_res["status"] == "ok", py_res.get("stderr")
    assert "TOTAL= 2000" in py_res["stdout"]
    assert len(py_res["tables"]) == 1
    assert (analyst_dir / ".bih" / ".gitignore").exists()
    assert (analyst_dir / ".bih" / "state.json").exists()

    # 5b. Zero-copy multi-sheet Excel preview works without pandas
    import openpyxl

    wb = openpyxl.Workbook()
    ws1 = wb.active
    ws1.title = "Orders"
    ws1.append(["id", "amt"])
    ws1.append([1, 500])
    ws2 = wb.create_sheet("Summary")
    ws2.append(["metric", "val"])
    ws2.append(["total", 500])
    wb.save(analyst_dir / "report.xlsx")
    r_xl = client.post(f"/api/projects/{fid}/files/preview-data", json={"path": "report.xlsx", "sheet": "Summary"})
    assert r_xl.status_code == 200
    assert r_xl.json()["sheets"] == ["Orders", "Summary"]
    assert r_xl.json()["active_sheet"] == "Summary"
    assert r_xl.json()["rows"][0]["val"] == 500

    # 6. Legacy project opened via open_folder keeps canonical project_id & layout='legacy'
    leg = isolated_workspace.init_project("legacy_demo", title="Legacy Board")
    r_leg = client.post("/api/workspaces/open", json={"path": str(leg.root)})
    assert r_leg.status_code == 200
    assert r_leg.json()["project_id"] == "legacy_demo"
    assert r_leg.json()["layout"] == "legacy"

    # 7. Recent workspaces persisted in BIH_HOME
    r_rec = client.get("/api/workspaces/recent")
    assert r_rec.status_code == 200
    assert len(r_rec.json()["workspaces"]) >= 2


def test_global_settings_two_tier_skills_and_mcp_masking(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    bih_home = tmp_path / "bih_home"
    monkeypatch.setenv("BIH_HOME", str(bih_home))
    app = create_app(isolated_workspace)
    client = TestClient(app)

    # Create a team shared knowledge repo with shared/INDEX.md + skills/team_audit/SKILL.md
    team_repo = tmp_path / "team_bi_repo"
    (team_repo / "shared").mkdir(parents=True)
    (team_repo / "shared" / "INDEX.md").write_text("# 团队口径\n- 核心营收统一不含税", encoding="utf-8")
    (team_repo / "skills" / "team_audit").mkdir(parents=True)
    (team_repo / "skills" / "team_audit" / "SKILL.md").write_text("# 团队稽核技能\n自动校验含税口径", encoding="utf-8")

    r_g = client.post(
        "/api/settings/global",
        json={"shared_knowledge_dir": str(team_repo), "default_permission_mode": "auto_write"},
    )
    assert r_g.status_code == 200
    assert any(s["name"] == "team_audit" and s["scope"] == "global" for s in r_g.json()["skills"])

    # Per-folder inherit_global_calibers toggle controls whether team INDEX.md enters prompt
    fdir = tmp_path / "isolated_biz"
    fdir.mkdir()
    fid = client.post("/api/workspaces/open", json={"path": str(fdir), "initialize": True}).json()["project_id"]
    p = isolated_workspace.get_project(fid)
    assert "核心营收统一不含税" in build_system_prompt(isolated_workspace, p)

    client.post(f"/api/projects/{fid}/settings", json={"inherit_global_calibers": False})
    assert "核心营收统一不含税" not in build_system_prompt(isolated_workspace, p)

    # MCP server secret env values must be masked in GET responses
    r_mcp = client.post(
        "/api/mcp/servers",
        json={
            "servers": {
                "demo_tda": {
                    "command": "python3",
                    "args": ["-m", "demo"],
                    "env": {"API_TOKEN": "super-secret-token-xyz-9999"},
                    "enabled": True,
                }
            }
        },
    )
    assert r_mcp.status_code == 200
    assert "super-secret-token-xyz-9999" not in r_mcp.text
    assert "demo_tda" in client.get("/api/mcp/servers").json()["servers"]


def test_sidecar_token_auth_and_approval_broker_and_stream_chat(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    token = "tok_test_sidecar_secret_32bytes"
    app = create_app(isolated_workspace, auth_token=token)
    client = TestClient(app)

    # Health is open, API routes require Bearer or ?token=
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/projects").status_code == 401
    assert client.get("/api/projects", headers={"Authorization": f"Bearer {token}"}).status_code == 200
    assert client.get(f"/api/projects?token={token}").status_code == 200

    # Streaming chat endpoint works cleanly even when unconfigured (streams assistant_delta + done)
    p = isolated_workspace.init_project("stream_demo", title="流式渲染测试")
    r_stream = client.post(
        f"/api/projects/{p.project_id}/chat/stream",
        headers={"Authorization": f"Bearer {token}"},
        json={"message": "你好"},
    )
    assert r_stream.status_code == 200
    assert "assistant_delta" in r_stream.text
    assert '"type": "done"' in r_stream.text

    # 3-Mode HITL ApprovalBroker behavior
    broker = ApprovalBroker()
    assert broker.needs_approval("p1", "fs_read", "strict") is False
    assert broker.needs_approval("p1", "fs_write", "strict") is True
    assert broker.needs_approval("p1", "fs_write", "auto_write") is False
    assert broker.needs_approval("p1", "py_run_file", "auto_write") is True
    assert broker.needs_approval("p1", "py_run_file", "auto_all") is False

    async def _test_async_approval():
        req = broker.create_request(project_id="p1", tool_name="py_run_file", summary="Run test.py", args={})
        waiter = asyncio.create_task(broker.wait_for_decision(req, timeout_sec=5.0))
        await asyncio.sleep(0.02)
        res = broker.resolve(req.approval_id, decision="allow_category_session", feedback="ok")
        assert res["ok"] is True
        dec = await waiter
        assert dec["decision"] == "allow_category_session"
        assert broker.needs_approval("p1", "py_run_file", "strict") is False

    asyncio.run(_test_async_approval())
