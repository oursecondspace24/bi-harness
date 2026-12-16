"""Security, privacy, sandbox, approval, and crash regression tests for BI Harness Studio 0.2.10."""

from __future__ import annotations

import asyncio
import base64
from dataclasses import replace
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent.approvals import ApprovalBroker, classify_tool_category, current_session
from bi_harness.agent.llm_config import (
    llm_auth_headers,
    resolve_effective_llm_config,
    save_llm_settings,
)
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.workspace import Workspace
from bi_harness.doc.renderer import _safe_rich, _sanitize_svg_raw
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page import documents, external, models
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app
from bi_harness.views.manager import list_views, upsert_view


def test_local_http_csrf_host_and_origin_protection(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    app = create_app(isolated_workspace)
    client = TestClient(app)

    # 1. Cross-origin Origin header must be rejected with 403
    r_evil = client.post(
        "/api/settings/global",
        headers={"Origin": "https://evil.example", "Content-Type": "application/json"},
        content='{"mcp_client": true}',
    )
    assert r_evil.status_code == 403

    # 2. Opaque Origin: null (sandboxed iframe / file://) must be rejected with 403
    r_null = client.post(
        "/api/settings/global",
        headers={"Origin": "null", "Content-Type": "application/json"},
        content='{"mcp_client": true}',
    )
    assert r_null.status_code == 403

    # 3. Sec-Fetch-Site: cross-site must be rejected with 403
    r_sfs = client.post(
        "/api/settings/global",
        headers={"Sec-Fetch-Site": "cross-site", "Content-Type": "application/json"},
        content='{"mcp_client": true}',
    )
    assert r_sfs.status_code == 403

    # 4. DNS rebinding Host header must be rejected with 403
    r_host = client.get("/api/projects", headers={"Host": "attacker.evil.com:8765"})
    assert r_host.status_code == 403

    # 5. CORS-simple text/plain POST to JSON API must be rejected with 415
    r_plain = client.post(
        "/api/settings/global",
        headers={"Host": "127.0.0.1:8765", "Origin": "http://127.0.0.1:8765", "Content-Type": "text/plain"},
        content='{"mcp_client": true}',
    )
    assert r_plain.status_code == 415

    # 6. Legitimate loopback Origin + application/json succeeds
    r_ok = client.post(
        "/api/settings/global",
        headers={"Host": "127.0.0.1:8765", "Origin": "http://127.0.0.1:8765", "Content-Type": "application/json"},
        content='{"default_editor": "code"}',
    )
    assert r_ok.status_code == 200


def test_sidecar_token_rejected_on_html_and_preview_ticket_works(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch
):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    token = "sidecar-secret-token-0210"
    app = create_app(isolated_workspace, auth_token=token)
    client = TestClient(app)
    auth = {"Authorization": f"Bearer {token}"}

    folder = tmp_path / "proj_ws"
    folder.mkdir()
    (folder / "note.html").write_text("<html><body><h1>Hi</h1><script>1</script></body></html>", encoding="utf-8")
    pid = client.post("/api/workspaces/open", json={"path": str(folder), "initialize": True}, headers=auth).json()[
        "project_id"
    ]

    # Query-string ?token= must NEVER authenticate HTML preview / raw file routes
    assert client.get(f"/api/projects/{pid}/files/raw?path=note.html&token={token}").status_code == 401
    assert client.get(f"/api/projects/{pid}/exports/report.html?preview=1&token={token}").status_code == 401
    assert client.get(f"/api/projects/{pid}/docs/d1/preview?token={token}").status_code == 401

    # Bearer-authenticated raw HTML must carry sandbox CSP + attachment + nosniff
    r_raw = client.get(f"/api/projects/{pid}/files/raw", params={"path": "note.html"}, headers=auth)
    assert r_raw.status_code == 200
    assert "sandbox" in r_raw.headers.get("content-security-policy", "")
    assert "allow-same-origin" not in r_raw.headers.get("content-security-policy", "")
    assert r_raw.headers.get("x-content-type-options") == "nosniff"
    assert "attachment" in r_raw.headers.get("content-disposition", "")

    # Preview ticket mints a token-free loopback URL with strict sandbox CSP
    r_ticket = client.post(
        "/api/preview-tickets",
        json={"project_id": pid, "kind": "file", "path": "note.html"},
        headers=auth,
    )
    assert r_ticket.status_code == 200
    ticket_url = r_ticket.json()["url"]
    assert token not in ticket_url
    assert ticket_url.startswith("/preview-doc/")

    r_prev = client.get(ticket_url)
    assert r_prev.status_code == 200
    assert "<h1>Hi</h1>" in r_prev.text
    csp = r_prev.headers.get("content-security-policy", "")
    assert "sandbox" in csp
    assert "allow-same-origin" not in csp
    assert r_prev.headers.get("x-content-type-options") == "nosniff"


def test_llm_override_base_url_never_leaks_saved_api_key_and_supports_keyless_local(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch
):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)

    save_llm_settings(
        isolated_workspace,
        {
            "protocol": "openai",
            "base_url": "https://api.openai.com/v1",
            "api_key": "sk-secret-saved-key-999",
            "model": "gpt-4.1",
        },
    )

    # Changing base_url via override MUST NOT inherit the saved API key
    cfg_hijack = resolve_effective_llm_config(
        isolated_workspace,
        {"mode": "manual", "base_url": "https://attacker.tld/v1", "model": "gpt-4.1"},
    )
    assert cfg_hijack.api_key == ""
    assert "Authorization" not in llm_auth_headers(cfg_hijack)

    # Keyless local endpoint (e.g. Ollama / vLLM) is supported without API key
    status = save_llm_settings(
        isolated_workspace,
        {
            "protocol": "openai",
            "base_url": "http://127.0.0.1:11434/v1",
            "clear_api_key": True,
            "model": "qwen2.5:14b",
        },
    )
    assert status["configured"] is True
    assert status["manual"]["has_api_key"] is False
    cfg_local = resolve_effective_llm_config(isolated_workspace)
    assert cfg_local.base_url == "http://127.0.0.1:11434/v1"
    assert cfg_local.api_key == ""
    assert "Authorization" not in llm_auth_headers(cfg_local)


def test_bihx_v3_reference_excluded_from_export_and_overview_survives_missing_views(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch
):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    ws = isolated_workspace
    project_dir = tmp_path / "proj"
    project_dir.mkdir()
    proj = ws.open_folder(project_dir, initialize=True)
    doc_id = documents.create_draft(ws, proj, "Privacy Board", [])["document_id"]
    doc = documents.document(proj, doc_id)

    secret_csv = doc.root / "secret.csv"
    secret_csv.write_text("id,secret_name\n1,TOP_SECRET_CUSTOMER_XYZ\n", encoding="utf-8")
    public_csv = doc.root / "public.csv"
    public_csv.write_text("id,label\n1,PUBLIC_ITEM_ABC\n", encoding="utf-8")

    models.ingest(ws, doc, secret_csv, "secret_tbl")
    models.upsert(ws, doc, "secret_view", "SELECT id, secret_name FROM secret_tbl")
    models.ingest(ws, doc, public_csv, "public_tbl")

    pm = PageManager(ws, doc)
    pm.upsert_widget(
        widget_id="w_secret",
        spec={"title": "Secret", "type": "data_table", "query": {"view": "secret_view", "columns": ["secret_name"]}},
    )
    pm.upsert_widget(
        widget_id="w_public",
        spec={"title": "Public", "type": "data_table", "query": {"view": "public_tbl", "columns": ["label"]}},
    )

    # Only pack public_tbl as snapshot; keep secret_tbl as reference-only!
    st = external.status(ws, doc)
    pub_src = next(s for s in st["sources"] if s["filename"] == "public.csv")
    external.pack(ws, doc, "snapshot", [pub_src["source_id"]], st["revision"])

    # Author-side snapshot & wasm export MUST NOT leak TOP_SECRET_CUSTOMER_XYZ
    snap_res = export_page(ws, doc, mode="snapshot", allow_pii=True)
    snap_html = Path(snap_res["output_path"]).read_text(encoding="utf-8")
    assert "TOP_SECRET_CUSTOMER_XYZ" not in snap_html
    assert "PUBLIC_ITEM_ABC" in snap_html
    assert "secret_view" in snap_res["omitted_datasets"]

    wasm_res = export_page(ws, doc, mode="wasm", allow_pii=True)
    wasm_html = Path(wasm_res["output_path"]).read_text(encoding="utf-8")
    assert "TOP_SECRET_CUSTOMER_XYZ" not in wasm_html
    assert "secret_view" in wasm_res["omitted_datasets"]

    # Save .bihx and reopen as receiver (secret_view is missing from DuckDB)
    pkg = tmp_path / "shared.bihx"
    documents.save(ws, doc, pkg)
    with zipfile.ZipFile(pkg) as z:
        dash_css = z.read("runtime/dashboard.css").decode("utf-8")
        assert len(dash_css) > 10_000 and "--bih-bg" in dash_css
    opened = documents.open_file(ws, pkg)
    peer_proj = ws.get_project(opened["project_id"])
    peer_doc = documents.document(peer_proj, opened["document_id"])

    # list_views & /overview MUST NOT crash with CatalogException
    views = list_views(peer_doc)
    secret_v = next(v for v in views if v["view"] == "secret_view")
    assert secret_v["active_in_db"] is False
    assert secret_v.get("missing") is True

    app = create_app(ws)
    client = TestClient(app)
    r_ov = client.get(f"/api/projects/{opened['project_id']}/overview", params={"document_id": opened["document_id"]})
    assert r_ov.status_code == 200

    # Receiver export MUST also succeed without CatalogException
    peer_export = export_page(ws, peer_doc, mode="wasm", allow_pii=True)
    assert Path(peer_export["output_path"]).exists()


def test_run_python_saves_png_and_sanitizes_env(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    monkeypatch.setenv("BIH_AUTH_TOKEN", "leaked-token-should-strip")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-leaked-should-strip")
    folder = tmp_path / "py_ws"
    folder.mkdir()
    proj = isolated_workspace.open_folder(folder, initialize=True)
    fsm = DirectorySandbox(isolated_workspace, proj)

    tiny_png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )
    code = (
        "import os, pathlib, sys, types\n"
        "assert 'BIH_AUTH_TOKEN' not in os.environ, 'BIH_AUTH_TOKEN leaked'\n"
        "assert 'OPENAI_API_KEY' not in os.environ, 'OPENAI_API_KEY leaked'\n"
        "fake_mpl = types.ModuleType('matplotlib')\n"
        "fake_plt = types.ModuleType('matplotlib.pyplot')\n"
        "class _Fig:\n"
        f"    def savefig(self, p, **kw): pathlib.Path(p).write_bytes({tiny_png!r})\n"
        "fake_plt.get_fignums = lambda: [1]\n"
        "fake_plt.figure = lambda n: _Fig()\n"
        "fake_plt.close = lambda *a: None\n"
        "fake_mpl.pyplot = fake_plt\n"
        "sys.modules['matplotlib'] = fake_mpl\n"
        "sys.modules['matplotlib.pyplot'] = fake_plt\n"
        "print('PY_OK')\n"
    )
    res = fsm.run_python(code)
    assert res["status"] == "ok", res.get("stderr")
    assert "PY_OK" in res["stdout"]
    assert len(res["images"]) == 1
    assert res["images"][0]["filename"].endswith(".png")


def test_delete_path_blocks_extra_root_and_path_traversals(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    main_dir = tmp_path / "main"
    extra_dir = tmp_path / "extra_mount"
    main_dir.mkdir()
    extra_dir.mkdir()
    (extra_dir / "keep.txt").write_text("safe", encoding="utf-8")

    proj = isolated_workspace.open_folder(main_dir, initialize=True)
    proj = replace(proj, extra_roots=(extra_dir,))
    fsm = DirectorySandbox(isolated_workspace, proj)
    extra_alias = next(iter(fsm.extra_map.keys()))

    with pytest.raises(HarnessError):
        fsm.delete_path(f"@{extra_alias}/.")
    assert extra_dir.exists() and (extra_dir / "keep.txt").exists()

    pm = PageManager(isolated_workspace, proj)
    pm.init_page(template="explore", theme="exec_brief")
    with pytest.raises(HarnessError):
        pm.set_insight(slot_id="../../escape", markdown="nope")
    # Valid insight in fresh folder creates insights/ directory cleanly
    pm.set_insight(slot_id="exec_summary", markdown="Valid summary")
    assert (proj.insights_dir / "exec_summary.md").read_text(encoding="utf-8") == "Valid summary"

    cm = CatalogManager(isolated_workspace, proj)
    with pytest.raises((HarnessError, ValueError)):
        cm.delete_item("themes", "../../escape")

    ctx = ContextManager(isolated_workspace)
    with pytest.raises(HarnessError):
        ctx.approve_proposal("../../escape")
    with pytest.raises(HarnessError):
        ctx.reject_proposal("../../escape")


def test_conserve_sql_injection_blocked(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    folder = tmp_path / "sql_ws"
    folder.mkdir()
    proj = isolated_workspace.open_folder(folder, initialize=True)
    csv_path = folder / "t.csv"
    csv_path.write_text("id,amt\n1,10\n", encoding="utf-8")
    from bi_harness.data.ingest import ingest_data

    ingest_data(isolated_workspace, proj, source=str(csv_path), table_name="t")

    malicious_sql = (
        "-- @grain: id\n"
        "-- @conserve: 1) FROM t; CREATE TABLE pwned(x INT); --\n"
        "SELECT id, amt FROM t\n"
    )
    res = upsert_view(isolated_workspace, proj, view_name="v_bad", sql_text=malicious_sql)
    conservation = res.get("audit", {}).get("conservation") or res.get("conservation") or []
    assert conservation and conservation[0].get("error")
    from bi_harness.data.duckdb_conn import list_relations, open_project_db

    with open_project_db(proj, read_only=True) as con:
        rel_names = {r["name"] for r in list_relations(con)}
    assert "pwned" not in rel_names


def test_zip_bomb_actual_decompressed_size_blocked(isolated_workspace: Workspace, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    monkeypatch.setattr(documents, "_MAX_UNPACKED_BYTES", 1024)
    bomb = tmp_path / "bomb.bihx"
    with zipfile.ZipFile(bomb, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", '{"format_version": 3, "title": "Bomb", "datasets": []}')
        z.writestr("dashboard.json", '{"title": "Bomb", "widgets": []}')
        z.writestr("datasets/big.parquet", b"\x00" * 50_000)

    with pytest.raises(HarnessError):
        documents.open_file(isolated_workspace, bomb)


def test_approval_bucket_split_and_clear_session_allows():
    broker = ApprovalBroker()
    sid = "sess_0210"
    tok = current_session.set(sid)
    try:
        assert classify_tool_category("sql_run") == "data_exec"
        assert classify_tool_category("py_run_file") == "python_exec"
        assert classify_tool_category("terminal_run") == "shell_exec"

        # Session allow on data_exec must NOT auto-approve python_exec or shell_exec
        assert broker.needs_approval("p", "sql_run", "strict") is True
        req = broker.create_request(
            project_id="p",
            tool_name="sql_run",
            args={"sql": "SELECT 1"},
            summary="Run SQL",
        )
        assert req.single_use is False
        assert broker.resolve(req.approval_id, decision="allow_category_session")["ok"] is True
        assert broker.needs_approval("p", "sql_run", "strict") is False
        assert broker.needs_approval("p", "py_run_file", "strict") is True
        assert broker.needs_approval("p", "terminal_run", "strict") is True

        # Single-use tools (terminal_run / fs_delete) reject category session allow
        term_req = broker.create_request(
            project_id="p",
            tool_name="terminal_run",
            args={"command": "echo hi"},
            summary="Run shell",
        )
        assert term_req.single_use is True
        assert broker.resolve(term_req.approval_id, decision="allow_category_session")["ok"] is False
        assert broker.resolve(term_req.approval_id, decision="allow_once")["ok"] is True
        assert broker.needs_approval("p", "terminal_run", "strict") is True

        # Clearing session allows restores approval prompt for data_exec
        broker.clear_session_allows("p", sid)
        assert broker.needs_approval("p", "sql_run", "strict") is True
    finally:
        current_session.reset(tok)


def test_doc_renderer_sanitizes_rich_text_and_svg():
    cleaned = _safe_rich(
        'Check <strong>bold</strong> <script>alert(1)</script> <img src=x onerror=alert(1)> '
        '<a href="javascript:alert(1)">bad</a> <a href="https://example.com">good</a>'
    )
    assert "<script" not in cleaned
    assert "onerror" not in cleaned
    assert "javascript:" not in cleaned
    assert "<strong>bold</strong>" in cleaned
    assert 'href="https://example.com"' in cleaned

    svg = _sanitize_svg_raw(
        '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">'
        "<script>alert(2)</script>"
        "<foreignObject><body>bad</body></foreignObject>"
        '<rect x="0" y="0" width="10" height="10" onclick="alert(3)"/>'
        "</svg>"
    )
    assert "<script" not in svg
    assert "onload" not in svg
    assert "onclick" not in svg
    assert "foreignObject" not in svg
    assert "<rect" in svg


@pytest.mark.asyncio
async def test_target_subcard_flows_into_scoped_turn_context(isolated_workspace: Workspace):
    import json

    from bi_harness.agent.job_manager import AgentJobManager
    from bi_harness.agent.runner import turn_scope
    from bi_harness.core.storage import replace_json
    from bi_harness.page import documents

    proj = isolated_workspace.init_project("subcard_ref")
    draft = documents.create_draft(isolated_workspace, proj, "成交看板", [])
    doc = documents.document(proj, draft["document_id"])
    page = json.loads(doc.page_path.read_text(encoding="utf-8"))
    page["widgets"] = [
        {
            "id": "deal_card",
            "type": "html",
            "title": "企业版成交分析看板",
            "html": '<div data-bih-subcard="kpi_gmv" data-bih-title="GMV">¥201.45万</div>',
            "span": 12,
        }
    ]
    replace_json(doc.page_path, page)

    captured_scopes: list[dict | None] = []

    async def fake_runner(*args, **kwargs):
        captured_scopes.append(turn_scope.get())
        yield {"type": "done", "status": "ok", "assistant_message": "ok", "tool_calls": []}

    mgr = AgentJobManager()
    job = mgr.start_job(
        isolated_workspace,
        doc,
        message="拆解一下这个指标的同比变化",
        target_widget_id="deal_card",
        target_subcard={"id": "kpi_gmv", "title": "GMV", "summary": "GMV ¥201.45万 同比 +39.7%"},
        runner_fn=fake_runner,
    )
    assert job.task is not None
    await job.task
    assert len(captured_scopes) == 1
    scope = captured_scopes[0]
    assert scope is not None
    assert scope["target_widget_id"] == "deal_card"
    assert scope["target_subcard"] == {
        "id": "kpi_gmv",
        "title": "GMV",
        "summary": "GMV ¥201.45万 同比 +39.7%",
    }
