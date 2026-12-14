"""Optional browser smoke test using only a generated WASM board and an isolated Chrome profile."""

import os
from pathlib import Path

import pytest

from bi_harness.core.state import StateManager
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.export.exporter import export_page
from bi_harness.export.verifier import verify_exported_html_in_browser
from bi_harness.page.manager import PageManager


@pytest.mark.skipif(os.environ.get("BIH_TEST_BROWSER") != "1", reason="Requires local Chrome and a built export shell")
def test_wasm_dropdown_changes_twice(isolated_workspace):
    ws = isolated_workspace
    project = ws.init_project("dropdown_demo", title="下拉控件演示")
    StateManager(project).approve_gate(skipped=True)
    with open_project_db(project) as conn:
        conn.execute("CREATE TABLE sales AS SELECT * FROM (VALUES ('east',1),('west',2)) AS t(region,total)")
    page = PageManager(ws, project)
    page.init_page(
        template="monitor",
        theme="exec_brief",
        title="下拉控件演示",
        global_filters=[
            {
                "id": "region",
                "type": "select",
                "display": "dropdown",
                "label": "区域",
                "default": "east",
                "options": [{"label": "东", "value": "east"}, {"label": "西", "value": "west"}],
            }
        ],
    )
    page.upsert_widget(
        widget_id="total",
        spec={
            "id": "total",
            "type": "data_table",
            "title": "销售额",
            "query": {"view": "sales", "columns": ["region", "total"]},
        },
    )
    exported = export_page(ws, project, mode="wasm", wasm_runtime="inline")
    report = verify_exported_html_in_browser(Path(exported["output_path"]))
    assert report["passed"]
    assert [(item["kind"], item["value"]) for item in report["interactions"]] == [
        ("select_dropdown", "west"),
        ("select_dropdown", "east"),
    ]
