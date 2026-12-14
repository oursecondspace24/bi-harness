"""Unit and API tests for BI Harness Studio Dataset Documentation (`data-doc`)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from bi_harness.core.errors import HarnessError
from bi_harness.core.workspace import Workspace
from bi_harness.doc.manager import DataDocManager
from bi_harness.server.app import create_app


def _sample_doc(doc_id: str = "demo_orders_df") -> dict:
    return {
        "doc_id": doc_id,
        "table_name": doc_id,
        "full_table_name": f"demo.default.{doc_id}",
        "title": "演示表 · 数据集文档",
        "subtitle": f"demo.default.{doc_id}　·　订单粒度　·　每日全量（event_day 分区）　·　V1",
        "version": "V1",
        "data_status": "online",
        "overview_rows": [
            {"label": "表名", "value": f"<code>demo.default.{doc_id}</code>"},
            {"label": "字段数", "value": "3 个业务字段 + 1 个分区字段，共 4 列"},
        ],
        "overview_callouts": [
            {"tone": "info", "title": "核心提示", "body": "使用 <code>cid</code> 做去重。"}
        ],
        "definitions": [
            {
                "heading": "2.1 状态枚举",
                "columns": [{"label": "状态", "width": "120px"}, {"label": "含义"}],
                "rows": [["300", "正常支付"], ["320", "已退款"]],
                "note": "报表需按需剔除 320。",
            }
        ],
        "metrics": [
            {"name": "订单数", "definition": "<code>COUNT(DISTINCT order_no)</code>", "note": "先去重"},
        ],
        "metrics_callouts": [
            {"tone": "warn", "title": "口径陷阱", "body": "金额为分，需 /100。"}
        ],
        "rules": [
            {"title": "必须带分区条件", "detail": "单日快照必须加 <code>event_day='{DATE}'</code>。", "highlight": True},
        ],
        "lineage": {
            "upstream_title": "上游（1 表 + 1 视图）",
            "upstream_nodes": [
                {"name": "ods_demo_orders_df", "desc": "订单源表", "kind": "table"},
                {"name": "afs_snapshot_view", "desc": "AFS 临时视图", "kind": "afs"},
            ],
            "cte_title": "CTE（3 个）",
            "cte_steps": [
                {"text": "src -> clean -> agg", "tone": "primary"},
                {"text": "口径修正与去重", "tone": "danger"},
            ],
            "target_title": "输出与下游",
            "target_box": {
                "name_lines": [doc_id],
                "subtitle": "订单粒度 · 4 列 · 每日全量",
                "bullets": [{"text": "⚠ 金额单位：分", "tone": "danger"}],
            },
            "downstream_nodes": [
                {"name": "经营看板", "desc": "确认收入与 GMV", "kind": "downstream"},
            ],
            "upstream_table": [
                {"name": "ods_demo_orders_df", "role": "主表", "desc": "订单明细"},
            ],
            "downstream_table": [
                {"name": "经营看板", "role": "看板", "desc": "日度指标"},
            ],
        },
        "field_groups": [
            {
                "title": "A. 核心业务字段（1–3）",
                "fields": [
                    {"name": "order_no", "type": "STRING", "desc": "订单号"},
                    {"name": "cid", "type": "STRING", "desc": "企业客户 ID"},
                    {"name": "pay_fen", "type": "DOUBLE", "desc": "实付金额（分）"},
                ],
            },
            {
                "title": "B. 分区（4）",
                "fields": [
                    {"name": "event_day", "type": "STRING", "desc": "数据日期 yyyyMMdd", "is_partition": True},
                ],
            },
        ],
        "sql_tabs": [
            {
                "id": "sql1",
                "label": "ETL 主 SQL（结构摘要）",
                "lang": "hive / spark sql",
                "code": "SET user_read_ugi:afs://demo=${AFS_UGI};\nSELECT order_no, cid, pay_fen FROM ods_demo_orders_df;",
                "callout": {"tone": "info", "title": "说明", "body": "摘要示例"},
            },
            {
                "id": "sql2",
                "label": "建表 DDL",
                "lang": "hive / spark sql",
                "code": f"CREATE TABLE demo.default.{doc_id} (order_no STRING) PARTITIONED BY (event_day STRING);",
            },
            {
                "id": "sql3",
                "label": "常用查询示例",
                "lang": "hive / spark sql",
                "code": f"SELECT COUNT(DISTINCT order_no) FROM demo.default.{doc_id} WHERE event_day='20261124';",
            },
        ],
        "changelog": [
            {"version": "V1", "date": "2026-11", "content": "初版发布"},
        ],
        "closing_callout": {
            "tone": "warn",
            "title": "用前须知",
            "body": "记得过滤 event_day 并 /100 转元。",
        },
    }


def test_data_doc_upsert_render_and_export(tmp_path: Path):
    ws = Workspace(root=tmp_path)
    p = ws.init_project("demo_proj", title="Demo")
    mgr = DataDocManager(ws, p)

    res = mgr.upsert_doc(_sample_doc())
    assert res["status"] == "ok"
    assert res["total_fields"] == 4
    assert res["business_fields"] == 3
    assert res["partition_fields"] == 1

    listed = mgr.list_docs()
    assert len(listed) == 1
    assert listed[0]["doc_id"] == "demo_orders_df"

    out_file = tmp_path / "exported" / "demo_orders_df.html"
    exp = mgr.export_doc("demo_orders_df", output_path=str(out_file))
    assert exp["status"] == "ok"
    assert out_file.exists()

    html = out_file.read_text(encoding="utf-8")
    assert "<title>demo_orders_df · 数据文档</title>" in html
    assert "linear-gradient(135deg, #1d4ed8 0%, #2563eb 100%)" in html
    assert 'data-target="overview"' in html
    assert 'data-target="changelog"' in html
    assert "<svg class=\"lineage-svg\"" in html
    assert "A. 核心业务字段（1–3）" in html
    assert "建表 DDL" in html
    assert "BI Harness" not in html
    assert '<link rel="icon"' not in html

    batch = mgr.export_all_docs(output_dir=str(tmp_path / "batch_out"))
    assert batch["count"] == 1
    assert (tmp_path / "batch_out" / "demo_orders_df.html").exists()


def test_data_doc_blocks_ugi_secret(tmp_path: Path):
    ws = Workspace(root=tmp_path)
    p = ws.init_project("demo_proj", title="Demo")
    mgr = DataDocManager(ws, p)

    bad = _sample_doc()
    bad["sql_tabs"][0]["code"] = "set hadoop.job.ugi = 'real_user,real_secret_pass';"
    with pytest.raises(HarnessError, match="Sensitive credential"):
        mgr.upsert_doc(bad)


def test_data_doc_api_endpoints(tmp_path: Path):
    ws = Workspace(root=tmp_path)
    ws.init_project("api_proj", title="API Proj")
    app = create_app(workspace=ws)
    client = TestClient(app)

    r_put = client.put("/api/projects/api_proj/docs/demo_orders_df", json=_sample_doc())
    assert r_put.status_code == 200
    assert r_put.json()["total_fields"] == 4

    r_list = client.get("/api/projects/api_proj/docs")
    assert r_list.status_code == 200
    assert len(r_list.json()["docs"]) == 1

    r_prev = client.get("/api/projects/api_proj/docs/demo_orders_df/preview")
    assert r_prev.status_code == 200
    assert "演示表 · 数据集文档" in r_prev.text

    r_exp = client.post("/api/projects/api_proj/docs/demo_orders_df/export", json={})
    assert r_exp.status_code == 200
    assert Path(r_exp.json()["output_path"]).exists()

    r_ov = client.get("/api/projects/api_proj/overview")
    assert r_ov.status_code == 200
    assert len(r_ov.json()["data_docs"]) == 1
