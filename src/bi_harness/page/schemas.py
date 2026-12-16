"""Declarative JSON Schemas for 12 preset blocks, 4 themes, 4 templates, and echarts_custom static contract."""

from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from bi_harness.core.errors import StaticContractError

MIN_CONTAINER_REFERENCE_PADDING = 8

# --- Built-in Presets ---

BUILTIN_THEMES: dict[str, dict[str, Any]] = {
    "exec_brief": {
        "id": "exec_brief",
        "name": "高管商分风",
        "description": "深蓝渐变 Hero 顶栏、内嵌全局筛选条、暖米口径徽标与顶部蓝条白卡（参考团队空间/摄影版经营看板风格）。",
    },
    "ops_monitor": {
        "id": "ops_monitor",
        "name": "高密度运营监控风",
        "description": "紧凑网格与状态徽标，适合多维度日级运营监控与指标异常巡检。",
    },
    "dark_cockpit": {
        "id": "dark_cockpit",
        "name": "深色汇报大屏风",
        "description": "深石板蓝底色与低眩光高对比数据色板，适合管理层大屏投屏与专题复盘。",
    },
    "audit_sheet": {
        "id": "audit_sheet",
        "name": "工程验数与对账等宽风",
        "description": "等宽数字对齐、红绿高对比 Diff 标记与紧凑审计表格，专为 Phase 1 盲探与三账对账设计。",
    },
}

BUILTIN_TEMPLATES: dict[str, dict[str, Any]] = {
    "explore": {
        "id": "explore",
        "phase": "phase_1",
        "name": "Phase 1 盲探验数与血缘探索",
        "description": "血缘关系图 + 表健康告警卡 + 孤儿/脏样本抽屉，用于人工口径确认门禁。",
        "default_slots": ["diagnostic_summary", "decision_checklist"],
    },
    "reconcile": {
        "id": "reconcile",
        "phase": "phase_1",
        "name": "Phase 1 跨表对账与差异归因",
        "description": "对账 Diff 卡 + 分日差异趋势 + 差异归因 + 异常样本对照表。",
        "default_slots": ["reconcile_summary", "decision_checklist"],
    },
    "monitor": {
        "id": "monitor",
        "phase": "phase_2",
        "name": "Phase 2 经营指标监控看板",
        "description": "Hero 全局筛选条 + 诊断条 + 主视觉 KPI 卡 + 双轴趋势 + 多维拆解表。",
        "default_slots": ["executive_diagnosis", "breakdown_insight"],
    },
    "deepdive": {
        "id": "deepdive",
        "phase": "phase_2",
        "name": "Phase 2 叙事专题深度归因",
        "description": "多章节锚点导航 + 叙事结论流 + 漏斗/留存/细分矩阵专题画布。",
        "default_slots": ["executive_diagnosis", "cohort_insight", "action_plan"],
    },
}

# --- Semantic Query Sub-Models ---


class NestedSpec(BaseModel):
    # Old boards can carry renderer-specific metadata, also inside query fields.
    model_config = ConfigDict(extra="allow")


class StaticFilterSpec(NestedSpec):
    column: str
    op: Literal["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "between", "is_null", "is_not_null"] = "eq"
    value: Any = None


class MeasureSpec(NestedSpec):
    alias: str
    op: Literal["sum", "avg", "min", "max", "count", "count_distinct", "ratio", "expr"] = "sum"
    column: str | None = None
    where: str | None = None
    numerator: str | None = None
    denominator: str | None = None
    scale: float = 1.0
    expr: str | None = None
    round: int | None = None


class SortSpec(NestedSpec):
    field: str
    direction: Literal["asc", "desc"] = "asc"


class QuerySpec(NestedSpec):
    view: str
    dimensions: list[str] = Field(default_factory=list)
    measures: list[MeasureSpec] = Field(default_factory=list)
    columns: list[str] = Field(default_factory=list)
    filters: list[StaticFilterSpec] = Field(default_factory=list)
    filter_bindings: dict[str, str] = Field(default_factory=dict)
    ignore_filters: list[str] = Field(default_factory=list)
    sort: list[SortSpec] = Field(default_factory=list)
    limit: int | None = None
    sql_query: str | None = None
    extra_views: list[str] = Field(default_factory=list)
    date_filter_id: str | None = None
    default_date_start: str | None = None
    default_date_end: str | None = None
    filter_defaults: dict[str, Any] = Field(default_factory=dict)


class GlobalFilterSpec(NestedSpec):
    id: str
    label: str
    type: Literal["date_range", "select", "multi_select", "toggle"]
    column: str | None = None
    default: Any = None
    options: list[dict[str, Any]] = Field(default_factory=list)
    presets: list[dict[str, Any]] = Field(default_factory=list)
    display: Literal["auto", "dropdown", "pills"] = "auto"
    sync_from: str | None = None
    anchor_before_widget_id: str | None = None


# --- Static Contract Validator for `echarts_custom` ---

HEX_COLOR_RE = re.compile(r"(?<![a-zA-Z0-9_])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![a-zA-Z0-9_])")
FUNC_COLOR_RE = re.compile(r"\b(?:rgba?|hsla?)\s*\(", re.IGNORECASE)
JS_FUNC_RE = re.compile(
    r"(?:\bfunction\s*\(|\bfunction\s+[a-zA-Z_$]|=>|\beval\s*\(|\bnew\s+Function\b|\bwindow\.|\bdocument\.)",
    re.IGNORECASE,
)


def validate_echarts_custom_option(option: Any, path: str = "option") -> None:
    """Enforce static-only JSON contract: NO hardcoded hex/rgb/hsl colors and NO JS function strings."""
    if isinstance(option, dict):
        for k, v in option.items():
            if not isinstance(k, str):
                raise StaticContractError(f"echarts_custom keys must be strings at {path}.")
            if JS_FUNC_RE.search(k):
                raise StaticContractError(f"echarts_custom forbids JS function-like key '{k}' at {path}.")
            validate_echarts_custom_option(v, f"{path}.{k}")
    elif isinstance(option, list):
        for i, item in enumerate(option):
            validate_echarts_custom_option(item, f"{path}[{i}]")
    elif isinstance(option, str):
        if JS_FUNC_RE.search(option):
            raise StaticContractError(
                f"echarts_custom forbids JS callback/function strings at {path}: '{option[:80]}'.",
                details={"path": path},
            )
        if HEX_COLOR_RE.search(option) or FUNC_COLOR_RE.search(option):
            raise StaticContractError(
                f"echarts_custom forbids hardcoded colors (hex/rgb/rgba/hsl) at {path}: '{option}'. "
                "Use semantic palette tokens like '$palette.0', '$token.accent', '$token.positive', '$token.negative' instead.",
                details={"path": path, "value": option},
            )
    elif isinstance(option, (int, float, bool)) or option is None:
        return
    else:
        raise StaticContractError(f"echarts_custom option must be JSON-serializable at {path}.")


# --- Base Widget + 12 Preset Block Specs ---


class FoldGroupSpec(NestedSpec):
    id: str = Field(min_length=1)
    summary: str = ""
    default_open: bool = True


class CardStyle(BaseModel):
    model_config = ConfigDict(extra="forbid")

    margin: int | None = Field(None, ge=0, le=256)
    padding: int | None = Field(None, ge=0, le=256)
    gap: int | None = Field(None, ge=0, le=256)
    background: str | None = Field(None, pattern=r"^(transparent|#([a-fA-F0-9]{3,4}|[a-fA-F0-9]{6}|[a-fA-F0-9]{8}))$")
    border: str | None = Field(None, pattern=r"^(transparent|#([a-fA-F0-9]{3,4}|[a-fA-F0-9]{6}|[a-fA-F0-9]{8}))$")
    radius: int | None = Field(None, ge=0, le=256)
    shadow: Literal["none", "soft", "raised"] | None = None
    align: Literal["start", "center", "end", "stretch"] | None = None
    min_height: int | None = Field(None, ge=0, le=4096)
    max_width: int | None = Field(None, ge=1, le=8192)
    mobile_span: int | None = Field(None, ge=1, le=12)


class BaseWidgetSpec(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: str
    parent_id: str | None = None
    style: CardStyle | None = None
    type: str
    title: str
    subtitle: str | None = None
    section: str = "00"
    section_title: str | None = None
    caliber_badge: str | None = None
    span: int = Field(default=12, ge=1, le=12)
    height: int | None = Field(default=None, ge=1)
    fold_group: FoldGroupSpec | None = None
    query: QuerySpec | None = None


class KPIItemSpec(NestedSpec):
    label: str
    field: str
    format: Literal["currency", "number", "percent", "integer", "decimal"] = "number"
    unit: str | None = None
    featured: bool = False
    dashed: bool = False
    delta_field: str | None = None
    delta_label: str | None = None
    inline_sub_field: str | None = None
    inline_sub_label: str | None = None
    inline_sub_format: Literal["currency", "number", "percent", "integer", "decimal"] | None = None
    secondary_field: str | None = None
    secondary_label: str | None = None
    secondary_format: Literal["currency", "number", "percent", "integer", "decimal", "text"] | None = None
    secondary_signed: bool = False
    target_value: float | None = None
    target_label: str | None = None
    footnote: str | None = None
    footnote_field: str | None = None
    sparkline_view: str | None = None
    sparkline_x: str | None = None
    sparkline_y: str | None = None


class KPIStripSpec(BaseWidgetSpec):
    type: Literal["kpi_strip"] = "kpi_strip"
    variant: Literal["default", "hero", "mini", "forecast"] = "default"
    columns: int | None = None
    bare: bool = False
    items: list[KPIItemSpec]


class TrendDualAxisSpec(BaseWidgetSpec):
    type: Literal["trend_dual_axis"] = "trend_dual_axis"
    x_field: str
    left_series: list[dict[str, Any]]
    right_series: list[dict[str, Any]] = Field(default_factory=list)
    left_axis_name: str | None = None
    right_axis_name: str | None = None
    left_y_format: Literal["raw", "wan", "percent", "currency", "number"] = "raw"
    right_y_format: Literal["raw", "wan", "percent", "currency", "number"] = "raw"
    show_bar_labels: bool = False
    headline_template: str | None = None
    footer_template: str | None = None
    download_filename: str | None = None
    reference_lines: list[dict[str, Any]] = Field(default_factory=list)


class StackedBreakdownSpec(BaseWidgetSpec):
    type: Literal["stacked_breakdown"] = "stacked_breakdown"
    x_field: str
    series_field: str | None = None
    y_field: str | None = None
    value_fields: list[dict[str, Any]] = Field(default_factory=list)
    chart_mode: Literal["bar", "area", "percent_bar"] = "bar"
    y_format: Literal["raw", "wan"] = "raw"
    show_total_in_x: bool = False
    total_unit: str | None = None
    download_filename: str | None = None
    footer_note: str | None = None


class FlowStepSpec(NestedSpec):
    title: str
    value_field: str
    format: Literal["currency", "number", "percent", "integer", "decimal"] = "currency"
    sub_label: str | None = None
    pill_field: str | None = None
    pill_template: str | None = None
    tone: Literal["blue", "green", "main"] = "blue"
    operator_after: Literal["+", "=", "→", "−"] | None = None


class MetricFlowSpec(BaseWidgetSpec):
    type: Literal["metric_flow"] = "metric_flow"
    bare: bool = True
    steps: list[FlowStepSpec]


class HorizontalBarTabSpec(NestedSpec):
    id: str
    label: str
    title: str | None = None
    subtitle: str | None = None
    label_mode: Literal["percent", "wan", "currency", "number"] | None = None
    value_mode: Literal["additive", "rate"] | None = None


class HorizontalBarSpec(BaseWidgetSpec):
    type: Literal["horizontal_bar"] = "horizontal_bar"
    label_field: str
    full_label_field: str | None = None
    value_field: str
    tab_field: str | None = None
    tabs: list[HorizontalBarTabSpec] = Field(default_factory=list)
    label_mode: Literal["percent", "wan", "currency", "number"] = "percent"
    value_mode: Literal["additive", "rate"] = "additive"
    value_format: Literal["currency", "percent", "number", "wan", "integer"] | None = None
    sort_desc: bool = True
    max_items: int | None = None


class TreeMatrixTableSpec(BaseWidgetSpec):
    type: Literal["tree_matrix_table"] = "tree_matrix_table"
    bare: bool = True
    entity_label: str = "核心指标"
    unit_note: str = "周报核心指标 · 金额单位：元"
    desc_field: str | None = None
    desc_template: str | None = None
    footer_note: str | None = None
    default_expanded: bool = True
    download_filename: str | None = None


class FunnelConversionSpec(BaseWidgetSpec):
    type: Literal["funnel_conversion"] = "funnel_conversion"
    stage_field: str
    value_field: str
    rate_field: str | None = None


class CohortHeatmapSpec(BaseWidgetSpec):
    type: Literal["cohort_heatmap"] = "cohort_heatmap"
    row_field: str
    col_field: str
    value_field: str
    value_format: Literal["percent", "number", "currency"] = "percent"


class SegmentMatrixSpec(BaseWidgetSpec):
    type: Literal["segment_matrix"] = "segment_matrix"
    label_field: str
    x_field: str
    y_field: str
    size_field: str | None = None
    category_field: str | None = None
    x_label: str | None = None
    y_label: str | None = None


class DistributionHistSpec(BaseWidgetSpec):
    type: Literal["distribution_hist"] = "distribution_hist"
    bucket_field: str
    count_field: str
    percentiles: dict[str, float] = Field(default_factory=dict)


class ReconcileDiffCardSpec(BaseWidgetSpec):
    type: Literal["reconcile_diff_card"] = "reconcile_diff_card"
    left_label: str
    right_label: str
    left_value: float
    right_value: float
    diff_value: float
    diff_pct: float
    unit: str = "¥"
    status: Literal["matched", "warning", "mismatch"] = "warning"
    root_causes: list[dict[str, Any]] = Field(default_factory=list)
    sample_widget_id: str | None = None


class LineageGraphSpec(BaseWidgetSpec):
    type: Literal["lineage_graph"] = "lineage_graph"
    source: Literal["project_lineage", "inline"] = "project_lineage"
    nodes: list[dict[str, Any]] = Field(default_factory=list)
    edges: list[dict[str, Any]] = Field(default_factory=list)


class DataTableColumnSpec(NestedSpec):
    field: str
    label: str
    format: Literal["text", "number", "currency", "percent", "date", "badge"] = "text"
    align: Literal["left", "right", "center"] | None = None


class DataTableSpec(BaseWidgetSpec):
    type: Literal["data_table"] = "data_table"
    columns: list[DataTableColumnSpec] = Field(default_factory=list)
    rows: list[dict[str, Any]] | None = None
    page_size: int = Field(default=12, ge=1)
    searchable: bool = True
    highlight_rule: dict[str, Any] | None = None
    download_filename: str | None = None


class InsightMarkdownSpec(BaseWidgetSpec):
    type: Literal["insight_markdown"] = "insight_markdown"
    slot: str | None = None
    markdown: str | None = None
    template: str | None = None
    variant: Literal["callout", "banner", "subtle"] = "callout"
    badge: str = "诊断"
    lineage_refs: list[str] = Field(default_factory=list)


class EChartsCustomSpec(BaseWidgetSpec):
    type: Literal["echarts_custom"] = "echarts_custom"
    option: dict[str, Any]
    data_bindings: dict[str, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _enforce_static_contract(self) -> "EChartsCustomSpec":
        validate_echarts_custom_option(self.option)
        return self


class ControlBarSpec(BaseWidgetSpec):
    type: Literal["control_bar"] = "control_bar"
    bare: bool = True
    controls: list[GlobalFilterSpec] = Field(default_factory=list)
    download_widget_id: str | None = None
    download_filename: str | None = None


class CustomComponentWidgetSpec(BaseWidgetSpec):
    type: Literal["custom_component"] = "custom_component"
    component_id: str
    props: dict[str, Any] = Field(default_factory=dict)


class ContainerSpec(BaseWidgetSpec):
    type: Literal["card", "layout"]
    layout: Literal["grid", "flex", "stack", "tabs", "fold"] = "grid"
    show_title: bool = True
    default_open: bool = True
    hide_header: bool = False


class ImageSpec(BaseWidgetSpec):
    type: Literal["image"]
    src: str = Field(default="", pattern=r"^($|data:image/(png|jpeg|gif|webp|avif);base64,|assets/[a-zA-Z0-9_.-]+$)")
    alt: str = ""
    fit: Literal["cover", "contain", "fill"] = "contain"


class TextSpec(BaseWidgetSpec):
    type: Literal["text", "badge", "divider"]
    text: str = ""


class ButtonSpec(BaseWidgetSpec):
    type: Literal["button"]
    action: Literal["navigate", "reset", "download"] = "navigate"
    target_widget_id: str | None = None


class InputSpec(BaseWidgetSpec):
    type: Literal["input"]
    input_type: Literal["text", "number", "date", "select", "switch"] = "text"
    filter_id: str | None = None
    options: list[str] = Field(default_factory=list)
    placeholder: str = ""


class HtmlSpec(BaseWidgetSpec):
    type: Literal["html"]
    html: str = ""


BLOCK_MODELS: dict[str, type[BaseWidgetSpec]] = {
    "card": ContainerSpec,
    "layout": ContainerSpec,
    "text": TextSpec,
    "badge": TextSpec,
    "divider": TextSpec,
    "button": ButtonSpec,
    "input": InputSpec,
    "image": ImageSpec,
    "html": HtmlSpec,
    "kpi_strip": KPIStripSpec,
    "trend_dual_axis": TrendDualAxisSpec,
    "stacked_breakdown": StackedBreakdownSpec,
    "metric_flow": MetricFlowSpec,
    "horizontal_bar": HorizontalBarSpec,
    "tree_matrix_table": TreeMatrixTableSpec,
    "funnel_conversion": FunnelConversionSpec,
    "cohort_heatmap": CohortHeatmapSpec,
    "segment_matrix": SegmentMatrixSpec,
    "distribution_hist": DistributionHistSpec,
    "reconcile_diff_card": ReconcileDiffCardSpec,
    "lineage_graph": LineageGraphSpec,
    "data_table": DataTableSpec,
    "insight_markdown": InsightMarkdownSpec,
    "control_bar": ControlBarSpec,
    "echarts_custom": EChartsCustomSpec,
    "custom_component": CustomComponentWidgetSpec,
}


BLOCK_EXAMPLES: dict[str, dict[str, Any]] = {
    "card": {"id": "w_card", "type": "card", "title": "卡片", "layout": "grid", "style": {"padding": 16}},
    "layout": {"id": "w_layout", "type": "layout", "title": "布局", "layout": "stack", "show_title": False},
    "text": {"id": "w_text", "type": "text", "title": "文本", "text": "说明文字"},
    "badge": {"id": "w_badge", "type": "badge", "title": "标记"},
    "divider": {"id": "w_divider", "type": "divider", "title": "分隔线"},
    "image": {"id": "w_image", "type": "image", "title": "图片", "src": ""},
    "button": {"id": "w_button", "type": "button", "title": "重置筛选", "action": "reset"},
    "input": {"id": "w_input", "type": "input", "title": "输入框", "input_type": "text"},
    "html": {"id": "w_html", "type": "html", "title": "HTML", "html": "<p>HTML</p>"},
    "kpi_strip": {
        "id": "w_kpi_core",
        "type": "kpi_strip",
        "title": "核心经营指标",
        "section": "00",
        "section_title": "经营概览",
        "caliber_badge": "净额口径 · 剔除测试账号",
        "span": 12,
        "query": {
            "view": "mart_saas_orders_base",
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
            "filter_bindings": {"date_range": "order_date", "plan_tier": "plan_tier"},
        },
        "items": [
            {"label": "净收入 (Net GMV)", "field": "net_gmv", "format": "currency", "featured": True, "footnote": "已去重并扣除退单冲红"},
            {"label": "付费企业数", "field": "paid_accounts", "format": "integer", "unit": "家", "footnote": "非可加指标，随筛选实时重算"},
            {"label": "客单价 ARPU", "field": "arpu", "format": "currency", "footnote": "净收入 / 去重付费企业数"},
        ],
    },
    "trend_dual_axis": {
        "id": "w_trend_rev",
        "type": "trend_dual_axis",
        "title": "月度净收入与付费企业趋势",
        "section": "01",
        "span": 8,
        "query": {
            "view": "mart_saas_orders_base",
            "dimensions": ["order_month"],
            "measures": [
                {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
            ],
            "sort": [{"field": "order_month", "direction": "asc"}],
        },
        "x_field": "order_month",
        "left_series": [{"field": "net_gmv", "name": "净收入", "chart_type": "bar"}],
        "right_series": [{"field": "paid_accounts", "name": "付费企业数", "chart_type": "line"}],
        "left_axis_name": "金额 (¥)",
        "right_axis_name": "企业数",
    },
    "stacked_breakdown": {
        "id": "w_stack_tier",
        "type": "stacked_breakdown",
        "title": "按产品线与客户分层收入拆解",
        "section": "01",
        "span": 6,
        "query": {
            "view": "mart_saas_orders_base",
            "dimensions": ["order_month", "plan_tier"],
            "measures": [{"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2}],
            "sort": [{"field": "order_month", "direction": "asc"}],
        },
        "x_field": "order_month",
        "series_field": "plan_tier",
        "y_field": "net_gmv",
        "chart_mode": "bar",
    },
    "metric_flow": {
        "id": "w_flow_main",
        "type": "metric_flow",
        "title": "收入主线链路",
        "section": "02",
        "span": 12,
        "bare": True,
        "query": {
            "view": "mart_saas_orders_base",
            "measures": [
                {"alias": "first_gmv", "op": "sum", "column": "net_amount", "round": 2},
                {"alias": "re_gmv", "op": "sum", "column": "net_amount", "round": 2},
                {"alias": "total_gmv", "op": "sum", "column": "net_amount", "round": 2},
                {"alias": "rev", "op": "sum", "column": "paid_amount", "round": 2},
            ],
        },
        "steps": [
            {"title": "完成首购", "value_field": "first_gmv", "sub_label": "首购净GMV", "tone": "blue", "operator_after": "+"},
            {"title": "续费 / 复购", "value_field": "re_gmv", "sub_label": "复购净GMV", "tone": "green", "operator_after": "="},
            {"title": "净额GMV（合计）", "value_field": "total_gmv", "sub_label": "净额GMV", "tone": "main", "operator_after": "→"},
            {"title": "确认 / 递延", "value_field": "rev", "sub_label": "计收收入", "tone": "green"},
        ],
    },
    "horizontal_bar": {
        "id": "w_hbar_struct",
        "type": "horizontal_bar",
        "title": "商品结构",
        "section": "01",
        "span": 4,
        "label_field": "label",
        "value_field": "val",
        "label_mode": "percent",
        "query": {
            "view": "mart_saas_orders_base",
            "dimensions": ["product_line"],
            "measures": [{"alias": "val", "op": "sum", "column": "net_amount", "round": 2}],
        },
    },
    "tree_matrix_table": {
        "id": "w_weekly_tree",
        "type": "tree_matrix_table",
        "title": "周报核心指标",
        "section": "05",
        "span": 12,
        "bare": True,
        "entity_label": "业务线",
        "unit_note": "周报核心指标 · 金额单位：元",
        "default_expanded": True,
    },
    "funnel_conversion": {
        "id": "w_funnel",
        "type": "funnel_conversion",
        "title": "订单履约转化漏斗",
        "span": 6,
        "query": {"view": "mart_funnel_stages", "columns": ["stage", "cnt", "conv_rate"]},
        "stage_field": "stage",
        "value_field": "cnt",
        "rate_field": "conv_rate",
    },
    "cohort_heatmap": {
        "id": "w_cohort",
        "type": "cohort_heatmap",
        "title": "月度付费客户留存热力图",
        "span": 12,
        "query": {"view": "mart_cohort_retention", "columns": ["cohort_month", "period_idx", "retention_rate"]},
        "row_field": "cohort_month",
        "col_field": "period_idx",
        "value_field": "retention_rate",
        "value_format": "percent",
    },
    "segment_matrix": {
        "id": "w_seg",
        "type": "segment_matrix",
        "title": "渠道与分层价值矩阵",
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
        },
        "label_field": "channel",
        "category_field": "plan_tier",
        "x_field": "paid_accounts",
        "y_field": "arpu",
        "size_field": "net_gmv",
        "x_label": "付费企业数",
        "y_label": "客单价 ARPU (¥)",
    },
    "distribution_hist": {
        "id": "w_hist",
        "type": "distribution_hist",
        "title": "单笔订单金额分布",
        "span": 6,
        "query": {"view": "mart_order_buckets", "columns": ["bucket", "order_count"]},
        "bucket_field": "bucket",
        "count_field": "order_count",
    },
    "reconcile_diff_card": {
        "id": "w_rec_orders_payments",
        "type": "reconcile_diff_card",
        "title": "订单净额 vs 实付流水交叉对账",
        "section": "00",
        "span": 12,
        "left_label": "去重订单净额",
        "right_label": "实付结算总额",
        "left_value": 1000000.0,
        "right_value": 985000.0,
        "diff_value": 15000.0,
        "diff_pct": 1.5,
        "status": "warning",
        "root_causes": [
            {"root_cause": "RIGHT_ONLY_ORPHAN", "key_count": 24, "diff_sum": -180000.0},
            {"root_cause": "VALUE_MISMATCH", "key_count": 32, "diff_sum": 195000.0},
        ],
    },
    "lineage_graph": {
        "id": "w_lineage",
        "type": "lineage_graph",
        "title": "多表关系图谱与血缘审计",
        "section": "00",
        "span": 12,
        "source": "project_lineage",
    },
    "data_table": {
        "id": "w_table_breakdown",
        "type": "data_table",
        "title": "分渠道经营明细表",
        "section": "02",
        "span": 12,
        "query": {
            "view": "mart_saas_orders_base",
            "dimensions": ["channel", "product_line"],
            "measures": [
                {"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2},
                {"alias": "paid_accounts", "op": "count_distinct", "column": "account_id", "where": "is_paid_order"},
            ],
            "sort": [{"field": "net_gmv", "direction": "desc"}],
        },
        "columns": [
            {"field": "channel", "label": "渠道", "format": "text"},
            {"field": "product_line", "label": "产品线", "format": "text"},
            {"field": "net_gmv", "label": "净收入", "format": "currency"},
            {"field": "paid_accounts", "label": "付费企业数", "format": "number"},
        ],
    },
    "insight_markdown": {
        "id": "w_diag",
        "type": "insight_markdown",
        "title": "核心诊断结论",
        "section": "00",
        "span": 12,
        "slot": "executive_diagnosis",
        "badge": "诊断",
    },
    "control_bar": {
        "id": "w_s04_ren_controls",
        "type": "control_bar",
        "title": "续费监控局部筛选",
        "section": "04",
        "span": 12,
        "bare": True,
        "controls": [
            {
                "id": "s04_gran",
                "label": "时间粒度",
                "type": "select",
                "display": "pills",
                "default": "month",
                "options": [
                    {"label": "按月", "value": "month"},
                    {"label": "按周", "value": "week"},
                ],
            }
        ],
    },
    "echarts_custom": {
        "id": "w_custom_bar",
        "type": "echarts_custom",
        "title": "受控自定义图表（仅静态 JSON 与主题色令牌）",
        "span": 6,
        "option": {
            "tooltip": {"trigger": "axis"},
            "xAxis": {"type": "category", "data": ["Enterprise", "Growth", "Starter"]},
            "yAxis": {"type": "value"},
            "series": [{"type": "bar", "data": [120, 88, 45], "itemStyle": {"color": "$palette.0"}}],
        },
    },
    "custom_component": {
        "id": "w_comp_demo",
        "type": "custom_component",
        "component_id": "exec_target_card",
        "title": "自定义声明式目标达成卡",
        "section": "00",
        "span": 6,
        "props": {"target_label": "Q4 目标"},
        "query": {
            "view": "mart_saas_orders_base",
            "measures": [{"alias": "net_gmv", "op": "sum", "column": "net_amount", "round": 2}],
        },
    },
}


def validate_widget_spec(spec: dict[str, Any], *, preserve_shape: bool = False) -> dict[str, Any]:
    """Validate widget JSON against its preset Block model and static contract."""
    btype = spec.get("type")
    if btype not in BLOCK_MODELS:
        raise StaticContractError(
            f"Unknown block type '{btype}'. Call `schema list` for valid block types.",
            details={"available_blocks": sorted(BLOCK_MODELS)},
        )
    model_cls = BLOCK_MODELS[btype]
    parsed = model_cls.model_validate(spec)
    result = parsed.model_dump(mode="json", exclude_unset=preserve_shape)
    # Keep leaf payloads compact and do not manufacture style overrides.
    for key in ("parent_id", "style"):
        if result.get(key) is None:
            result.pop(key, None)
    if parsed.style:
        result["style"] = parsed.style.model_dump(exclude_none=True)
        if btype in {"card", "layout"} and result["style"].get("padding") is not None:
            # Reserve a small, predictable hit area so a zero-padding parent
            # remains referenceable in the raw dashboard view.
            result["style"]["padding"] = max(MIN_CONTAINER_REFERENCE_PADDING, result["style"]["padding"])
    return result


def get_block_schema(block_type: str) -> dict[str, Any]:
    if block_type not in BLOCK_MODELS:
        raise StaticContractError(
            f"Unknown block type '{block_type}'. Available: {sorted(BLOCK_MODELS)}"
        )
    model_cls = BLOCK_MODELS[block_type]
    return {
        "block_type": block_type,
        "json_schema": model_cls.model_json_schema(),
        "minimal_example": BLOCK_EXAMPLES[block_type],
        "global_filter_rules": (
            "Bind `query.view` to a base-grain DuckDB view retaining global filter dimensions; "
            "declare non-additive metrics (count_distinct, ratio) in `query.measures` so DuckDB recomputes them "
            "on filter pushdown, or explicitly set `query.ignore_filters`."
        ),
    }


def list_all_schemas() -> dict[str, Any]:
    return {
        "themes": list(BUILTIN_THEMES.values()),
        "templates": list(BUILTIN_TEMPLATES.values()),
        "blocks": [
            {"type": k, "title": BLOCK_EXAMPLES[k].get("title", k)} for k in BLOCK_MODELS.keys()
        ],
    }
