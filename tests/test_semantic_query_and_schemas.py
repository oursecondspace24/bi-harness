"""Tests for semantic query global filter pushdown, preset block schemas and echarts_custom."""

from __future__ import annotations

import pytest

from bi_harness.core.errors import StaticContractError
from bi_harness.core.state import StateManager
from bi_harness.data.duckdb_conn import open_project_db
from bi_harness.page.schemas import BLOCK_EXAMPLES, BLOCK_MODELS, get_block_schema, validate_widget_spec
from bi_harness.query.compiler import execute_widget_query
from bi_harness.views.manager import upsert_view


def test_all_block_schemas_and_examples_validate():
    assert BLOCK_MODELS.keys() == BLOCK_EXAMPLES.keys()
    assert {"card", "layout", "text", "badge", "divider", "button", "input", "image", "html"} <= BLOCK_MODELS.keys()
    for btype in BLOCK_MODELS:
        sch = get_block_schema(btype)
        assert sch["block_type"] == btype
        assert "properties" in sch["json_schema"]
        assert sch["minimal_example"] == BLOCK_EXAMPLES[btype]
        validated = validate_widget_spec(sch["minimal_example"])
        assert validated["type"] == btype


def test_echarts_custom_rejects_hardcoded_colors_and_js_callbacks():
    base = {
        "id": "w_custom",
        "type": "echarts_custom",
        "title": "Test",
        "option": {"series": [{"type": "bar", "itemStyle": {"color": "$palette.0"}}]},
    }
    assert validate_widget_spec(base)["type"] == "echarts_custom"

    # Reject hex color
    bad_hex = {**base, "option": {"series": [{"type": "bar", "itemStyle": {"color": "#1d4ed8"}}]}}
    with pytest.raises(StaticContractError):
        validate_widget_spec(bad_hex)

    # Reject rgba color
    bad_rgba = {**base, "option": {"backgroundColor": "rgba(0, 0, 0, 0.5)"}}
    with pytest.raises(StaticContractError):
        validate_widget_spec(bad_rgba)

    # Reject JS arrow callback
    bad_js = {**base, "option": {"tooltip": {"formatter": "(params) => params.value"}}}
    with pytest.raises(StaticContractError):
        validate_widget_spec(bad_js)

    # Reject JS function keyword
    bad_fn = {**base, "option": {"tooltip": {"formatter": "function(p) { return p.name; }"}}}
    with pytest.raises(StaticContractError):
        validate_widget_spec(bad_fn)


def test_global_filter_pushdown_recomputes_non_additive_metrics_accurately(saas_project):
    ws, proj, _ = saas_project
    StateManager(proj).approve_gate(skipped=True)

    mart_sql = """
-- @grain: order_id
WITH dedup_orders AS (
    SELECT
        saas_clean_order_id(order_id) AS order_id,
        saas_clean_account_id(account_id) AS account_id,
        CAST(order_date AS DATE) AS order_date,
        STRFTIME(CAST(order_date AS DATE), '%Y-%m') AS order_month,
        product_line,
        channel,
        order_amount AS net_amount,
        saas_is_paid_order(order_amount, order_status) AS is_paid_order,
        ROW_NUMBER() OVER (PARTITION BY saas_clean_order_id(order_id) ORDER BY updated_at DESC) AS rn
    FROM raw_orders
),
clean_acc AS (
    SELECT
        saas_clean_account_id(account_id) AS account_id,
        account_name,
        plan_tier,
        region
    FROM raw_accounts
    WHERE NOT saas_is_test_account(account_id, account_name)
)
SELECT
    o.order_id,
    o.account_id,
    o.order_date,
    o.order_month,
    o.product_line,
    o.channel,
    a.plan_tier,
    a.region,
    o.net_amount,
    o.is_paid_order
FROM dedup_orders o
INNER JOIN clean_acc a ON o.account_id = a.account_id
WHERE o.rn = 1
"""
    upsert_view(ws, proj, view_name="mart_saas_base", sql_text=mart_sql, strict=True)

    query_spec = {
        "view": "mart_saas_base",
        "measures": [
            {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
            {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
            {
                "alias": "arpu",
                "op": "ratio",
                "numerator": "SUM(net_amount)",
                "denominator": "COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)",
                "round": 2,
            },
        ],
        "filter_bindings": {"date_range": "order_date", "tier": "plan_tier"},
    }

    filters = {"date_range": {"start": "2026-02-01", "end": "2026-05-31"}, "tier": "Enterprise"}
    with open_project_db(proj, read_only=True) as con:
        res = execute_widget_query(con, query_spec, filters)
        truth = con.execute(
            """
            SELECT
                ROUND(SUM(net_amount), 2),
                COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END),
                ROUND(SUM(net_amount) / NULLIF(COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END), 0), 2)
            FROM mart_saas_base
            WHERE order_date >= DATE '2026-02-01'
              AND order_date <= DATE '2026-05-31'
              AND plan_tier = 'Enterprise'
            """
        ).fetchone()

    row = res["rows"][0]
    assert row["net_gmv"] == pytest.approx(float(truth[0]), abs=0.01)
    assert row["paid_accounts"] == int(truth[1])
    assert row["arpu"] == pytest.approx(float(truth[2]), abs=0.01)


def test_sql_query_typed_placeholders_and_llm_config_masking(saas_project, tmp_path, monkeypatch):
    from bi_harness.agent.llm_config import _clean_model_slug, get_public_llm_status, save_llm_settings
    from bi_harness.core.workspace import Workspace
    from bi_harness.query.compiler import compile_semantic_query

    assert _clean_model_slug("Claude Haiku 5.5-local-proxy[1m]") == "Claude Haiku 5.5-local-proxy"
    assert _clean_model_slug("gpt-5.4[200k]") == "gpt-5.4"

    # Compiler placeholder substitution parity
    compiled = compile_semantic_query(
        {
            "view": "mart_saas_base",
            "sql_query": (
                "SELECT {{filter.gran}} AS gran, {{date_start}} AS d1, {{date_end}} AS d2, COUNT(*) AS cnt "
                "FROM mart_saas_base WHERE {{dim_filters}}"
            ),
            "filter_bindings": {"date_range": "order_date", "tier": "plan_tier"},
            "filter_defaults": {"gran": "month"},
            "default_date_start": "2026-01-01",
            "default_date_end": "2026-11-22",
        },
        view_schema=[{"name": "order_date", "type": "DATE"}, {"name": "plan_tier", "type": "VARCHAR"}],
        active_global_filters={
            "date_range": {"start": "2026-02-01", "end": "2026-05-31"},
            "tier": "Enterprise",
            "gran": "week",
        },
    )
    assert "'week'" in compiled.sql
    assert "'2026-02-01'" in compiled.sql
    assert "'2026-05-31'" in compiled.sql
    assert '"plan_tier" = \'Enterprise\'' in compiled.sql
    assert "{{" not in compiled.sql
    assert compiled.referenced_views == ["mart_saas_base"]

    dependencies = compile_semantic_query(
        {
            "view": "base",
            'sql_query': 'WITH base AS (SELECT * FROM \"Budget\") SELECT * FROM base JOIN other o ON 1=1',
        },
        view_schema=[{"name": "order_date", "type": "DATE"}],
    )
    assert dependencies.referenced_views == ["budget", "other"]

    # Manual LLM config persists secrets safely and never leaks raw api_key in public status
    ws = Workspace(tmp_path)
    save_llm_settings(
        ws,
        {
            "mode": "manual",
            "protocol": "openai",
            "base_url": "http://127.0.0.1:8522/v1",
            "api_key": "sk-super-secret-token-987654321",
            "model": "gpt-5.4",
            "custom_models": ["my-custom-llm"],
        },
    )
    pub = get_public_llm_status(ws)
    assert pub["mode"] == "manual"
    assert pub["model"] == "gpt-5.4"
    assert pub["manual"]["has_api_key"] is True
    assert "sk-super-secret-token-987654321" not in str(pub)
    assert "my-custom-llm" in pub["manual"]["custom_models"]
