"""End-to-end tests for FastAPI Studio REST API, MCP Server v2, and CLI integration."""

from __future__ import annotations

import asyncio
import json

from fastapi.testclient import TestClient

from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.mcp_server.server import create_mcp_server
from bi_harness.server.app import create_app


def test_fastapi_studio_full_lifecycle_api(saas_project):
    ws, proj, _ = saas_project
    discover_relationships(ws, proj)
    reconcile_metrics(
        ws,
        proj,
        left_relation="raw_orders",
        right_relation="raw_payments",
        key="order_id",
        right_key="order_ref",
        metric="order_amount",
        right_metric="paid_amount",
    )

    app = create_app(ws)
    client = TestClient(app)

    assert client.get("/api/health").status_code == 200
    projs = client.get("/api/projects").json()["projects"]
    assert any(p["project_id"] == "saas_demo" for p in projs)

    ov = client.get("/api/projects/saas_demo/overview").json()
    assert ov["state"]["phase"] == "phase_1_discovery"
    assert len(ov["lineage"]["edges"]) >= 3

    # Approve gate via HTTP API
    r_gate = client.post(
        "/api/projects/saas_demo/gate/approve",
        json={"decisions": {"exclude_test_accounts": True}, "approved_by": "qa_analyst"},
    )
    assert r_gate.status_code == 200
    assert r_gate.json()["state"]["phase"] == "phase_2_modeling"


def test_mcp_server_registers_unified_tools_and_executes(saas_project):
    ws, proj, _ = saas_project
    from bi_harness.core.global_config import save_global_settings
    save_global_settings({'mcp_server':True})
    mcp = create_mcp_server(ws)

    async def _run():
        tools = await mcp.list_tools()
        tool_names = {t.name for t in tools}
        expected = {
            "data_ingest",
            "view_upsert",
            "audit_discover",
            "audit_reconcile",
            "py_run",
            "skill_list",
            "skill_load",
            "skill_run",
            "schema_list",
            "schema_block",
            "page_inspect",
            "page_init",
            "widget_upsert",
            "widget_patch",
            "insight_set",
            "page_export",
            "context_index",
            "context_propose",
            "gate_status",
            "gate_request",
            "document_list", "document_save", "widget_get",
        }
        assert expected.issubset(tool_names)

        # Call schema_list & gate_status through MCP
        res = await mcp.call_tool("gate_status", {"project_id": "saas_demo"})
        # MCP v2 returns CallToolResult or list[TextContent]
        content = res.content if hasattr(res, "content") else res
        text = content[0].text
        parsed = json.loads(text)
        assert parsed["state"]["phase"] == "phase_1_discovery"

    asyncio.run(_run())
