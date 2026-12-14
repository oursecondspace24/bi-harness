"""Tests for v2 Explore-First zero-table rendering, multi-sheet Excel preview, multimodal images, 3-tier memory & BI materialize."""

from __future__ import annotations

import asyncio
import base64
import io
import json
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import Workbook

from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.assets.manager import AssetManager
from bi_harness.core.workspace import Workspace
from bi_harness.explore.manager import ExploreManager
from bi_harness.mcp_server.server import create_mcp_server
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.server.app import create_app
from bi_harness.sources.manager import SourceManager

# 1x1 transparent PNG bytes
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
)


def _make_multisheet_xlsx_bytes() -> bytes:
    wb = Workbook()
    ws1 = wb.active
    ws1.title = "orders_q1"
    ws1.append(["order_id", "account_id", "amount"])
    ws1.append(["ORD-1", " ACC-01 ", 1000.0])
    ws1.append(["ORD-2", "ACC-02", -200.0])
    ws1.append(["ORD-3", None, 0.0])

    ws2 = wb.create_sheet("caliber_notes")
    ws2.append(["metric", "old_value", "new_value"])
    ws2.append(["GMV", 1000.0, 800.0])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def test_explore_stage_stays_zero_duckdb_until_bi_materialize(isolated_workspace: Workspace):
    app = create_app(isolated_workspace)
    client = TestClient(app)

    # 1. Create project via GUI HTTP API
    r_create = client.post(
        "/api/projects",
        json={"project_id": "explore_first", "title": "前期探查演示", "description": "先看 Excel 和口径差，确认后再建表"},
    )
    assert r_create.status_code == 200
    proj = isolated_workspace.get_project("explore_first")

    # 2. Upload multi-sheet Excel -> ZERO DuckDB file created!
    xlsx_bytes = _make_multisheet_xlsx_bytes()
    r_up = client.post(
        "/api/projects/explore_first/sources/upload",
        files={"file": ("q1_raw.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        data={"description": "业务方给的原始多 Sheet Excel"},
    )
    assert r_up.status_code == 200
    src = r_up.json()["source"]
    assert src["kind"] == "excel"
    assert src["sheets"] == ["orders_q1", "caliber_notes"]
    assert not proj.duckdb_path.exists(), "Explore upload MUST NOT create workspace.duckdb before BI stage!"

    # 3. Overview also stays zero-DuckDB
    ov = client.get("/api/projects/explore_first/overview").json()
    assert len(ov["sources"]) == 1
    assert not proj.duckdb_path.exists()

    # 4. Preview Sheet 1 & Sheet 2 on the fly with anomaly badges
    p1 = client.get(f"/api/projects/explore_first/sources/{src['source_id']}/preview?sheet=orders_q1").json()
    assert p1["active_sheet"] == "orders_q1"
    assert p1["total_rows"] == 3
    amt_badge = next(b for b in p1["column_badges"] if b["column"] == "amount")
    assert amt_badge["negative_count"] == 1
    assert amt_badge["zero_count"] == 1
    acc_badge = next(b for b in p1["column_badges"] if b["column"] == "account_id")
    assert acc_badge["null_count"] == 1
    assert acc_badge["whitespace_dirty_count"] == 1

    p2 = client.get(f"/api/projects/explore_first/sources/{src['source_id']}/preview?sheet=caliber_notes").json()
    assert p2["active_sheet"] == "caliber_notes"
    assert p2["rows"][0]["metric"] == "GMV"
    assert not proj.duckdb_path.exists()

    # 5. Render zero-table Explore cards (caliber_diff + chart) & pin to Project Memory
    r_card = client.post(
        "/api/projects/explore_first/explore/cards",
        json={
            "kind": "caliber_diff",
            "title": "Q1 净额 vs 含退单毛额",
            "payload": {
                "metric_name": "Q1 GMV",
                "recommended": "SUM(amount) 扣减退单冲红",
                "calibers": [
                    {"name": "毛额口径", "value": 1000.0, "formula": "SUM(CASE WHEN amount>0 THEN amount END)"},
                    {"name": "净额口径", "value": 800.0, "formula": "SUM(amount)", "delta_pct": -20.0, "recommended": True},
                ],
            },
        },
    )
    assert r_card.status_code == 200
    cid = r_card.json()["card"]["card_id"]

    r_pin = client.post(f"/api/projects/explore_first/explore/cards/{cid}/pin")
    assert r_pin.status_code == 200
    assert r_pin.json()["pinned_into"]["kind"] == "caliber"
    assert not proj.duckdb_path.exists()

    # 6. NOW promote to BI stage -> physically materialize selected Sheet into workspace.duckdb!
    r_mat = client.post(
        "/api/projects/explore_first/materialize",
        json={
            "specs": [
                {"source_id": src["source_id"], "sheet": "orders_q1", "table_name": "raw_q1_orders", "mode": "replace"}
            ],
            "unlock_phase_2": True,
            "decisions": {"Q1 GMV": "SUM(amount)"},
        },
    )
    assert r_mat.status_code == 200
    assert r_mat.json()["materialized"][0]["row_count"] == 3
    assert proj.duckdb_path.exists()

    # Test append refresh mode
    r_app = client.post(
        "/api/projects/explore_first/materialize",
        json={
            "specs": [
                {"source_id": src["source_id"], "sheet": "orders_q1", "table_name": "raw_q1_orders", "mode": "append"}
            ],
            "unlock_phase_2": False,
        },
    )
    assert r_app.status_code == 200
    assert r_app.json()["materialized"][0]["row_count"] == 6


def test_multimodal_images_mcp_image_content_and_three_tier_memory(isolated_workspace: Workspace):
    app = create_app(isolated_workspace)
    client = TestClient(app)
    proj = isolated_workspace.init_project("img_mem_proj", title="截图对数与持久记忆项目")

    # 1. Upload screenshot image via API
    r_img = client.post(
        "/api/projects/img_mem_proj/assets/upload",
        files={"file": ("legacy_board.png", TINY_PNG, "image/png")},
        data={"tag": "legacy_board", "caption": "旧看板 H1 截图", "extracted_notes": "旧看板显示 GMV=140.28万（含下载券）"},
    )
    assert r_img.status_code == 200
    asset = r_img.json()["asset"]
    aid = asset["asset_id"]
    assert Path(asset["abs_path"]).exists()

    # Serve raw file cleanly
    r_file = client.get(f"/api/projects/img_mem_proj/assets/{aid}/file")
    assert r_file.status_code == 200
    assert r_file.headers["content-type"].startswith("image/png")

    # Update extracted notes and pin to Project Memory
    r_notes = client.post(
        f"/api/projects/img_mem_proj/assets/{aid}/notes",
        json={"extracted_notes": "旧看板 H1 GMV 140.28 万；剔除下载券后 135.10 万", "pin_to_memory": True},
    )
    assert r_notes.status_code == 200

    # 2. Verify MCP `asset_read_image` returns native ImageContent + metadata
    from bi_harness.core.global_config import save_global_settings
    save_global_settings({'mcp_server':True})
    mcp = create_mcp_server(isolated_workspace)

    async def _check_mcp_image():
        res = await mcp.call_tool("asset_read_image", {"asset_id": aid, "project_id": "img_mem_proj"})
        items = res.content if hasattr(res, "content") else res
        assert any(getattr(x, "type", None) == "image" for x in items)
        img_item = next(x for x in items if getattr(x, "type", None) == "image")
        assert img_item.mime_type == "image/png"
        assert base64.b64decode(img_item.data) == TINY_PNG

    asyncio.run(_check_mcp_image())

    # 3. Manual working notes survive MEMORY.md auto-refresh AND appear in live System Prompt
    mem = ProjectMemoryManager(isolated_workspace, proj)
    mem.update_manual_notes("- 待找财务确认 4 月下载券归属日口径")
    cal = mem.upsert_caliber(
        metric="含券GMV",
        confirmed_formula="SUM(pay_amount) + SUM(coupon_amount)",
        diff_summary="含券 vs 不含券相差 5.18 万",
        status="confirmed",
    )
    reloaded = mem.read_memory()
    assert "待找财务确认 4 月下载券归属日口径" in reloaded["memory_md"]
    assert "含券GMV" in reloaded["memory_md"]
    assert "旧看板 H1 GMV 140.28 万" in reloaded["memory_md"]

    sys_prompt = build_system_prompt(isolated_workspace, proj)
    assert "Active Project Persistent Memory" in sys_prompt
    assert "待找财务确认 4 月下载券归属日口径" in sys_prompt

    # 4. Promote project caliber to Tier-3 global shared/ proposal queue
    prop = mem.promote_caliber_to_shared(cal["caliber_id"])
    assert prop["status"] == "pending_approval"

    # 5. Cross-project full-text memory search
    search = search_workspace_memory(isolated_workspace, "下载券 140.28")
    assert search["hit_count"] >= 2
    assert any(h["project_id"] == "img_mem_proj" for h in search["hits"])

    # 6. Chat turn persists image_ids without dropping full history
    r_chat = client.post(
        "/api/projects/img_mem_proj/chat",
        json={"message": "帮我核对这张截图的 GMV", "image_ids": [aid]},
    )
    assert r_chat.status_code == 200
    from bi_harness.agent.sessions import Journal
    hist=Journal(proj).history()
    assert hist[0]["image_ids"] == [aid]
