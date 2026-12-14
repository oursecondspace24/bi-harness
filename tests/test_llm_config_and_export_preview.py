"""Tests for export `?preview=1` inline vs download headers and LLM config masking / normalization."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from bi_harness.agent.llm_config import (
    _clean_model_slug,
    _mask_secret,
    get_public_llm_status,
    save_llm_settings,
)
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.export.exporter import export_page
from bi_harness.page.manager import PageManager
from bi_harness.server.app import create_app
from bi_harness.views.manager import upsert_view


def test_export_download_and_inline_preview_headers(saas_project):
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(skipped=True)

    upsert_view(
        ws,
        proj,
        view_name="mart_preview_check",
        sql_text="SELECT CAST(order_date AS DATE) AS order_date, order_amount FROM raw_orders",
    )
    pm = PageManager(ws, proj)
    pm.init_page(template="monitor", theme="exec_brief", title="预览头部测试")
    pm.upsert_widget(
        widget_id="w_kpi",
        spec={
            "id": "w_kpi",
            "type": "kpi_strip",
            "title": "核心",
            "query": {
                "view": "mart_preview_check",
                "measures": [{"alias": "amt", "op": "sum", "column": "order_amount", "round": 2}],
            },
            "items": [{"label": "金额", "field": "amt", "format": "currency"}],
        },
    )

    res = export_page(ws, proj, mode="snapshot")
    fname = Path(res["output_path"]).name

    app = create_app(ws)
    client = TestClient(app)

    # Default download sets Content-Disposition attachment
    r_dl = client.get(f"/api/projects/{proj.project_id}/exports/{fname}")
    assert r_dl.status_code == 200
    assert "attachment" in r_dl.headers.get("content-disposition", "").lower()

    # preview=1 omits attachment Content-Disposition for in-tab browser rendering
    r_prev = client.get(f"/api/projects/{proj.project_id}/exports/{fname}?preview=1")
    assert r_prev.status_code == 200
    assert "attachment" not in r_prev.headers.get("content-disposition", "").lower()
    assert "text/html" in r_prev.headers.get("content-type", "").lower()


def test_llm_config_masks_secrets_and_normalizes_model_suffix(tmp_path: Path):
    assert _clean_model_slug("claude-opus-4-6[1m]") == "claude-opus-4-6"
    assert _clean_model_slug("  gpt-5.4  ") == "gpt-5.4"
    assert _mask_secret("sk-super-secret-token-987654") != "sk-super-secret-token-987654"
    assert "super-secret" not in _mask_secret("sk-super-secret-token-987654")

    # Save manual config in isolated tmp workspace; verify public status never leaks raw key
    ws = Workspace(tmp_path)
    secret = "sk-test-never-expose-this-value-12345"
    save_llm_settings(
        ws,
        {
            "mode": "manual",
            "protocol": "openai",
            "base_url": "http://127.0.0.1:8522/v1",
            "api_key": secret,
            "model": "claude-opus-4-6[1m]",
        },
    )
    status = get_public_llm_status(ws)
    status_str = str(status)
    assert secret not in status_str
    assert status["mode"] == "manual"
    assert status["model"] == "claude-opus-4-6"
    assert status["manual"]["has_api_key"] is True
    assert status["manual"]["key_hint"]
