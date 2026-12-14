"""Pydantic v2 schema definitions for BI Harness Studio Dataset Documentation (`data-doc`)."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

DOC_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$")
SECRET_UGI_RE = re.compile(
    r"(user_(?:read|write)_ugi[^\n=]*=\s*(?!\$\{[A-Z0-9_]+\})[^\s;'\"]+[,:][^\s;'\"]+|"
    r"hadoop\.job\.ugi['\"]?\s*=\s*['\"]?(?!\$\{[A-Z0-9_]+\})[^'\"\s]+,[^'\"\s]+|"
    r"eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})",
    re.IGNORECASE,
)


class CalloutSpec(BaseModel):
    tone: Literal["info", "warn"] = "info"
    title: str
    body: str


class OverviewRow(BaseModel):
    label: str
    value: str


class TableColumnSpec(BaseModel):
    label: str
    width: str | None = None


class DefineBlock(BaseModel):
    heading: str
    intro: str | None = None
    columns: list[TableColumnSpec] = Field(default_factory=list)
    rows: list[list[str]] = Field(default_factory=list)
    note: str | None = None
    callout: CalloutSpec | None = None


class MetricRow(BaseModel):
    name: str
    definition: str
    note: str = ""


class RuleRow(BaseModel):
    title: str
    detail: str
    highlight: bool = False


class LineageNode(BaseModel):
    name: str
    desc: str = ""
    kind: Literal["table", "afs", "csv", "view", "downstream"] = "table"


class LineageStep(BaseModel):
    text: str
    tone: Literal["primary", "muted", "danger"] = "primary"


class LineageTargetBox(BaseModel):
    name_lines: list[str]
    subtitle: str = ""
    bullets: list[LineageStep] = Field(default_factory=list)


class LineageTableRow(BaseModel):
    name: str
    role: str
    desc: str


class LineageSpec(BaseModel):
    svg_raw: str | None = None
    upstream_title: str = "上游依赖"
    upstream_nodes: list[LineageNode] = Field(default_factory=list)
    cte_title: str = "核心处理逻辑"
    cte_steps: list[LineageStep] = Field(default_factory=list)
    target_title: str = "输出与下游"
    target_box: LineageTargetBox | None = None
    downstream_nodes: list[LineageNode] = Field(default_factory=list)
    upstream_table: list[LineageTableRow] = Field(default_factory=list)
    downstream_table: list[LineageTableRow] = Field(default_factory=list)


class FieldEntry(BaseModel):
    name: str
    desc: str
    type: str | None = None
    is_partition: bool = False


class FieldGroup(BaseModel):
    title: str
    fields: list[FieldEntry] = Field(default_factory=list)


class SqlTabSpec(BaseModel):
    id: str
    label: str
    lang: str = "hive / spark sql"
    code: str
    callout: CalloutSpec | None = None


class ChangelogEntry(BaseModel):
    version: str
    date: str
    content: str


class DataDocSpec(BaseModel):
    """Canonical dataset documentation contract rendered to single-file 8-section HTML."""

    schema_version: int = 1
    doc_id: str = Field(..., description="Unique document identifier, usually the physical table name.")
    table_name: str = Field(..., description="Physical table name without database prefix.")
    full_table_name: str = Field(..., description="Fully-qualified table name, e.g. demo.default.table.")
    title: str = Field(..., description="Header H1 display title, e.g. 企业版订单权益明细宽表 · 数据集文档.")
    page_title: str | None = Field(default=None, description="HTML <title>, defaults to `{table_name} · 数据文档`.")
    subtitle: str = Field(..., description="Header subtitle line (full table · granularity · cycle · version).")
    version: str = Field(default="V1", description="Document version tag.")
    data_status: Literal["online", "draft", "deprecated"] = Field(
        default="online", description="Table production status."
    )
    updated_at: str | None = None

    # Section 1: 一、表概述
    overview_rows: list[OverviewRow] = Field(default_factory=list)
    overview_callouts: list[CalloutSpec] = Field(default_factory=list)

    # Section 2: 二、关键业务定义
    definitions: list[DefineBlock] = Field(default_factory=list)

    # Section 3: 三、关键指标口径
    metrics: list[MetricRow] = Field(default_factory=list)
    metrics_callouts: list[CalloutSpec] = Field(default_factory=list)

    # Section 4: 四、业务规则与注意事项
    rules: list[RuleRow] = Field(default_factory=list)
    rules_callouts: list[CalloutSpec] = Field(default_factory=list)

    # Section 5: 五、上下游依赖
    lineage: LineageSpec = Field(default_factory=LineageSpec)

    # Section 6: 六、字段字典
    fields_summary: str | None = None
    field_groups: list[FieldGroup] = Field(default_factory=list)

    # Section 7: 七、完整 SQL
    sql_tabs: list[SqlTabSpec] = Field(default_factory=list)

    # Section 8: 八、版本变更记录
    changelog: list[ChangelogEntry] = Field(default_factory=list)
    closing_callout: CalloutSpec | None = None

    @field_validator("doc_id")
    @classmethod
    def _validate_doc_id(cls, v: str) -> str:
        s = v.strip()
        if not DOC_ID_RE.match(s):
            raise ValueError(
                f"Invalid doc_id '{v}'. Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{{0,127}}$."
            )
        return s

    @model_validator(mode="after")
    def _check_secrets_and_sql_tabs(self) -> "DataDocSpec":
        seen_tabs: set[str] = set()
        for tab in self.sql_tabs:
            if tab.id in seen_tabs:
                raise ValueError(f"Duplicate sql_tab id '{tab.id}'.")
            seen_tabs.add(tab.id)
            if SECRET_UGI_RE.search(tab.code):
                raise ValueError(
                    f"Sensitive credential/UGI literal detected in SQL tab '{tab.id}'. "
                    "Replace with placeholder such as `${AFS_UGI}` before saving."
                )
        for row in self.overview_rows:
            if SECRET_UGI_RE.search(row.value):
                raise ValueError("Sensitive credential/UGI literal detected in overview_rows.")
        return self

    def field_counts(self) -> tuple[int, int, int]:
        """Return (total_fields, business_fields, partition_fields)."""
        total = 0
        part = 0
        for g in self.field_groups:
            for f in g.fields:
                total += 1
                if f.is_partition:
                    part += 1
        return total, total - part, part
