//! Widget block schemas, built-in themes, and validation mirroring `bi_harness.page.schemas`.

use bih_core::{HarnessError, HarnessResult};
use serde_json::{json, Map, Value};

pub const BUILTIN_THEMES: &[&str] = &[
    "exec_brief",
    "deep_dive",
    "dark_cockpit",
    "minimal_paper",
    "editorial_news",
];

pub const KNOWN_WIDGET_TYPES: &[&str] = &[
    "card",
    "layout",
    "text",
    "badge",
    "divider",
    "image",
    "button",
    "input",
    "html",
    "kpi_strip",
    "trend_dual_axis",
    "cohort_heatmap",
    "distribution_hist",
    "funnel_conversion",
    "segment_matrix",
    "horizontal_bar",
    "stacked_breakdown",
    "data_table",
    "tree_matrix_table",
    "insight_markdown",
    "reconcile_diff_card",
    "lineage_graph",
    "control_bar",
    "echarts_custom",
    "custom_component",
];

pub fn validate_widget_spec(widget: &Value) -> HarnessResult<()> {
    let obj = widget
        .as_object()
        .ok_or_else(|| HarnessError::new("看板组件格式不匹配"))?;
    let wtype = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| HarnessError::new("组件缺少 type 字段"))?;
    if !KNOWN_WIDGET_TYPES.contains(&wtype) {
        return Err(HarnessError::new(format!("不支持的组件类型：{wtype}")));
    }
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if id.is_empty() {
        return Err(HarnessError::new("组件缺少 id 字段"));
    }
    if wtype == "image" {
        if let Some(src) = obj.get("src").and_then(Value::as_str) {
            if !src.is_empty()
                && !src.starts_with("data:image/")
                && !src.starts_with("assets/")
            {
                return Err(HarnessError::new("图片地址仅支持内置 assets/ 或 data:image/"));
            }
        }
    }
    Ok(())
}

pub fn block_examples() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("card".into(), json!({"id": "w_card", "type": "card", "title": "卡片", "layout": "grid", "style": {"padding": 16}}));
    m.insert("layout".into(), json!({"id": "w_layout", "type": "layout", "title": "布局", "layout": "stack", "show_title": false}));
    m.insert("text".into(), json!({"id": "w_text", "type": "text", "title": "文本", "text": "说明文字"}));
    m.insert("badge".into(), json!({"id": "w_badge", "type": "badge", "title": "标记"}));
    m.insert("divider".into(), json!({"id": "w_divider", "type": "divider", "title": "分隔线"}));
    m.insert("image".into(), json!({"id": "w_image", "type": "image", "title": "图片", "src": ""}));
    m.insert("button".into(), json!({"id": "w_button", "type": "button", "title": "重置筛选", "action": "reset"}));
    m.insert("input".into(), json!({"id": "w_input", "type": "input", "title": "输入框", "input_type": "text"}));
    m.insert("html".into(), json!({"id": "w_html", "type": "html", "title": "HTML", "html": "<p>HTML</p>"}));
    m.insert("kpi_strip".into(), json!({"id": "w_kpi", "type": "kpi_strip", "title": "核心指标", "items": []}));
    m.insert("trend_dual_axis".into(), json!({"id": "w_trend", "type": "trend_dual_axis", "title": "趋势图", "x_field": "dt", "left_bars": [], "right_lines": []}));
    m.insert("horizontal_bar".into(), json!({"id": "w_bar", "type": "horizontal_bar", "title": "柱状排行", "label_field": "name", "value_field": "val"}));
    m.insert("stacked_breakdown".into(), json!({"id": "w_stack", "type": "stacked_breakdown", "title": "堆叠拆解", "x_field": "dt", "value_fields": []}));
    m.insert("data_table".into(), json!({"id": "w_table", "type": "data_table", "title": "明细表", "columns": []}));
    m.insert("tree_matrix_table".into(), json!({"id": "w_tree_table", "type": "tree_matrix_table", "title": "树形矩阵表", "columns": []}));
    m.insert("insight_markdown".into(), json!({"id": "w_md", "type": "insight_markdown", "title": "结论洞察", "markdown": ""}));
    m.insert("control_bar".into(), json!({"id": "w_ctl", "type": "control_bar", "title": "筛选栏", "controls": []}));
    m.insert("echarts_custom".into(), json!({"id": "w_ec", "type": "echarts_custom", "title": "自定义图表", "option": {}}));
    m.insert("custom_component".into(), json!({"id": "w_custom", "type": "custom_component", "title": "自定义组件", "component_id": ""}));
    m
}

pub fn get_block_schema(block_type: &str) -> HarnessResult<Value> {
    if !KNOWN_WIDGET_TYPES.contains(&block_type) {
        return Err(HarnessError::not_found(format!(
            "未知组件类型：{block_type}"
        )));
    }
    let examples = block_examples();
    let example = examples
        .get(block_type)
        .cloned()
        .unwrap_or_else(|| json!({"id": format!("w_{block_type}"), "type": block_type, "title": block_type}));
    let mut props = Map::new();
    props.insert("id".into(), json!({"type": "string"}));
    props.insert("type".into(), json!({"const": block_type}));
    props.insert("title".into(), json!({"type": "string"}));
    props.insert("subtitle".into(), json!({"type": ["string", "null"]}));
    props.insert("span".into(), json!({"type": "integer", "minimum": 1, "maximum": 12}));
    props.insert("height".into(), json!({"type": ["integer", "null"]}));
    if matches!(block_type, "card" | "layout") {
        props.insert("layout".into(), json!({"type": "string", "enum": ["grid", "flex", "stack", "tabs", "fold"]}));
        props.insert("show_title".into(), json!({"type": "boolean"}));
        props.insert("default_open".into(), json!({"type": "boolean"}));
        props.insert("hide_header".into(), json!({"type": "boolean"}));
    }
    if block_type == "html" {
        props.insert("html".into(), json!({"type": "string"}));
    }
    if block_type == "insight_markdown" {
        props.insert("markdown".into(), json!({"type": "string"}));
    }
    Ok(json!({
        "type": block_type,
        // Keep the CLI and Studio schema contracts in sync.
        "minimal_example": example,
        "json_schema": {"type":"object", "properties":props},
        "example": example,
        "schema": {
            "type": "object",
            "properties": props
        }
    }))
}

pub fn list_all_schemas() -> Value {
    let mut blocks = Map::new();
    for &k in KNOWN_WIDGET_TYPES {
        if let Ok(s) = get_block_schema(k) {
            blocks.insert(k.to_string(), s);
        }
    }
    json!({
        "themes": BUILTIN_THEMES,
        "blocks": blocks,
        "examples": block_examples(),
    })
}
