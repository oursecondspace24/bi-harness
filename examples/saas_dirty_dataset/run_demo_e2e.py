"""End-to-end demo initializer creating two live projects in `projects/` to showcase Phase 1 Gate & Phase 2 Executive Board."""

from __future__ import annotations

import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.context.manager import ContextManager
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.data.ingest import ingest_data
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.memory.manager import ProjectMemoryManager
from bi_harness.page.manager import PageManager
from bi_harness.skills.manager import SkillManager
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import upsert_view
from examples.saas_dirty_dataset.generate import generate_dataset


def build_demo_projects(ws: Workspace | None = None) -> dict:
    workspace = ws or Workspace()
    data_dir = workspace.root / "examples" / "saas_dirty_dataset" / "data"
    generate_dataset(data_dir, seed=42)

    # =========================================================================
    # Project 1: Phase 1 Gate Pending (Audit & Reconciliation Workbench)
    # =========================================================================
    p1 = workspace.init_project(
        "saas_phase1_audit",
        title="B2B SaaS 三账盲探验数与对账台",
        description="Phase 1 盲探体检、脏键碰撞、1:N 膨胀核查、孤儿样本与待确认门禁演示",
        enabled_skills=["saas-revenue-audit"],
        set_active=False,
    )
    ingest_data(workspace, p1, source=str(data_dir / "raw_accounts.csv"), table_name="raw_accounts")
    ingest_data(workspace, p1, source=str(data_dir / "raw_orders.csv"), table_name="raw_orders")
    ingest_data(workspace, p1, source=str(data_dir / "raw_payments.xlsx"), table_name="raw_payments")
    ingest_data(workspace, p1, source=str(data_dir / "raw_entitlements.csv"), table_name="raw_entitlements")

    # Register Explore-stage sources (for multi-sheet Excel preview & materialize wizard) + inline Explore Feed cards
    sm1 = SourceManager(workspace, p1)
    if not sm1.list_sources():
        sm1.register_local_path(path=str(data_dir / "raw_payments.xlsx"), copy=True, description="企业分期实付流水（含脏键与孤儿流水）")
        sm1.register_local_path(path=str(data_dir / "raw_orders.csv"), copy=True, description="原始订阅订单（含重复单/0元试用/负值退单）")
        sm1.register_local_path(path=str(data_dir / "raw_accounts.csv"), copy=True, description="企业主数据（含6个测试账号与PII邮箱）")
        sm1.register_local_path(path=str(data_dir / "raw_entitlements.csv"), copy=True, description="权益生效期（含15组重叠与未来日期）")

    disc = discover_relationships(workspace, p1)
    rec = reconcile_metrics(
        workspace,
        p1,
        left_relation="raw_orders",
        right_relation="raw_payments",
        key="order_id",
        right_key="order_ref",
        metric="order_amount",
        right_metric="paid_amount",
        dims=["product_line", "channel"],
    )
    skill_mgr = SkillManager(workspace)
    ov_audit = skill_mgr.run_skill_audit(p1, command="saas-revenue-audit:check_entitlement_overlap")["result"]
    three_way = skill_mgr.run_skill_audit(p1, command="saas-revenue-audit:check_refund_reconcile")["result"]

    em1 = ExploreManager(workspace, p1)
    em1.render_card(
        card_id="exp_caliber_gmv",
        kind="caliber_diff",
        title="H1 订单收入 · 三种候选口径差异对比",
        subtitle="无需建正式表，直观对比原始未去重 vs 去重毛额 vs 扣减退单与测试账号净额",
        source_ref="raw_orders.csv",
        payload={
            "metric_name": "H1 订单收入 (GMV / Net Revenue)",
            "recommended": "按 order_id 去重 + 剔除测试账号 + 扣减退单冲红（净额）",
            "calibers": [
                {
                    "name": "口径 A：原始表直接 SUM（未去重/含测试单）",
                    "value": three_way["orders_profile"]["gross_order_amount_raw"],
                    "formula": "SUM(CASE WHEN order_amount > 0 THEN order_amount END)",
                    "note": "虚高：混入 18 条同步重试单与 12 条测试单",
                },
                {
                    "name": "口径 B：去重后净订单额（含测试单）",
                    "value": three_way["three_way_reconciliation"]["dedup_orders_net"],
                    "delta_pct": round(
                        (
                            (three_way["three_way_reconciliation"]["dedup_orders_net"] - three_way["orders_profile"]["gross_order_amount_raw"])
                            / three_way["orders_profile"]["gross_order_amount_raw"]
                        )
                        * 100.0,
                        2,
                    ),
                    "formula": "DEDUP(order_id) -> SUM(order_amount)",
                    "note": "已扣减 35 条退单冲红，但仍含内部测试单",
                },
                {
                    "name": "口径 C：实付结算总额（含 24 笔孤儿回款）",
                    "value": three_way["three_way_reconciliation"]["payments_total"],
                    "delta_pct": round(
                        (
                            (three_way["three_way_reconciliation"]["payments_total"] - three_way["orders_profile"]["gross_order_amount_raw"])
                            / three_way["orders_profile"]["gross_order_amount_raw"]
                        )
                        * 100.0,
                        2,
                    ),
                    "formula": "SUM(raw_payments.paid_amount)",
                    "note": "含 24 笔 LEGACY-* 历史孤儿流水，须单独披露",
                    "recommended": True,
                },
            ],
        },
    )
    em1.render_card(
        card_id="exp_chart_causes",
        kind="chart",
        title="订单 vs 实付对账差异归因分布（零建表快图）",
        subtitle="按异常根因统计涉及的订单键数",
        source_ref="raw_orders.csv + raw_payments.xlsx",
        payload={
            "chart_type": "bar",
            "x_field": "cause",
            "series": [{"field": "keys", "name": "涉及键数"}],
            "rows": [
                {"cause": rc["root_cause"], "keys": rc["key_count"]}
                for rc in rec["root_cause_breakdown"]
                if rc["root_cause"] != "MATCHED"
            ],
        },
    )
    mem1 = ProjectMemoryManager(workspace, p1)
    mem1.upsert_caliber(
        metric="H1 净收入",
        confirmed_formula="去重 order_id + 剔除 6 个测试账号 + 扣减 35 笔负值退单",
        diff_summary=f"原始毛额 ¥{three_way['orders_profile']['gross_order_amount_raw']:,.0f} vs 去重净额 ¥{three_way['three_way_reconciliation']['dedup_orders_net']:,.0f}",
        status="draft",
        source_ref="exp_caliber_gmv",
    )
    mem1.update_manual_notes(
        "- 待与业务确认：24 笔 `LEGACY-*` 历史补录孤儿回款是否单列「历史尾款回款」而不计入本期订单回款率。\n"
        "- 待与财务确认：15 组权益重叠区间是否按时间并集摊销 MRR。"
    )

    pm1 = PageManager(workspace, p1)
    pm1.init_page(
        template="reconcile",
        theme="audit_sheet",
        title="B2B SaaS 订单 × 实付 × 权益 · Phase 1 验数对账台",
        subtitle="盲探发现脏关联键、1:N 分期实付膨胀、24 笔孤儿回款与 15 组权益区间重叠，待分析师拍板口径后解锁 Phase 2。",
        org_badge="BI HARNESS · PHASE 1 AUDIT",
        data_date="2026-06-30",
        data_range="2026-01-01 ~ 2026-06-30（含 4/12~4/14 断档）",
        caliber_note="当前展示原始明细审计真相，尚未做任何静默剔除",
    )

    pm1.upsert_widget(
        widget_id="w_p1_diag",
        spec={
            "id": "w_p1_diag",
            "type": "insight_markdown",
            "title": "Phase 1 数据体检与口径风险摘要",
            "section": "00",
            "section_title": "数据体检与三账对账",
            "badge": "门禁清单",
            "span": 12,
            "slot": "reconcile_summary",
            "lineage_refs": ["raw_orders", "raw_payments", "raw_entitlements", "raw_accounts"],
        },
    )
    pm1.set_insight(
        slot_id="reconcile_summary",
        markdown=(
            f"- **重复主键与噪声**：`raw_orders` 共 1,200 行，含 **18 条重试重复订单**、**35 条负数退单冲红**、**20 条 0 元试用单**，且 `2026-04-12 ~ 2026-04-14` 存在连续 3 天断档；`raw_accounts` 含 **6 个内部测试账号**。\n"
            f"- **脏键与 1:N 膨胀**：`raw_payments.order_ref` 存在丢 `ORD-` 前缀/空格/小写问题，必须用 `saas_clean_order_id()` 标准化；且存在一单多笔分期实付，直接 Join 会产生 **1.25x+ 行膨胀**，必须先按订单号预聚合。\n"
            f"- **孤儿回款与权益重叠**：实付表存在 **{three_way['three_way_reconciliation']['payment_orphan_orders']} 笔无对应订单的孤儿流水**（`LEGACY-*`）；权益表检测到 **{ov_audit['overlap_pair_count']} 组同企业同产品生效期重叠** 与 **{ov_audit['future_start_count']} 条 2027 未来起算记录**。"
        ),
    )

    pm1.upsert_widget(
        widget_id="w_p1_diff",
        spec={
            "id": "w_p1_diff",
            "type": "reconcile_diff_card",
            "title": "原始订单金额 vs 实付流水总额交叉对账",
            "section": "00",
            "span": 12,
            "left_label": "原始订单总额 (raw_orders)",
            "right_label": "实付流水总额 (raw_payments)",
            "left_value": rec["summary"]["left_total"],
            "right_value": rec["summary"]["right_total"],
            "diff_value": rec["summary"]["total_diff"],
            "diff_pct": rec["summary"]["diff_pct"],
            "status": "warning",
            "root_causes": rec["root_cause_breakdown"],
        },
    )

    pm1.upsert_widget(
        widget_id="w_p1_lineage",
        spec={
            "id": "w_p1_lineage",
            "type": "lineage_graph",
            "title": "自动嗅探表间关联图谱（标注基数、匹配率与膨胀预警）",
            "section": "01",
            "section_title": "多表关系与孤儿样本",
            "span": 12,
            "source": "project_lineage",
        },
    )

    orphan_rows = rec["sample_keys_by_cause"].get("RIGHT_ONLY_ORPHAN", []) + rec["sample_keys_by_cause"].get(
        "VALUE_MISMATCH", []
    )
    pm1.upsert_widget(
        widget_id="w_p1_orphans",
        spec={
            "id": "w_p1_orphans",
            "type": "data_table",
            "title": "对账异常与孤儿流水代表样本（每类 ≤10 条）",
            "section": "01",
            "span": 12,
            "rows": orphan_rows,
            "columns": [
                {"field": "norm_key", "label": "标准化键", "format": "text"},
                {"field": "left_raw_key", "label": "订单原键", "format": "text"},
                {"field": "right_raw_key", "label": "实付原键", "format": "text"},
                {"field": "left_rows", "label": "订单行数", "format": "number"},
                {"field": "right_rows", "label": "实付笔数", "format": "number"},
                {"field": "left_metric", "label": "订单金额", "format": "currency"},
                {"field": "right_metric", "label": "实付金额", "format": "currency"},
                {"field": "diff_amount", "label": "差额", "format": "currency"},
            ],
        },
    )

    StateManager(p1).request_gate(
        summary_markdown=(
            "### 《数据体检与表关系确认清单》\n"
            "1. **测试账号**：是否剔除 `raw_accounts` 中 6 个内部/QA/Demo 测试账号？\n"
            "2. **重复订单**：`raw_orders` 存在 18 条重试重复行，是否按 `updated_at DESC` 保留最新一条？\n"
            "3. **关联防膨胀**：是否以去重后的订单为主表基准，将 `raw_payments` 标准化键后预聚合再 LEFT JOIN（隔离 24 笔 `LEGACY-*` 孤儿回款）？\n"
            "4. **退单与试用口径**：净收入按「毛 GMV 扣减负值退单冲红」，付费企业数与 ARPU 排除 0 元试用单？"
        )
    )

    # =========================================================================
    # Project 2: Phase 2 Executive Monitor Board (Popo Exec Brief Aesthetic)
    # =========================================================================
    p2 = workspace.init_project(
        "saas_exec_board",
        title="团队空间 · B2B SaaS 经营指标专题看板",
        description="经 Phase 1 口径门禁批准的正式经营看板：支持全局筛选动态下推与非可加指标实时重算",
        enabled_skills=["saas-revenue-audit"],
        set_active=True,
    )
    ingest_data(workspace, p2, source=str(data_dir / "raw_accounts.csv"), table_name="raw_accounts")
    ingest_data(workspace, p2, source=str(data_dir / "raw_orders.csv"), table_name="raw_orders")
    ingest_data(workspace, p2, source=str(data_dir / "raw_payments.xlsx"), table_name="raw_payments")
    ingest_data(workspace, p2, source=str(data_dir / "raw_entitlements.csv"), table_name="raw_entitlements")
    discover_relationships(workspace, p2)

    StateManager(p2).approve_gate(
        decisions={
            "exclude_test_accounts": True,
            "deduplicate_orders_by": "updated_at_desc",
            "payments_pre_aggregate": True,
            "revenue_caliber": "net_gmv_minus_refunds",
            "exclude_zero_trial_from_paid_accounts": True,
        },
        approved_by="business_analyst",
        note="确认三账口径：剔除 6 个测试账号与 18 条重试重复行，实付按订单预聚合防膨胀。",
    )

    # Layered Views: stg_* -> int_* -> mart_*
    upsert_view(
        workspace,
        p2,
        view_name="stg_accounts",
        sql_text="""
-- @grain: account_id
-- @description: 清洗后企业主数据（标准化主键、剔除测试账号、移除 PII 邮箱列）
SELECT
    saas_clean_account_id(account_id) AS account_id,
    account_name,
    plan_tier,
    COALESCE(NULLIF(TRIM(industry), ''), '未归类') AS industry,
    region,
    TRY_CAST(created_date AS DATE) AS created_date
FROM raw_accounts
WHERE NOT saas_is_test_account(account_id, account_name)
""",
        strict=True,
    )

    upsert_view(
        workspace,
        p2,
        view_name="stg_orders",
        sql_text="""
-- @grain: order_id
-- @description: 去重并标准化主键后的订阅订单（按 updated_at 保留最新）
WITH ranked AS (
    SELECT
        saas_clean_order_id(order_id) AS order_id,
        saas_clean_account_id(account_id) AS account_id,
        TRY_CAST(order_date AS DATE) AS order_date,
        STRFTIME(TRY_CAST(order_date AS DATE), '%Y-%m') AS order_month,
        product_line,
        channel,
        order_type,
        order_status,
        CAST(order_amount AS DOUBLE) AS order_amount,
        saas_is_paid_order(order_amount, order_status) AS is_paid_order,
        ROW_NUMBER() OVER (
            PARTITION BY saas_clean_order_id(order_id)
            ORDER BY updated_at DESC NULLS LAST
        ) AS rn
    FROM raw_orders
)
SELECT * EXCLUDE (rn) FROM ranked WHERE rn = 1
""",
        strict=True,
    )

    upsert_view(
        workspace,
        p2,
        view_name="stg_payments_agg",
        sql_text="""
-- @grain: order_id
-- @description: 实付流水标准化关联键并按订单粒度预聚合，彻底杜绝 1:N 膨胀
SELECT
    saas_clean_order_id(order_ref) AS order_id,
    COUNT(*) AS payment_txns,
    ROUND(SUM(CAST(paid_amount AS DOUBLE)), 2) AS paid_amount,
    MIN(TRY_CAST(pay_date AS DATE)) AS first_pay_date
FROM raw_payments
GROUP BY 1
""",
        strict=True,
    )

    upsert_view(
        workspace,
        p2,
        view_name="mart_saas_orders_base",
        sql_text="""
-- @grain: order_id
-- @parent: stg_orders
-- @description: 正式看板基础粒度宽表（保留日期/分层/渠道/产品线维度供前端下推实时重算非可加指标）
SELECT
    o.order_id,
    o.account_id,
    o.order_date,
    o.order_month,
    o.product_line,
    o.channel,
    o.order_type,
    o.order_status,
    a.plan_tier,
    a.industry,
    a.region,
    CASE WHEN o.order_amount > 0 THEN o.order_amount ELSE 0.0 END AS gross_gmv,
    CASE WHEN o.order_amount < 0 THEN ABS(o.order_amount) ELSE 0.0 END AS refund_amount,
    o.order_amount AS net_amount,
    COALESCE(p.paid_amount, 0.0) AS paid_amount,
    COALESCE(p.payment_txns, 0) AS payment_txns,
    o.is_paid_order
FROM stg_orders o
INNER JOIN stg_accounts a ON o.account_id = a.account_id
LEFT JOIN stg_payments_agg p ON o.order_id = p.order_id
""",
        strict=True,
    )

    pm2 = PageManager(workspace, p2)
    pm2.init_page(
        template="monitor",
        theme="exec_brief",
        title="团队空间 · B2B SaaS 经营指标专题看板",
        subtitle="基于 Phase 1 验数确认口径构建：已剔除 6 个测试账号与 18 条重复重试单，实付流水预聚合防膨胀；支持任意时间/分层下推重算非可加指标。",
        org_badge="BI HARNESS · B2B SAAS · 经营专题",
        data_date="2026-06-30",
        data_range="2026-01-01 ~ 2026-06-30（181 天）",
        caliber_note="订单日归集 · 净额扣减退单冲红 · 实付按订单粒度预聚合 · 金额单位 ¥",
        global_filters=[
            {
                "id": "date_range",
                "label": "全局时间筛选",
                "type": "date_range",
                "column": "order_date",
                "default": {"start": "2026-01-01", "end": "2026-06-30"},
                "presets": [
                    {"label": "上半年全部", "value": {"start": "2026-01-01", "end": "2026-06-30"}},
                    {"label": "2026 Q1", "value": {"start": "2026-01-01", "end": "2026-03-31"}},
                    {"label": "2026 Q2", "value": {"start": "2026-04-01", "end": "2026-06-30"}},
                    {"label": "近30天(6月)", "value": {"start": "2026-06-01", "end": "2026-06-30"}},
                ],
            },
            {
                "id": "plan_tier",
                "label": "客户分层",
                "type": "select",
                "column": "plan_tier",
                "default": "ALL",
                "options": [
                    {"label": "全部分层", "value": "ALL"},
                    {"label": "Enterprise", "value": "Enterprise"},
                    {"label": "Growth", "value": "Growth"},
                    {"label": "Starter", "value": "Starter"},
                ],
            },
            {
                "id": "product_line",
                "label": "产品线",
                "type": "select",
                "column": "product_line",
                "default": "ALL",
                "options": [
                    {"label": "全部产品", "value": "ALL"},
                    {"label": "团队空间", "value": "团队空间"},
                    {"label": "企业云盘", "value": "企业云盘"},
                    {"label": "AI协作套件", "value": "AI协作套件"},
                ],
            },
        ],
    )

    pm2.upsert_widget(
        widget_id="w_exec_diag",
        spec={
            "id": "w_exec_diag",
            "type": "insight_markdown",
            "title": "经营概览核心诊断",
            "section": "00",
            "section_title": "经营概览",
            "caliber_badge": "净额口径 · 剔除测试账号与重复单",
            "badge": "诊断",
            "span": 12,
            "slot": "executive_diagnosis",
            "lineage_refs": ["mart_saas_orders_base", "views/mart_saas_orders_base.sql"],
        },
    )

    pm2.upsert_widget(
        widget_id="w_kpi_main",
        spec={
            "id": "w_kpi_main",
            "type": "kpi_strip",
            "title": "核心经营指标卡（支持全局筛选动态重算非可加指标）",
            "section": "00",
            "span": 12,
            "query": {
                "view": "mart_saas_orders_base",
                "measures": [
                    {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                    {"alias": "gross_gmv", "op": "sum", "column": "gross_gmv", "round": 2},
                    {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
                    {
                        "alias": "arpu",
                        "op": "ratio",
                        "numerator": "SUM(net_amount)",
                        "denominator": "COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)",
                        "round": 2,
                    },
                    {
                        "alias": "collection_rate",
                        "op": "ratio",
                        "numerator": "SUM(paid_amount)",
                        "denominator": "SUM(net_amount)",
                        "scale": 100.0,
                        "round": 2,
                    },
                ],
                "filter_bindings": {
                    "date_range": "order_date",
                    "plan_tier": "plan_tier",
                    "product_line": "product_line",
                },
            },
            "items": [
                {
                    "label": "净收入 (Net GMV)",
                    "field": "net_gmv",
                    "format": "currency",
                    "featured": True,
                    "target_value": 16000000,
                    "target_label": "H1 经营目标",
                    "sparkline_view": "mart_saas_orders_base",
                    "sparkline_x": "order_month",
                    "sparkline_y": "net_amount",
                    "footnote": "毛 GMV 扣减 35 笔退单冲红；已剔除测试账号与 18 条重试单",
                },
                {
                    "label": "毛 GMV（退款前）",
                    "field": "gross_gmv",
                    "format": "currency",
                    "sparkline_view": "mart_saas_orders_base",
                    "sparkline_x": "order_month",
                    "sparkline_y": "gross_gmv",
                    "footnote": "含正向新购与续费订单；不含 0 元试用单",
                },
                {
                    "label": "付费企业数（去重）",
                    "field": "paid_accounts",
                    "format": "integer",
                    "unit": "家",
                    "footnote": "非可加指标：经 DuckDB 动态下推 WHERE 现场去重",
                },
                {
                    "label": "客单价 ARPU",
                    "field": "arpu",
                    "format": "currency",
                    "footnote": "净收入 / 去重付费企业数（绝不做前端比率二次聚合）",
                },
                {
                    "label": "实付回款率",
                    "field": "collection_rate",
                    "format": "percent",
                    "footnote": "预聚合实付额 / 订单净额（不含 24 笔历史孤儿回款）",
                },
            ],
        },
    )

    pm2.upsert_widget(
        widget_id="w_trend_monthly",
        spec={
            "id": "w_trend_monthly",
            "type": "trend_dual_axis",
            "title": "月度净收入、实付回款与付费企业数趋势",
            "subtitle": "注意 2026-04-12~14 原始订单存在 3 天断档，4 月规模受此影响略低",
            "section": "01",
            "section_title": "趋势与结构拆解",
            "span": 7,
            "query": {
                "view": "mart_saas_orders_base",
                "dimensions": ["order_month"],
                "measures": [
                    {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                    {"alias": "paid_amount", "op": "sum", "column": "paid_amount", "round": 2},
                    {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
                ],
                "filter_bindings": {
                    "date_range": "order_date",
                    "plan_tier": "plan_tier",
                    "product_line": "product_line",
                },
                "sort": [{"field": "order_month", "direction": "asc"}],
            },
            "x_field": "order_month",
            "left_series": [
                {"field": "net_gmv", "name": "订单净收入", "chart_type": "bar"},
                {"field": "paid_amount", "name": "实付结算额", "chart_type": "bar"},
            ],
            "right_series": [{"field": "paid_accounts", "name": "去重付费企业数", "chart_type": "line"}],
            "left_axis_name": "金额 (¥)",
            "right_axis_name": "企业数",
        },
    )

    pm2.upsert_widget(
        widget_id="w_stack_tier",
        spec={
            "id": "w_stack_tier",
            "type": "stacked_breakdown",
            "title": "月度净收入按客户分层堆叠拆解",
            "section": "01",
            "span": 5,
            "query": {
                "view": "mart_saas_orders_base",
                "dimensions": ["order_month", "plan_tier"],
                "measures": [{"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2}],
                "filter_bindings": {
                    "date_range": "order_date",
                    "plan_tier": "plan_tier",
                    "product_line": "product_line",
                },
                "sort": [{"field": "order_month", "direction": "asc"}],
            },
            "x_field": "order_month",
            "series_field": "plan_tier",
            "y_field": "net_gmv",
            "chart_mode": "bar",
        },
    )

    pm2.upsert_widget(
        widget_id="w_seg_matrix",
        spec={
            "id": "w_seg_matrix",
            "type": "segment_matrix",
            "title": "渠道 × 客户分层价值矩阵（付费企业数 vs ARPU）",
            "section": "02",
            "section_title": "渠道效能与明细追溯",
            "span": 6,
            "query": {
                "view": "mart_saas_orders_base",
                "dimensions": ["channel", "plan_tier"],
                "measures": [
                    {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
                    {
                        "alias": "arpu",
                        "op": "ratio",
                        "numerator": "SUM(net_amount)",
                        "denominator": "COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)",
                        "round": 2,
                    },
                    {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                ],
                "filter_bindings": {
                    "date_range": "order_date",
                    "plan_tier": "plan_tier",
                    "product_line": "product_line",
                },
            },
            "label_field": "channel",
            "category_field": "plan_tier",
            "x_field": "paid_accounts",
            "y_field": "arpu",
            "size_field": "net_gmv",
            "x_label": "去重付费企业数",
            "y_label": "客单价 ARPU (¥)",
        },
    )

    pm2.upsert_widget(
        widget_id="w_lineage_p2",
        spec={
            "id": "w_lineage_p2",
            "type": "lineage_graph",
            "title": "分层视图与源表血缘追溯图",
            "section": "02",
            "span": 6,
            "source": "project_lineage",
        },
    )

    pm2.upsert_widget(
        widget_id="w_table_channel",
        spec={
            "id": "w_table_channel",
            "type": "data_table",
            "title": "分渠道 × 产品线经营明细（可点击列头排序与关键词搜索）",
            "section": "02",
            "span": 12,
            "query": {
                "view": "mart_saas_orders_base",
                "dimensions": ["channel", "product_line", "plan_tier"],
                "measures": [
                    {"alias": "order_cnt", "op": "count", "column": "*"},
                    {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
                    {"alias": "gross_gmv", "op": "sum", "column": "gross_gmv", "round": 2},
                    {"alias": "refund_amount", "op": "sum", "column": "refund_amount", "round": 2},
                    {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                    {
                        "alias": "arpu",
                        "op": "ratio",
                        "numerator": "SUM(net_amount)",
                        "denominator": "COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)",
                        "round": 2,
                    },
                ],
                "filter_bindings": {
                    "date_range": "order_date",
                    "plan_tier": "plan_tier",
                    "product_line": "product_line",
                },
                "sort": [{"field": "net_gmv", "direction": "desc"}],
            },
            "columns": [
                {"field": "channel", "label": "渠道", "format": "text"},
                {"field": "product_line", "label": "产品线", "format": "text"},
                {"field": "plan_tier", "label": "客户分层", "format": "badge"},
                {"field": "order_cnt", "label": "订单数", "format": "number"},
                {"field": "paid_accounts", "label": "去重付费企业", "format": "number"},
                {"field": "gross_gmv", "label": "毛 GMV", "format": "currency"},
                {"field": "refund_amount", "label": "退单冲红", "format": "currency"},
                {"field": "net_gmv", "label": "净收入", "format": "currency"},
                {"field": "arpu", "label": "客单价 ARPU", "format": "currency"},
            ],
        },
    )

    # Pull actual numbers from DuckDB to populate traceable insight text & Project Memory
    kpi_res = pm2.query_widget_data("w_kpi_main", {"date_range": {"start": "2026-01-01", "end": "2026-06-30"}})
    krow = kpi_res["rows"][0]
    mem2 = ProjectMemoryManager(workspace, p2)
    mem2.upsert_caliber(
        metric="净收入 (Net GMV)",
        confirmed_formula="SUM(net_amount) WHERE 去重 order_id AND 剔除测试账号",
        diff_summary=f"毛 GMV ¥{krow['gross_gmv']:,.0f} 扣减退单冲红后为 ¥{krow['net_gmv']:,.0f}",
        status="confirmed",
        source_ref="mart_saas_orders_base",
    )
    mem2.upsert_caliber(
        metric="客单价 ARPU（非可加）",
        confirmed_formula="SUM(net_amount) / COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)",
        diff_summary=f"H1 整体 ARPU ¥{krow['arpu']:,.2f}（{int(krow['paid_accounts'])} 家去重付费企业，排除 0 元试用单）",
        status="confirmed",
        source_ref="mart_saas_orders_base",
    )
    mem2.update_manual_notes("- 所有核心非可加指标均经 DuckDB 下推 WHERE 动态重算；4/12~4/14 存在 3 天原始断档需在月度复盘时注释说明。")
    pm2.set_insight(
        slot_id="executive_diagnosis",
        markdown=(
            f"**收入与回款（2026-01-01 ~ 2026-06-30）**：净收入 **¥{krow['net_gmv']:,.0f}**（毛 GMV ¥{krow['gross_gmv']:,.0f}），"
            f"实付回款率 **{krow['collection_rate']:.2f}%**；所有指标来源于去重且剔除测试账号的基础视图 `mart_saas_orders_base`。\n\n"
            f"**客户规模与质量**：去重付费企业 **{int(krow['paid_accounts'])} 家**，客单价 ARPU **¥{krow['arpu']:,.0f}**。"
            "在上方切换任意时间范围、客户分层或产品线时，付费企业数与 ARPU 均通过 DuckDB 实时下推 `WHERE` 重算，确保非可加口径零漂移。"
        ),
    )

    # Create 1 pending shared-context proposal for GUI approval demo
    cm = ContextManager(workspace)
    existing_props = cm.list_proposals(status="pending")
    if not any("ORD-" in p.get("title", "") for p in existing_props):
        cm.propose(
            proposal_type="trap",
            title="SaaS实付流水丢ORD-前缀与1:N分期膨胀规范",
            content=(
                "1. `raw_payments.order_ref` 约 45% 记录缺失 `ORD-` 前缀或含前后空格/小写，必须调用 `saas_clean_order_id()` 清洗后关联。\n"
                "2. 企业分期实付导致订单与实付为 `1:N` 关系，直接 JOIN 会造成 1.25x+ 行膨胀，必须先通过 `stg_payments_agg` 按 `order_id` 预聚合再 LEFT JOIN。\n"
                "3. 存在 `LEGACY-*` 历史补录孤儿回款，对账时需单列披露，不得静默丢弃。"
            ),
            project_id=p2.project_id,
        )

    # Export both snapshot and wasm reports
    snap_out = export_page(workspace, p2, mode="snapshot", with_lineage=True)
    wasm_out = export_page(workspace, p2, mode="wasm", wasm_runtime="inline", with_lineage=True)

    return {
        "phase1_project": p1.project_id,
        "phase2_project": p2.project_id,
        "snapshot_export": {"path": snap_out["output_path"], "mb": snap_out["file_size_mb"]},
        "wasm_export": {"path": wasm_out["output_path"], "mb": wasm_out["file_size_mb"]},
        "kpi_headline": krow,
    }


if __name__ == "__main__":
    print(json.dumps(build_demo_projects(), ensure_ascii=False, indent=2))
