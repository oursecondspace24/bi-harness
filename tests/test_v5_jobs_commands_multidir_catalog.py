"""Unit & API tests for BI Harness v5:
- Multi-directory workspaces (auto-ID, primary + extra roots, traversal guard, DuckDB inspect)
- Persisted UI layout state (project navigation, hidden resource panel)
- 4-layer declarative BI Catalog (Theme / Template / Module / Custom Component DSL + offline export)
- Concurrent background AgentJobManager (multi-workbench, event replay, /grill-me, /plan, cancel)
- /btw isolated side question + /compact archiving & token estimation
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bi_harness.agent.compactor import estimate_context_usage
from bi_harness.agent.job_manager import AgentJobManager, parse_slash_command
from bi_harness.core.errors import HarnessError, StaticContractError
from bi_harness.core.global_config import load_ui_state, save_ui_state
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app


def test_ui_state_defaults_to_chat_with_files_collapsed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    st = load_ui_state()
    assert st["left_panel"] == "files"
    assert st["right_panel"] == "files"
    assert not st["right_open"] and not st["preview_open"]
    assert st["left_width"] >= 200
    assert st["right_width"] >= 300

    saved = save_ui_state({"left_panel": "workspaces", "left_width": 310, "right_panel": "catalog", "right_width": 440})
    assert saved["left_panel"] == "workspaces"
    assert saved["left_width"] == 310
    assert saved["right_panel"] == "catalog"
    assert saved["right_width"] == 440
    assert load_ui_state()["right_panel"] == "catalog"


def test_multi_dir_workspace_auto_id_and_sandbox_isolation(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    dir_a = tmp_path / "sales_main"
    dir_b = tmp_path / "finance_extra"
    outside = tmp_path / "secret_outside"
    dir_a.mkdir()
    dir_b.mkdir()
    outside.mkdir()

    (dir_a / "orders.csv").write_text("id,rev\n1,100\n2,250\n", encoding="utf-8")
    (dir_b / "cost.csv").write_text("id,cost\n1,40\n2,90\n", encoding="utf-8")
    (outside / "secret.txt").write_text("top-secret", encoding="utf-8")

    proj = isolated_workspace.create_multi_dir_workspace(
        title="Q4 经营多目录分析",
        dirs=[str(dir_a), str(dir_b)],
        description="主目录销售 + 附加目录财务",
    )
    assert proj.project_id.startswith("fld_")
    assert proj.root == dir_a.resolve()
    assert len(proj.extra_roots) == 1
    assert proj.extra_roots[0] == dir_b.resolve()

    sb = DirectorySandbox(isolated_workspace, proj)
    tree = sb.list_tree()
    assert len(tree["roots"]) == 2
    assert tree["roots"][0]["is_primary"] is True
    assert tree["roots"][1]["is_primary"] is False
    alias = tree["roots"][1]["alias"]

    # Read from primary and extra root via @alias
    r1 = sb.read_file("orders.csv")
    assert "250" in r1["content"]
    r2 = sb.read_file(f"@{alias}/cost.csv")
    assert "90" in r2["content"]

    # Path traversal outside both roots must fail
    with pytest.raises(HarnessError):
        sb.read_file("../secret_outside/secret.txt")
    with pytest.raises(HarnessError):
        sb.read_file(f"@{alias}/../secret_outside/secret.txt")

    # Inspect .duckdb safely
    sql_res = sb.run_sql("CREATE TABLE t_check AS SELECT 1 AS a, 2 AS b; SELECT * FROM t_check;")
    assert sql_res["row_count"] == 1
    db_info = sb.inspect_duckdb_file(".bih/workspace.duckdb")
    assert db_info["status"] == "ok"
    assert any(t["name"] == "t_check" for t in db_info["relations"])


def test_four_layer_bi_catalog_validation_and_export(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    proj = isolated_workspace.init_project("cat_demo", title="扩展组件验收")
    StateManager(proj).approve_gate(decisions={}, approved_by="tester", skipped=True)

    # Seed simple data table
    sb = DirectorySandbox(isolated_workspace, proj)
    sb.run_sql("CREATE TABLE kpi_src AS SELECT 12345.6 AS rev, 0.86 AS rate, '华东区' AS region;")

    cm = CatalogManager(isolated_workspace, proj)

    # 1. Custom Theme
    theme_res = cm.upsert_theme(
        {
            "id": "sage_paper",
            "name": "鼠尾草纸感",
            "color_scheme": "light",
            "palette": ["#2f6f5e", "#5b8e7d", "#8cb369", "#f4a259", "#bc4b51", "#3d5a80"],
            "tokens": {
                "bg": "#f6f7f4",
                "surface": "#ffffff",
                "surfaceMuted": "#eef2ec",
                "border": "#dce3da",
                "text": "#1b241f",
                "textMuted": "#5c6b62",
                "accent": "#2f6f5e",
                "accentStrong": "#1f4e42",
                "positive": "#2a7f62",
                "negative": "#c44536",
                "warning": "#d97706",
                "gridLine": "#e3e9e1",
            },
        },
        scope="global",
    )
    assert theme_res["status"] == "ok"

    # Reject invalid non-hex color
    with pytest.raises(Exception):
        cm.upsert_theme(
            {
                "id": "bad_theme",
                "name": "Bad",
                "palette": ["red", "#111111", "#222222", "#333333"],
                "tokens": {
                    "bg": "#ffffff",
                    "surface": "#ffffff",
                    "surfaceMuted": "#ffffff",
                    "border": "#ffffff",
                    "text": "#000000",
                    "textMuted": "#333333",
                    "accent": "#111111",
                    "accentStrong": "#222222",
                    "positive": "#11aa11",
                    "negative": "#aa1111",
                    "warning": "#aaaa11",
                    "gridLine": "#eeeeee",
                },
            }
        )

    # 2. Custom Declarative Component DSL (safe)
    comp_res = cm.upsert_component(
        {
            "id": "exec_scorecard",
            "name": "达成评分卡",
            "default_span": 6,
            "layout": {
                "kind": "stack",
                "gap": 8,
                "children": [
                    {"kind": "badge", "label": "核心指标", "tone": "accent"},
                    {"kind": "metric", "label": "累计营收", "field": "rev", "format": "currency", "size": "lg"},
                    {"kind": "progress", "label": "目标达成率", "field": "rate", "target_value": 1.0, "tone": "positive"},
                    {"kind": "text", "template": "重点大区：{region}，当前达成 {rate:percent}"},
                ],
            },
        },
        scope="project",
    )
    assert comp_res["status"] == "ok"

    # Reject XSS / script injection in custom component DSL
    with pytest.raises(StaticContractError):
        cm.upsert_component(
            {
                "id": "evil_comp",
                "name": "Evil",
                "layout": {"kind": "text", "template": "<script>alert(1)</script>"},
            }
        )

    # 3. Custom Module preset & Custom Template
    mod_res = cm.upsert_module(
        {
            "id": "scorecard_card",
            "name": "营收达成卡模块",
            "kind": "widget",
            "widgets": [
                {
                    "id": "w_scorecard",
                    "type": "custom_component",
                    "title": "经营达成概览",
                    "span": 6,
                    "component_id": "exec_scorecard",
                    "query": {"view": "kpi_src"},
                }
            ],
        },
        scope="global",
    )
    assert mod_res["status"] == "ok"

    # 4. Initialize page using custom theme + insert module + export HTML
    pm = PageManager(isolated_workspace, proj)
    pm.init_page(template="monitor", theme="sage_paper", title="自定义主题与组件验收")
    widgets = cm.instantiate_module("scorecard_card", section="01", section_title="自定义组件区")
    for w in widgets:
        pm.upsert_widget(widget_id=w["id"], spec=w)

    # Export snapshot and confirm custom theme + custom component are embedded
    exp = export_page(isolated_workspace, proj, mode="snapshot", with_lineage=False)
    html_text = Path(exp["output_path"]).read_text(encoding="utf-8")
    assert '"sage_paper"' in html_text
    assert '"exec_scorecard"' in html_text
    assert '"custom_theme"' in html_text
    assert '"custom_components"' in html_text


def test_background_concurrent_agent_jobs_replay_and_interactive_prompts(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    p1 = isolated_workspace.init_project("wb_alpha", title="工作台 A")
    p2 = isolated_workspace.init_project("wb_beta", title="工作台 B")

    assert parse_slash_command("/plan 重建营收视图") == ("plan", "重建营收视图")
    assert parse_slash_command("/grill-me 对齐留存口径") == ("grill", "对齐留存口径")
    assert parse_slash_command("/goal 完成对账并生成看板") == ("goal", "完成对账并生成看板")
    assert parse_slash_command("先分析差异，再用 /plan 制定实现步骤") == (
        "plan",
        "先分析差异，再用 制定实现步骤",
    )
    assert parse_slash_command("请和我一起 /grill-me 确认业务口径") == (
        "grill",
        "请和我一起 确认业务口径",
    )
    assert parse_slash_command("目标：/goal 两个表的差异核对") == ("goal", "目标：两个表的差异核对")
    assert parse_slash_command("URL https://example.test/plan remains a URL") == (
        "normal",
        "URL https://example.test/plan remains a URL",
    )
    for url in ("https:/plan", "HTTPS:/goal", "ftp:/grill-me", "file:/plan", "mailto:/goal"):
        assert parse_slash_command(url) == ("normal", url)
    assert parse_slash_command("提到 /btw 和 /compact 的文档") == (
        "normal",
        "提到 /btw 和 /compact 的文档",
    )
    assert parse_slash_command("/btw 什么是 ARPU") == ("btw", "什么是 ARPU")
    assert parse_slash_command("/compact 保留口径") == ("compact", "保留口径")
    with pytest.raises(HarnessError, match="一条消息只能使用一个模式指令"):
        parse_slash_command("先 /plan，再 /goal")

    async def _run_scenario() -> None:
        mgr = AgentJobManager()

        async def fake_runner_a(_ws, _proj, *, on_user_prompt=None, **_kwargs):
            yield {"type": "status", "step": 1, "model": "mock-model", "message": "A 开始分析"}
            yield {"type": "assistant_delta", "delta": "先确认一个口径问题。"}
            ans = await on_user_prompt(
                "grill_question",
                {"question": "是否排除退款订单？", "options": ["排除退款（推荐）", "保留全量"]},
            )
            yield {"type": "assistant_delta", "delta": f"已按「{ans.get('selected')}」完成确认。"}
            yield {"type": "done", "status": "ok", "assistant_message": f"完成：{ans.get('selected')}", "tool_calls": []}

        async def fake_runner_b(_ws, _proj, **_kwargs):
            yield {"type": "status", "step": 1, "model": "mock-model", "message": "B 并发运行"}
            await asyncio.sleep(0.05)
            yield {"type": "assistant_delta", "delta": "B 独立完成！"}
            yield {"type": "done", "status": "ok", "assistant_message": "B 独立完成！", "tool_calls": []}

        job_a = mgr.start_job(isolated_workspace, p1, message="/grill-me 对齐 GMV 口径", runner_fn=fake_runner_a)
        job_b = mgr.start_job(isolated_workspace, p2, message="运行 B 任务", runner_fn=fake_runner_b)

        # Wait for A to pause on grill_question and B to finish concurrently
        for _ in range(40):
            if job_a.status == "waiting_user" and job_b.status == "done":
                break
            await asyncio.sleep(0.02)

        assert job_a.status == "waiting_user"
        assert job_a.pending_prompt is not None
        assert job_b.status == "done"

        # Replay events from seq=0 for B even after completion
        b_events = [ev async for ev in mgr.subscribe(p2.project_id, after_seq=0)]
        assert any(ev.get("type") == "done" and "B 独立完成" in str(ev.get("assistant_message")) for ev in b_events)

        # Answer A's interactive grill question and confirm completion
        ans_res = mgr.submit_user_answer(
            p1.project_id,
            prompt_id=job_a.pending_prompt.prompt_id,
            answer={"selected": "排除退款（推荐）"},
        )
        assert ans_res["ok"] is True

        a_events = [ev async for ev in mgr.subscribe(p1.project_id, after_seq=0)]
        assert any(ev.get("type") == "done" and "排除退款" in str(ev.get("assistant_message")) for ev in a_events)
        assert job_a.status == "done"

        # History persisted cleanly
        from bi_harness.agent.sessions import Journal
        hist_a=Journal(p1).history()
        assert len(hist_a) == 2
        assert "排除退款" in hist_a[-1]["content"]

    asyncio.run(_run_scenario())


def test_compactor_and_btw_api_isolation(
    isolated_workspace: Workspace, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BIH_HOME", str(tmp_path / "bih_home"))
    proj = isolated_workspace.init_project("compact_demo", title="压缩与旁路测试")

    # Seed 8 turns of history
    seed_history = []
    for i in range(4):
        seed_history.append({"role": "user", "content": f"第 {i + 1} 轮分析问题：请检查华东区营收和退款口径细节 " + ("数据详情" * 80)})
        seed_history.append({"role": "assistant", "content": f"第 {i + 1} 轮分析结论：已确认口径与 SQL 视图 " + ("详细说明" * 80)})
    proj.chat_history_path.write_text(json.dumps(seed_history, ensure_ascii=False, indent=2), encoding="utf-8")

    before = estimate_context_usage("system prompt", seed_history, model_id="claude-opus-4-6")
    assert before["used_tokens"] > 3500
    assert before["max_tokens"] == 200_000

    # Test /btw endpoint: MUST NOT mutate chat_history.json
    app = create_app(isolated_workspace)
    client = TestClient(app)

    btw_resp = client.post(f"/api/projects/{proj.project_id}/chat/btw", json={"question": "GMV 和计收有什么区别？"})
    assert btw_resp.status_code == 200
    assert btw_resp.json()["status"] == "unconfigured"
    hist_after_btw = json.loads(proj.chat_history_path.read_text(encoding="utf-8"))
    assert len(hist_after_btw) == 8  # Zero pollution!

    # Test /compact endpoint: archives older turns and shrinks token count
    comp_resp = client.post(
        f"/api/projects/{proj.project_id}/chat/compact",
        json={"focus_note": "保留华东区营收口径", "keep_recent": 4},
    )
    assert comp_resp.status_code == 200
    comp_data = comp_resp.json()
    assert comp_data["status"] == "ok"
    assert comp_data["archived_count"] == 4
    assert comp_data["after_tokens"] < comp_data["before_tokens"]
    from bi_harness.agent.sessions import Journal
    assert len(Journal(proj).history())==5
    assert len(Journal(proj).view()['messages'])==8
    assert json.loads(proj.chat_history_path.read_text())==seed_history

    # Check v5 endpoints: /api/ui-state, /api/catalog, /api/agent/jobs
    assert client.get("/api/ui-state").json()["ui_state"]["right_panel"] == "files"
    assert "builtin_themes" in client.get("/api/catalog").json()
    assert "running" in client.get("/api/agent/jobs").json()
