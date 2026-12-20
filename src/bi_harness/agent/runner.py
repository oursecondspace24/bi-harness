"""Lightweight built-in OpenAI-compatible Tool-Calling Agent Runner (optional when API key configured)."""

from __future__ import annotations

import asyncio
import json
import uuid
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable
from itertools import count

import httpx

from bi_harness.agent import card_tools
from bi_harness.agent import preview as preview_tools
from bi_harness.agent import external_tools
from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER, classify_tool_category
from bi_harness.agent.compactor import compact_chat_history, estimate_context_usage, estimate_history_tokens
from bi_harness.agent.llm_config import (
    ResolvedLLMConfig,
    context_window_ref,
    effort_parameters,
    llm_auth_headers,
    output_limit,
    resolve_effective_llm_config,
    supports_images,
)
from bi_harness.agent.mcp_client import call_external_mcp_tool, get_cached_mcp_tools
from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.agent.sessions import Journal, current_permission, current_session
from bi_harness.agent.slash import selected_skills
from bi_harness.agent.tool_history import execution_result, execution_start
from bi_harness.assets.manager import AssetManager
from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.state import StateManager
from bi_harness.core.storage import RevisionConflict
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import validate_ident
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page import changes, documents, models
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import get_block_schema, list_all_schemas
from bi_harness.sandbox.runner import run_python_sandbox
from bi_harness.skills import registry
from bi_harness.skills.manager import SkillManager
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import list_views

turn_scope = ContextVar("turn_scope", default=None)
file_versions = ContextVar("file_versions", default=None)
widget_versions = ContextVar("widget_versions", default=None)


@dataclass
class LLMConfig:
    api_key: str
    base_url: str
    model: str
    protocol: str = "openai"
    source: str = "env"

    @classmethod
    def from_env_or_override(
        cls,
        override: dict[str, Any] | None = None,
        workspace: Workspace | None = None,
    ) -> "LLMConfig | None":
        eff: ResolvedLLMConfig | None = resolve_effective_llm_config(workspace=workspace, override=override)
        if eff is None:
            return None
        return cls(
            api_key=eff.api_key,
            base_url=eff.base_url,
            model=eff.model,
            protocol=eff.protocol,
            source=eff.source,
        )


def _all_openai_tools() -> list[dict[str, Any]]:
    tools = [*OPENAI_TOOL_SCHEMAS, *external_tools.TOOL_SCHEMAS]
    tools.extend(preview_tools.TOOL_SCHEMAS)
    for _srv, mcp_tools in get_cached_mcp_tools().items():
        for mt in mcp_tools:
            tools.append(
                {
                    "type": "function",
                    "function": {
                        "name": mt["full_name"],
                        "description": f"[MCP:{mt['server']}] {mt.get('description') or mt['name']}",
                        "parameters": mt.get("inputSchema") or {"type": "object", "properties": {}},
                    },
                }
            )
    return tools


def _to_anthropic_tools() -> list[dict[str, Any]]:
    tools: list[dict[str, Any]] = []
    for item in _all_openai_tools():
        fn = item.get("function") or {}
        tools.append(
            {
                "name": fn["name"],
                "description": fn.get("description") or "",
                "input_schema": fn.get("parameters") or {"type": "object", "properties": {}},
            }
        )
    return tools


OPENAI_TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "skill_install",
            "description": "Preview an explicitly requested skill installation from a local folder, HTTPS ZIP, raw SKILL.md or Git repository. Requires user confirmation before installation. Do not run setup scripts.",
            "parameters": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "scope": {"type": "string", "enum": ["user", "project"]},
                    "ref": {"type": "string"},
                    "subdir": {"type": "string"},
                },
                "required": ["source"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "context_index",
            "description": "Read shared/INDEX.md global knowledge summary.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "skill_list",
            "description": "List installed domain skills and their audit commands.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "skill_load",
            "description": "Load full SKILL.md methodology and macros for a domain skill.",
            "parameters": {
                "type": "object",
                "properties": {"skill_name": {"type": "string"}},
                "required": ["skill_name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "skill_run",
            "description": "Run a deterministic skill audit command `<skill_name>:<audit_cmd>`.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "args": {"type": "object"},
                },
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "audit_discover",
            "description": "Discover cross-table join keys (exact + dirty-key cleaned), cardinality, fan-out, orphans, and interval overlaps.",
            "parameters": {
                "type": "object",
                "properties": {"tables": {"type": "array", "items": {"type": "string"}}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "audit_reconcile",
            "description": "Reconcile metrics across two tables/views with slice diffs and root-cause tags.",
            "parameters": {
                "type": "object",
                "properties": {
                    "left_relation": {"type": "string"},
                    "right_relation": {"type": "string"},
                    "key": {
                        "type": "string",
                        "description": "Single or comma-separated composite key columns in left relation",
                    },
                    "metric": {"type": "string"},
                    "right_key": {
                        "type": "string",
                        "description": "Single or comma-separated composite key columns in right relation",
                    },
                    "right_metric": {"type": "string"},
                    "dims": {"type": "array", "items": {"type": "string"}},
                    "ignore_zero_diff": {"type": "boolean", "description": "Treat zero-diff unmatched rows as matched"},
                },
                "required": ["left_relation", "right_relation", "key", "metric"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "view_upsert",
            "description": "Create/replace a DuckDB view with optional `-- @grain`, `-- @parent`, `-- @conserve` headers.",
            "parameters": {
                "type": "object",
                "properties": {
                    "view_name": {"type": "string"},
                    "sql_text": {"type": "string"},
                    "strict": {"type": "boolean"},
                },
                "required": ["view_name", "sql_text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "view_list",
            "description": "List saved DuckDB views, row counts, schemas, and contract metadata.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "schema_list",
            "description": "List available themes, page templates, and preset block types.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "schema_block",
            "description": "Fetch JSON Schema and minimal example for a specific preset block type.",
            "parameters": {
                "type": "object",
                "properties": {"block_type": {"type": "string"}},
                "required": ["block_type"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "page_inspect",
            "description": "Inspect current page.json template, theme, widgets, insights, and active phase/lock.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "page_init",
            "description": "Initialize page skeleton with template and theme.",
            "parameters": {
                "type": "object",
                "properties": {
                    "template": {"type": "string"},
                    "theme": {"type": "string"},
                    "title": {"type": "string"},
                    "subtitle": {"type": "string"},
                },
                "required": ["template", "theme"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "widget_get",
            "description": "Read a card by ID with its revision and subtree_revision before editing its tree.",
            "parameters": {
                "type": "object",
                "properties": {"widget_id": {"type": "string"}},
                "required": ["widget_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "widget_tree",
            "description": "Move, copy or delete a card with its descendants. Use widget_get first. Index starts at zero after removal. A move without parent_id goes to the root. A copy defaults to the same parent.",
            "parameters": {
                "type": "object",
                "properties": {
                    "widget_id": {"type": "string"},
                    "action": {"type": "string", "enum": ["move", "copy", "delete"]},
                    "parent_id": {"type": "string"},
                    "index": {"type": "integer", "minimum": 0},
                    "subtree_revision": {"type": "string"},
                },
                "required": ["widget_id", "action", "subtree_revision"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "widget_upsert",
            "description": "Add or replace a widget by ID. Use type card or layout as a container, and set parent_id on each child. Use widget_tree to move an existing card.",
            "parameters": {
                "type": "object",
                "properties": {
                    "widget_id": {"type": "string"},
                    "spec": {"type": "object"},
                },
                "required": ["widget_id", "spec"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "widget_patch",
            "description": "Apply incremental JSON Merge Patch to an existing widget.",
            "parameters": {
                "type": "object",
                "properties": {
                    "widget_id": {"type": "string"},
                    "patch": {"type": "object"},
                },
                "required": ["widget_id", "patch"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "insight_set",
            "description": "Set markdown conclusion content for a named insight slot.",
            "parameters": {
                "type": "object",
                "properties": {
                    "slot_id": {"type": "string"},
                    "markdown": {"type": "string"},
                },
                "required": ["slot_id", "markdown"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "gate_request",
            "description": "Submit Phase 1 confirmation checklist and pause for analyst approval.",
            "parameters": {
                "type": "object",
                "properties": {
                    "summary_markdown": {"type": "string"},
                    "proposed_decisions": {"type": "array", "items": {"type": "object"}},
                },
                "required": ["summary_markdown"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "context_propose",
            "description": "Submit a knowledge proposal draft for human approval into shared/.",
            "parameters": {
                "type": "object",
                "properties": {
                    "proposal_type": {"type": "string"},
                    "title": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["proposal_type", "title", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "source_list",
            "description": "List Explore-stage raw Excel/CSV/Parquet sources and their sheets without creating tables.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "source_preview",
            "description": "Preview any Excel sheet or CSV/Parquet file on the fly with zero table creation.",
            "parameters": {
                "type": "object",
                "properties": {
                    "source_id": {"type": "string"},
                    "sheet": {"type": "string"},
                    "limit": {"type": "integer"},
                },
                "required": ["source_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "source_materialize",
            "description": "BI stage: physically materialize selected sources/sheets into workspace.duckdb tables.",
            "parameters": {
                "type": "object",
                "properties": {
                    "specs": {"type": "array", "items": {"type": "object"}},
                },
                "required": ["specs"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "explore_render",
            "description": "Render an inline Explore card (`table`, `chart`, `caliber_diff`, `note`, `image_ref`) directly in GUI without creating DuckDB tables.",
            "parameters": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string"},
                    "title": {"type": "string"},
                    "payload": {"type": "object"},
                    "subtitle": {"type": "string"},
                    "source_ref": {"type": "string"},
                },
                "required": ["kind", "title", "payload"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "asset_list",
            "description": "List uploaded/pasted project image assets with tags, captions, and extracted notes.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "asset_update_notes",
            "description": "Write back extracted baseline figures or caliber rules from a screenshot into asset metadata and optionally pin to Project Memory.",
            "parameters": {
                "type": "object",
                "properties": {
                    "asset_id": {"type": "string"},
                    "extracted_notes": {"type": "string"},
                    "pin_to_memory": {"type": "boolean"},
                },
                "required": ["asset_id", "extracted_notes"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "memory_read",
            "description": "Read Tier-2 Project Memory (`MEMORY.md`, structured caliber ledger `calibers.json`, and pinned notes).",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "memory_upsert_caliber",
            "description": "Record or update a metric's A/B candidate calibers, diff summary, and confirmed formula in project memory.",
            "parameters": {
                "type": "object",
                "properties": {
                    "metric": {"type": "string"},
                    "confirmed_formula": {"type": "string"},
                    "candidates": {"type": "array", "items": {"type": "object"}},
                    "diff_summary": {"type": "string"},
                    "status": {"type": "string"},
                    "source_ref": {"type": "string"},
                },
                "required": ["metric"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "memory_search",
            "description": "Search across all project memories, caliber ledgers, explore cards, and shared knowledge.",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fs_tree",
            "description": "List files and directories inside the opened workspace folder (data, SQL, Python, Markdown).",
            "parameters": {
                "type": "object",
                "properties": {"max_depth": {"type": "integer", "default": 4}},
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fs_read",
            "description": "Read a text/code file (SQL, Python, Markdown, JSON) inside the opened workspace folder.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fs_write",
            "description": "Create or overwrite a SQL/Python/Markdown/JSON file inside the opened workspace folder.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fs_edit",
            "description": "Replace a targeted text block inside an existing file in the opened workspace folder.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "old_text": {"type": "string"},
                    "new_text": {"type": "string"},
                },
                "required": ["path", "old_text", "new_text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fs_glob",
            "description": "Find files matching a glob pattern (e.g. '*.csv', 'views/*.sql') inside the opened folder.",
            "parameters": {
                "type": "object",
                "properties": {"pattern": {"type": "string"}},
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "fs_grep",
            "description": "Search text/regex across code and markdown files in the opened folder.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string"},
                    "glob_pattern": {"type": "string", "default": "*"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "data_preview_path",
            "description": "Zero-copy preview any CSV/Excel/Parquet/JSON file inside the opened folder (schema, null rates, rows, sheets).",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "sheet": {"type": "string"},
                    "limit": {"type": "integer", "default": 50},
                },
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "sql_run",
            "description": "Execute DuckDB SQL in the opened folder context (supports querying project tables/views or relative CSV/Parquet paths).",
            "parameters": {
                "type": "object",
                "properties": {
                    "sql": {"type": "string"},
                    "limit": {"type": "integer", "default": 200},
                },
                "required": ["sql"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "py_run_file",
            "description": "Run a Python analytics snippet or script inside the opened folder (auto-captures Matplotlib charts & bih_show tables for live GUI display).",
            "parameters": {
                "type": "object",
                "properties": {
                    "code": {"type": "string"},
                    "path": {"type": "string"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "catalog_list",
            "description": "List all built-in and custom BI themes, page templates, reusable modules/cards, and declarative custom components.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "catalog_upsert_theme",
            "description": "Create or update a validated custom BI theme (6-digit hex palette & semantic tokens) usable in Studio and Offline WASM export.",
            "parameters": {
                "type": "object",
                "properties": {
                    "spec": {"type": "object"},
                    "scope": {"type": "string", "enum": ["global", "project"], "default": "global"},
                },
                "required": ["spec"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "catalog_upsert_template",
            "description": "Create or update a reusable BI page template with theme, global filters, section_meta, and widget skeletons.",
            "parameters": {
                "type": "object",
                "properties": {
                    "spec": {"type": "object"},
                    "scope": {"type": "string", "enum": ["global", "project"], "default": "global"},
                },
                "required": ["spec"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "catalog_upsert_module",
            "description": "Create or update a reusable BI section or card module preset (`widgets` validated against WidgetSpec).",
            "parameters": {
                "type": "object",
                "properties": {
                    "spec": {"type": "object"},
                    "scope": {"type": "string", "enum": ["global", "project"], "default": "global"},
                },
                "required": ["spec"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "catalog_upsert_component",
            "description": "Create or update a declarative custom BI component DSL (`grid/stack/metric/text/badge/progress/divider/chart/table`, zero arbitrary JS/HTML).",
            "parameters": {
                "type": "object",
                "properties": {
                    "spec": {"type": "object"},
                    "scope": {"type": "string", "enum": ["global", "project"], "default": "global"},
                },
                "required": ["spec"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "catalog_apply_module",
            "description": "Instantiate a custom BI module/card preset and insert its widgets into the current project's page.json.",
            "parameters": {
                "type": "object",
                "properties": {
                    "module_id": {"type": "string"},
                    "section": {"type": "string"},
                    "section_title": {"type": "string"},
                    "id_prefix": {"type": "string"},
                    "param_overrides": {"type": "object"},
                },
                "required": ["module_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "ask_user_choice",
            "description": "Interactive `/grill-me` tool: pause and ask the user ONE clear design/caliber question with clickable options.",
            "parameters": {
                "type": "object",
                "properties": {
                    "question": {"type": "string"},
                    "options": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "2 to 4 clear choices; put the recommended choice first.",
                    },
                    "allow_multi": {"type": "boolean", "default": False},
                    "context_note": {"type": "string"},
                },
                "required": ["question", "options"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "emit_plan",
            "description": "Interactive `/plan` tool: present a structured implementation plan and wait for the user to approve before making edits.",
            "parameters": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "summary": {"type": "string"},
                    "steps": {"type": "array", "items": {"type": "string"}},
                    "affected_files": {"type": "array", "items": {"type": "string"}},
                    "verification_items": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["title", "steps"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "goal_checklist_update",
            "description": "Interactive `/goal` tool: update the live milestone checklist shown to the user during autonomous multi-step execution.",
            "parameters": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "title": {"type": "string"},
                                "status": {"type": "string", "enum": ["pending", "in_progress", "done"]},
                                "note": {"type": "string"},
                            },
                            "required": ["title", "status"],
                        },
                    }
                },
                "required": ["items"],
            },
        },
    },
]


for name, desc, props in [
    (
        "data_ingest",
        "将用户指定的数据文件导入当前看板。无绑定看板时自动创建一张草稿，后续导入沿用同一张看板。",
        {key: {"type": "string"} for key in ("source", "table_name", "source_table", "source_schema", "sheet_name")},
    ),
    ("terminal_run", "执行本地终端命令，返回退出码与输出。无需交互，120 秒超时。", {"command": {"type": "string"}}),
    (
        "aggregate",
        "只读汇总单表指标，返回统计结果而非原始明细。op: sum, count, count_distinct, min, max, avg。",
        {
            "dataset": {"type": "string"},
            "column": {"type": "string"},
            "op": {"type": "string", "enum": ["sum", "count", "count_distinct", "min", "max", "avg"]},
        },
    ),
    ("dataset_schema", "获取本地关系、字段及类型，不返回明细", {}),
    (
        "document_open",
        "在 BI Harness 当前会话中打开已有 .bihx 文件并显示看板预览。传入文件路径，不要解压、启动 HTTP 服务或用浏览器打开。",
        {"path": {"type": "string"}},
    ),
    (
        "dashboard_draft",
        "Create an interactive BIHX draft from selected existing relations and validated widget specs. Do not save to disk as a final file.",
        {
            "title": {"type": "string"},
            "datasets": {"type": "array", "items": {"type": "string"}},
            "widgets": {"type": "array", "items": {"type": "object"}},
        },
    ),
]:
    OPENAI_TOOL_SCHEMAS.append(
        {
            "type": "function",
            "function": {
                "name": name,
                "description": desc,
                "parameters": {
                    "type": "object",
                    "properties": props,
                    "required": ["source", "table_name"] if name == "data_ingest" else list(props),
                },
            },
        }
    )


def dispatch_tool(workspace: Workspace, project: ProjectPaths, name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Execute a tool call against the unified BI Harness core runtime."""
    try:
        if name.startswith("external_"):
            return external_tools.dispatch(workspace, project, name, args)
        if name == "aggregate":
            from bi_harness.data.duckdb_conn import (
                get_relation_schema,
                open_project_db,
                quote_ident,
                to_json_safe,
            )

            op = args["op"]
            name_in = args["dataset"]
            col = args["column"]
            with open_project_db(project, read_only=True) as con:
                if col not in {c["name"] for c in get_relation_schema(con, name_in)} or op not in (
                    "sum",
                    "count",
                    "count_distinct",
                    "min",
                    "max",
                    "avg",
                ):
                    raise HarnessError("未知字段或聚合函数")
                expr = (
                    "count(distinct " + quote_ident(col) + ")"
                    if op == "count_distinct"
                    else f"{op}({quote_ident(col)})"
                )
                val = con.execute(f"SELECT {expr} FROM {quote_ident(name_in)}").fetchone()[0]
                return {"value": to_json_safe(val)}
        if name == "dataset_schema":
            if not project.document_id and project.layout == "folder":
                return {"datasets": []}
            return {"datasets": documents.schema(project)}
        if name == "document_open":
            path = DirectorySandbox(workspace, project).resolve_safe_path(args.get("path", ""))
            return documents.open_file(workspace, path, project)
        if name == "dashboard_draft":
            title = args.get("title")
            if not isinstance(title, str) or not title.strip() or not isinstance(args.get("widgets"), list):
                raise HarnessError("请提供看板名称和组件列表")
            if project.document_id:
                pm = PageManager(workspace, project)
                with changes.database(project, write=True):
                    if not any(not w.get("hero_card") for w in pm.inspect_page().get("widgets", [])):
                        if not set(args["datasets"]).issubset(documents.info(project)["datasets"]):
                            raise HarnessError("请先将选中的表导入当前看板")
                        pm.insert_widgets(
                            [{**w, "id": w.get("id") or "w_" + uuid.uuid4().hex} for w in args["widgets"]],
                            title=title,
                        )
                        return documents.info(project)
            elif project.layout == "folder" and args.get("datasets"):
                raise HarnessError("请先用 data_ingest 将本地数据文件导入一张看板")
            return documents.create_draft(workspace, project, title, args["datasets"], args["widgets"])
        if name == "context_index":
            return ContextManager(workspace).read_index()
        if name == "context_propose":
            return ContextManager(workspace).propose(
                proposal_type=args["proposal_type"],
                title=args.get("title"),
                content=args.get("content"),
                project_id=project.project_id,
            )
        if name == "skill_list":
            return {"skills": SkillManager(workspace, project).list_skills()}
        if name == "skill_load":
            return SkillManager(workspace, project).load_skill(args["skill_name"])
        if name == "skill_run":
            return SkillManager(workspace, project).run_skill_audit(
                project, command=args["command"], args=args.get("args")
            )
        if name == "data_ingest":
            source = DirectorySandbox(workspace, project).resolve_safe_path(args.get("source", ""))
            if not source.is_file():
                raise HarnessError("请选择存在的数据文件")
            table = validate_ident(args.get("table_name"), "table name")

            def ingest(doc):
                return models.ingest(
                    workspace,
                    doc,
                    str(source),
                    table,
                    args.get("sheet_name"),
                    source_table=args.get("source_table"),
                    source_schema=args.get("source_schema"),
                )

            if project.document_id:
                return ingest(project)
            return documents.create_draft(workspace, project, "未命名看板", [], initialize_model=ingest)
        if name == "audit_discover":
            return discover_relationships(workspace, project, tables=args.get("tables"))
        if name == "audit_reconcile":
            return reconcile_metrics(
                workspace,
                project,
                left_relation=args["left_relation"],
                right_relation=args["right_relation"],
                key=args["key"],
                metric=args["metric"],
                right_key=args.get("right_key"),
                right_metric=args.get("right_metric"),
                dims=args.get("dims"),
                ignore_zero_diff=bool(args.get("ignore_zero_diff", False)),
            )
        if name == "view_upsert":
            sql = args.get("sql_text")
            if not sql and args.get("sql_file"):
                sql = DirectorySandbox(workspace, project).resolve_safe_path(args["sql_file"]).read_text("utf8")
            view_name = validate_ident(args.get("view_name"), "view name")

            def upsert(doc):
                return models.upsert(workspace, doc, view_name, sql or "", strict=bool(args.get("strict")))

            if project.document_id:
                return upsert(project)
            return documents.create_draft(workspace, project, "未命名看板", [], initialize_model=upsert)
        if name == "view_list":
            return {"views": list_views(project)}
        if name == "schema_list":
            return list_all_schemas()
        if name == "schema_block":
            return get_block_schema(args["block_type"])
        if name == "page_inspect":
            data = PageManager(workspace, project).inspect_page()
            if widget_versions.get() is not None:
                widget_versions.get().update(changes.revisions(data.get("page")))
            return data
        if name == "page_init":
            if project.page_path.exists():
                raise HarnessError("当前页面已存在；请编辑组件或创建独立草稿")
            return PageManager(workspace, project).init_page(
                template=args["template"],
                theme=args["theme"],
                title=args.get("title"),
                subtitle=args.get("subtitle"),
            )
        if name in card_tools.WRITES or name == "widget_get":
            return card_tools.dispatch(
                PageManager(workspace, project), name, args, turn_scope.get(), widget_versions.get()
            )
        if name == "insight_set":
            return PageManager(workspace, project).set_insight(slot_id=args["slot_id"], markdown=args["markdown"])
        if name == "gate_request":
            st = StateManager(project).request_gate(
                summary_markdown=args["summary_markdown"],
                proposed_decisions=args.get("proposed_decisions"),
            )
            emit_event(workspace, "gate_changed", {"project_id": project.project_id, "phase": st["phase"]})
            return {"status": "ok", "state": st}
        if name == "py_run":
            return run_python_sandbox(
                workspace, project, script_path=args["script_path"], hypothesis=args["hypothesis"]
            )
        if name == "page_export":
            return export_page(
                workspace,
                project,
                mode=args.get("mode", "snapshot"),
                with_lineage=bool(args.get("with_lineage", False)),
            )
        if name == "source_list":
            return {"sources": SourceManager(workspace, project).list_sources()}
        if name == "source_preview":
            return SourceManager(workspace, project).preview_source(
                source_id=args["source_id"],
                sheet=args.get("sheet"),
                limit=int(args.get("limit", 50)),
            )
        if name == "source_materialize":
            if project.layout == "folder" and not project.document_id:
                raise HarnessError("请先选择已上传数据源的看板；本地文件请使用 data_ingest")
            return SourceManager(workspace, project).materialize_sources(args["specs"])
        if name == "explore_render":
            return ExploreManager(workspace, project).render_card(
                kind=args["kind"],
                title=args["title"],
                payload=args["payload"],
                subtitle=args.get("subtitle", ""),
                source_ref=args.get("source_ref", ""),
                card_id=args.get("card_id"),
            )
        if name == "asset_list":
            return {"assets": AssetManager(workspace, project).list_assets()}
        if name == "asset_update_notes":
            return AssetManager(workspace, project).update_asset_notes(
                asset_id=args["asset_id"],
                extracted_notes=args.get("extracted_notes"),
                caption=args.get("caption"),
                tag=args.get("tag"),
                pin_to_memory=bool(args.get("pin_to_memory", False)),
            )
        if name == "memory_read":
            return ProjectMemoryManager(workspace, project).read_memory()
        if name == "memory_upsert_caliber":
            return ProjectMemoryManager(workspace, project).upsert_caliber(
                metric=args["metric"],
                confirmed_formula=args.get("confirmed_formula", ""),
                candidates=args.get("candidates"),
                diff_summary=args.get("diff_summary", ""),
                status=args.get("status", "draft"),
                source_ref=args.get("source_ref", ""),
            )
        if name == "memory_search":
            return search_workspace_memory(workspace, args["query"], project_id=project.project_id)
        if name == "fs_tree":
            return DirectorySandbox(workspace, project).list_tree(max_depth=int(args.get("max_depth", 4)))
        if name == "fs_read":
            files = DirectorySandbox(workspace, project)
            data = files.read_file(args["path"])
            if file_versions.get() is not None:
                norm_key = data.get("path") or args["path"]
                file_versions.get()[norm_key] = data.get("revision")
            return data
        if name == "fs_write":
            files = DirectorySandbox(workspace, project)
            norm_key = files.rel_posix(files.resolve_safe_path(args["path"]))
            versions = file_versions.get() or {}
            rev = versions.get(norm_key) or versions.get(args["path"])
            data = files.write_file(args["path"], args["content"], revision=rev, create=not rev)
            if file_versions.get() is not None:
                file_versions.get()[data.get("path") or norm_key] = data["revision"]
            return data
        if name == "fs_edit":
            files = DirectorySandbox(workspace, project)
            norm_key = files.rel_posix(files.resolve_safe_path(args["path"]))
            versions = file_versions.get() or {}
            rev = versions.get(norm_key) or versions.get(args["path"])
            result = files.edit_file(args["path"], args["old_text"], args["new_text"], revision=rev)
            if file_versions.get() is not None:
                file_versions.get()[result.get("path") or norm_key] = result["revision"]
            return result
        if name == "fs_glob":
            return DirectorySandbox(workspace, project).glob_files(args["pattern"])
        if name == "fs_grep":
            return DirectorySandbox(workspace, project).grep_files(
                args["query"], glob_pattern=str(args.get("glob_pattern") or "*")
            )
        if name == "data_preview_path":
            return DirectorySandbox(workspace, project).preview_data_file(
                args["path"], sheet=args.get("sheet"), limit=int(args.get("limit", 50))
            )
        if name == "sql_run":
            return DirectorySandbox(workspace, project).run_sql(
                args["sql"],
                limit=int(args.get("limit", 200)),
                read_only=bool(project.document_id) or project.layout == "folder",
            )
        if name == "py_run_file":
            return DirectorySandbox(workspace, project).run_python(args.get("code", ""), rel_path=args.get("path"))
        if name == "catalog_list":
            return CatalogManager(workspace, project).list_all()
        if name == "catalog_upsert_theme":
            scope = "project" if args.get("scope") == "project" else "global"
            return CatalogManager(workspace, project).upsert_theme(args["spec"], scope=scope)
        if name == "catalog_upsert_template":
            scope = "project" if args.get("scope") == "project" else "global"
            return CatalogManager(workspace, project).upsert_template(args["spec"], scope=scope)
        if name == "catalog_upsert_module":
            scope = "project" if args.get("scope") == "project" else "global"
            return CatalogManager(workspace, project).upsert_module(args["spec"], scope=scope)
        if name == "catalog_upsert_component":
            scope = "project" if args.get("scope") == "project" else "global"
            return CatalogManager(workspace, project).upsert_component(args["spec"], scope=scope)
        if name == "catalog_apply_module":
            widgets = CatalogManager(workspace, project).instantiate_module(
                args["module_id"],
                section=args.get("section"),
                section_title=args.get("section_title"),
                id_prefix=str(args.get("id_prefix") or ""),
                param_overrides=args.get("param_overrides"),
            )
            pm = PageManager(workspace, project)
            inserted = pm.insert_widgets(widgets)
            if widget_versions.get() is not None:
                widget_versions.get().update({wid: changes.get_widget(pm, wid)["revision"] for wid in inserted})
            return {"status": "ok", "module_id": args["module_id"], "inserted_widget_ids": inserted}
        if name == "goal_checklist_update":
            return {"status": "ok", "items": args.get("items") or []}
        if name in ("ask_user_choice", "emit_plan"):
            return {"status": "ok", "note": "Interactive prompt recorded (non-streaming mode)."}
        return {"error": True, "code": "UNKNOWN_TOOL", "message": f"Unknown tool '{name}'."}
    except HarnessError as exc:
        return exc.to_dict()
    except Exception as exc:
        return {"error": True, "code": "EXECUTION_ERROR", "message": str(exc)}


def _canvas_targets_for_tool(tool_name: str) -> list[str]:
    if tool_name in ("page_init", "insight_set"):
        return ["bi"]
    if tool_name in (
        "catalog_upsert_theme",
        "catalog_upsert_template",
        "catalog_upsert_module",
        "catalog_upsert_component",
        "catalog_apply_module",
    ):
        return ["bi", "catalog"]
    if tool_name in ("explore_render", "explore_card_add", "asset_update_notes"):
        return ["explore"]
    if tool_name in (
        "view_upsert",
        "data_ingest",
        "source_materialize",
        "external_add",
        "external_pack",
        "external_refresh",
        "external_relink",
    ):
        return ["relations", "bi", "files"]
    if tool_name in ("fs_write", "fs_edit", "fs_delete"):
        return ["files"]
    if tool_name in ("memory_upsert_caliber", "memory_add_note"):
        return ["memory"]
    if tool_name in ("py_run", "py_run_file", "sql_run"):
        return ["relations", "explore", "files"]
    if tool_name in ("gate_request",):
        return ["bi", "explore"]
    return []


def _build_approval_preview(
    workspace: Workspace, project: ProjectPaths, tool_name: str, args: dict[str, Any]
) -> tuple[str, str]:
    sandbox = DirectorySandbox(workspace, project)
    if tool_name == "external_pack":
        label = {
            "file": "嵌入完整原文件，包含未引用的表和数据",
            "snapshot": "嵌入已引用表的快照",
            "reference": "移除内嵌数据并保留引用",
        }.get(args.get("mode"), "调整外部数据")
        selected = args.get("source_ids")
        selected_sources = (
            external_tools.dispatch(workspace, project, "external_status", {})["sources"] if project.document_id else []
        )
        filenames = [item["filename"] for item in selected_sources if selected is None or item["source_id"] in selected]
        return label, "、".join(filenames)
    if tool_name == "terminal_run":
        return "运行终端命令（系统用户权限）", str(args.get("command", ""))
    if tool_name == "document_open":
        return "在此会话中打开 BIHX 看板预览，不修改原文件", str(args.get("path", ""))
    if tool_name == "fs_write":
        path = str(args.get("path") or "")
        summary = f"写入文件 `{path}`"
        try:
            diff = sandbox.preview_diff(path, str(args.get("content") or ""))
        except Exception:
            diff = str(args.get("content") or "")[:1500]
        return summary, diff
    if tool_name == "fs_edit":
        path = str(args.get("path") or "")
        summary = f"修改文件 `{path}`"
        diff = f"--- 旧片段 ---\n{str(args.get('old_text') or '')[:600]}\n+++ 新片段 +++\n{str(args.get('new_text') or '')[:600]}"
        return summary, diff
    if tool_name == "sql_run":
        return "在当前目录 DuckDB 执行 SQL", str(args.get("sql") or "")
    if tool_name == "py_run_file":
        code = str(args.get("code") or "")
        if code.strip():
            return "在当前目录执行 Python 代码", code
        return "在当前目录执行 Python 文件", str(args.get("path") or "")
    if tool_name == "view_upsert":
        return f"创建/更新 DuckDB 视图 `{args.get('view_name', '')}`", str(args.get("sql_text") or "")
    if tool_name.startswith("mcp__"):
        parts = tool_name.split("__", 2)
        srv = parts[1] if len(parts) > 1 else "mcp"
        tname = parts[2] if len(parts) > 2 else tool_name
        return f"调用外部 MCP 工具 `{srv}:{tname}`", json.dumps(args, ensure_ascii=False, indent=2)[:1500]
    return f"执行工具 `{tool_name}`", json.dumps(args, ensure_ascii=False, indent=2)[:1500]


async def _execute_tool_async(
    workspace: Workspace, project: ProjectPaths, name: str, args: dict[str, Any]
) -> dict[str, Any]:
    if name == "terminal_run":
        from bi_harness.agent.terminal import run

        return await run(project.root, args["command"])
    if name.startswith("mcp__"):
        parts = name.split("__", 2)
        if len(parts) == 3:
            return await call_external_mcp_tool(parts[1], parts[2], args)
    task = asyncio.create_task(asyncio.to_thread(dispatch_tool, workspace, project, name, args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.gather(task, return_exceptions=True)
        raise


def _visible_reasoning(message: dict[str, Any]) -> str:
    """Read only provider-returned display text. Never serialize signatures or opaque blocks."""
    for key in ("reasoning_summary", "reasoning_content", "reasoning", "thinking"):
        value = message.get(key)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, dict):
            value = value.get("summary")
        if isinstance(value, list):
            content = "".join(
                part["text"] for part in value
                if isinstance(part, dict) and part.get("type") in ("summary_text", "reasoning.summary")
                and isinstance(part.get("text"), str)
            )
            if content:
                return content
    details = message.get("reasoning_details")
    if not isinstance(details, list):
        return ""
    pieces = []
    for part in details:
        if not isinstance(part, dict) or not isinstance(part.get("type"), str):
            continue
        field = {"reasoning.summary": "summary", "reasoning.text": "text"}.get(part.get("type"))
        if field and isinstance(part.get(field), str):
            pieces.append(part[field])
    return "".join(pieces)


async def _stream_anthropic_step(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    payload: dict[str, Any],
) -> AsyncIterator[dict[str, Any]]:
    """Stream one Anthropic Messages step, yielding live text deltas and final assembled blocks."""
    blocks_by_idx: dict[int, dict[str, Any]] = {}
    json_bufs: dict[int, str] = {}

    async with client.stream("POST", url, headers=headers, json={**payload, "stream": True}) as resp:
        if resp.status_code >= 400:
            body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
            yield {"kind": "http_error", "status": resp.status_code, "detail": body or resp.reason_phrase}
            return

        ctype = resp.headers.get("content-type", "")
        if "text/event-stream" not in ctype:
            raw_json = json.loads((await resp.aread()).decode("utf-8"))
            for b in raw_json.get("content") or []:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "thinking" and (text := _visible_reasoning(b)):
                    yield {"kind": "reasoning_delta", "delta": text}
                elif b.get("type") == "text" and b.get("text"):
                    yield {"kind": "text_delta", "delta": str(b["text"])}
            yield {"kind": "step_complete", "blocks": raw_json.get("content") or []}
            return

        async for line in resp.aiter_lines():
            if not line or not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if not data_str or data_str == "[DONE]":
                continue
            try:
                ev = json.loads(data_str)
            except Exception:
                continue
            etype = ev.get("type")
            idx = int(ev.get("index", 0))
            if etype == "content_block_start":
                cb = ev.get("content_block") or {}
                if cb.get("type") in ("thinking", "redacted_thinking"):
                    # Keep the signed block intact for the next tool request, not the transcript.
                    blocks_by_idx[idx] = dict(cb)
                    if cb["type"] == "thinking" and (text := _visible_reasoning(cb)):
                        yield {"kind": "reasoning_delta", "delta": text}
                elif cb.get("type") == "text":
                    blk = {"type": "text", "text": str(cb.get("text") or "")}
                    blocks_by_idx[idx] = blk
                    if blk["text"]:
                        yield {"kind": "text_delta", "delta": blk["text"]}
                elif cb.get("type") == "tool_use":
                    blocks_by_idx[idx] = {
                        "type": "tool_use",
                        "id": cb.get("id", f"tu_{idx}"),
                        "name": cb.get("name", ""),
                        "input": cb.get("input") if isinstance(cb.get("input"), dict) else {},
                    }
                    json_bufs[idx] = ""
            elif etype == "content_block_delta":
                delta = ev.get("delta") or {}
                dtype = delta.get("type")
                if blocks_by_idx.get(idx, {}).get("type") == "redacted_thinking":
                    continue
                if dtype in ("thinking_delta", "signature_delta") and idx in blocks_by_idx:
                    key = dtype.removesuffix("_delta")
                    blk = blocks_by_idx[idx]
                    value = delta.get(key)
                    if isinstance(value, str) and value:
                        blk[key] = blk.get(key, "") + value
                        if key == "thinking" and blk["type"] == "thinking":
                            yield {"kind": "reasoning_delta", "delta": value}
                elif dtype == "text_delta" or (dtype is None and "text" in delta):
                    txt = str(delta.get("text") or "")
                    blk = blocks_by_idx.setdefault(idx, {"type": "text", "text": ""})
                    blk["text"] = blk.get("text", "") + txt
                    if txt:
                        yield {"kind": "text_delta", "delta": txt}
                elif dtype == "input_json_delta":
                    json_bufs[idx] = json_bufs.get(idx, "") + str(delta.get("partial_json") or "")
            elif etype == "content_block_stop":
                blk = blocks_by_idx.get(idx)
                if blk and blk.get("type") == "tool_use":
                    raw_j = json_bufs.get(idx, "").strip()
                    if raw_j:
                        try:
                            blk["input"] = json.loads(raw_j)
                        except Exception:
                            pass

    blocks = [
        blocks_by_idx[k]
        for k in sorted(blocks_by_idx.keys())
        if blocks_by_idx[k].get("type") in ("tool_use", "thinking", "redacted_thinking")
        or (blocks_by_idx[k].get("type") == "text" and str(blocks_by_idx[k].get("text") or "").strip())
    ]
    yield {"kind": "step_complete", "blocks": blocks}


async def _stream_openai_step(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    payload: dict[str, Any],
) -> AsyncIterator[dict[str, Any]]:
    """Stream one OpenAI Chat Completions step, yielding live text deltas and final tool_calls."""
    text_acc = ""
    tc_map: dict[int, dict[str, Any]] = {}

    async with client.stream("POST", url, headers=headers, json={**payload, "stream": True}) as resp:
        if resp.status_code >= 400:
            body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
            yield {"kind": "http_error", "status": resp.status_code, "detail": body or resp.reason_phrase}
            return

        ctype = resp.headers.get("content-type", "")
        if "text/event-stream" not in ctype:
            raw_json = json.loads((await resp.aread()).decode("utf-8"))
            msg = (raw_json.get("choices") or [{}])[0].get("message") or {}
            if text := _visible_reasoning(msg):
                yield {"kind": "reasoning_delta", "delta": text}
            content = str(msg.get("content") or "")
            if content:
                yield {"kind": "text_delta", "delta": content}
            yield {"kind": "step_complete", "content": content, "tool_calls": msg.get("tool_calls") or []}
            return

        async for line in resp.aiter_lines():
            if not line or not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if not data_str or data_str == "[DONE]":
                continue
            try:
                ev = json.loads(data_str)
            except Exception:
                continue
            choices = ev.get("choices") or []
            if not choices:
                continue
            delta = choices[0].get("delta") or {}
            if text := _visible_reasoning(delta):
                yield {"kind": "reasoning_delta", "delta": text}
            if delta.get("content"):
                chunk = str(delta["content"])
                text_acc += chunk
                yield {"kind": "text_delta", "delta": chunk}
            for tc in delta.get("tool_calls") or []:
                idx = int(tc.get("index", 0))
                entry = tc_map.setdefault(
                    idx,
                    {
                        "id": tc.get("id") or f"call_{idx}",
                        "type": "function",
                        "function": {"name": "", "arguments": ""},
                    },
                )
                if tc.get("id"):
                    entry["id"] = tc["id"]
                fn = tc.get("function") or {}
                if fn.get("name"):
                    entry["function"]["name"] += str(fn["name"])
                if fn.get("arguments"):
                    entry["function"]["arguments"] += str(fn["arguments"])

    tool_calls = [tc_map[k] for k in sorted(tc_map.keys())]
    yield {"kind": "step_complete", "content": text_acc, "tool_calls": tool_calls}


def _effort_rejected(chunk, params):
    if chunk.get("kind") != "http_error" or chunk.get("status") not in (400, 422):
        return False
    detail = chunk.get("detail", "").casefold()
    fields = ("reasoning_effort",) if "reasoning_effort" in params else ("output_config", "thinking", "budget_tokens")
    return any(field in detail for field in fields) and any(
        phrase in detail
        for phrase in (
            "unsupported",
            "not supported",
            "does not support",
            "unknown parameter",
            "unknown field",
            "extra inputs are not permitted",
            "unrecognized request argument",
            "not allowed",
            "不支持",
        )
    )


async def _stream_with_effort(stream, client, url, headers, payload, params, *, can_fallback):
    received = False
    async for chunk in stream(client, url, headers, {**payload, **params}):
        if params and can_fallback and not received and _effort_rejected(chunk, params):
            # A rejected parameter before the first response is the ONLY retryable case.
            yield {"kind": "effort_fallback"}
            async for retry in stream(client, url, headers, payload):
                yield retry
            return
        received = True
        yield chunk


def _with_paths(text, refs):
    if not refs:
        return text
    return text + "\n用户引用的文件或目录（仅路径，按需使用读取工具）：" + json.dumps(refs, ensure_ascii=False)


def _compactable_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Count full text before limiting the transcript sent to the summarizer."""
    history = []
    for message in messages:
        role = str(message.get("role") or "")
        if role == "system":
            continue
        content = message.get("content")
        if isinstance(content, list):
            parts = []
            for block in content:
                if not isinstance(block, dict):
                    parts.append(str(block))
                    continue
                kind = block.get("type")
                if kind == "text":
                    parts.append(str(block.get("text") or ""))
                elif kind == "tool_use":
                    parts.append(
                        f"[调用工具 {block.get('name')}] "
                        + json.dumps(block.get("input") or {}, ensure_ascii=False, default=str)
                    )
                elif kind == "tool_result":
                    result = block.get("content")
                    if isinstance(result, list):
                        result = " ".join(str(item.get("text") or "") for item in result if isinstance(item, dict))
                    parts.append("[工具结果] " + str(result or ""))
                elif kind in ("image", "image_url"):
                    parts.append("[用户附带的图片已由模型查看]")
            text = "\n".join(part for part in parts if part)
        elif isinstance(content, dict):
            text = json.dumps(content, ensure_ascii=False, default=str)
        else:
            text = str(content or "")

        calls = []
        for call in message.get("tool_calls") or []:
            fn = call.get("function") if isinstance(call, dict) else None
            if isinstance(fn, dict) and fn.get("name"):
                calls.append({"tool": fn["name"], "args": fn.get("arguments", "")})
        if calls:
            text = (text + "\n" if text else "") + "[工具调用] " + json.dumps(calls, ensure_ascii=False, default=str)
        if role == "tool":
            role = "assistant"
            text = f"[工具执行结果] {text}"
        history.append({"role": role if role in ("user", "assistant") else "assistant", "content": text})
    return history


def _messages_from_compaction(system_prompt: str, history: list[dict[str, Any]], *, anthropic: bool):
    summary = next(
        (str(item.get("content") or "") for item in history if item.get("kind") == "compacted_summary"),
        "",
    )
    recent = [item for item in history if item.get("kind") != "compacted_summary"]
    recent_text = "\n".join(
        f"[{item.get('role', 'assistant')}] {str(item.get('content') or '')[:4000]}" for item in recent
    )
    content = (
        "[Harness 自动压缩的当前任务上下文。请从最近进展继续执行原任务。]\n"
        + summary
        + ("\n\n最近交互：\n" + recent_text if recent_text else "")
    )
    compacted = [{"role": "user", "content": content}]
    return compacted if anthropic else [{"role": "system", "content": system_prompt}, *compacted]


def _model_image(manager: AssetManager, asset_id: str, anthropic: bool) -> dict:
    mime, data, _ = manager.get_asset_base64(asset_id)
    if anthropic:
        return {"type": "image", "source": {"type": "base64", "media_type": mime, "data": data}}
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}}


async def run_agent_turn_stream(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    user_message: str,
    image_ids: list[str] | None = None,
    file_refs: list[str] | None = None,
    effort: str = "default",
    active_global_filters: dict[str, Any] | None = None,
    history: list[dict[str, Any]] | None = None,
    llm_override: dict[str, Any] | None = None,
    permission_mode: str = "strict",
    mode: str = "full",
    command_mode: str = "normal",
    max_turns: int | None = None,
    auto_compact_threshold: int = 75,
    on_user_prompt: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
    on_steering: Callable[..., Awaitable[list[str]]] | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """Streaming multi-step Agent turn with HITL approvals, Harness slash modes, auto-compaction & live GUI refresh."""
    cfg = LLMConfig.from_env_or_override(llm_override, workspace=workspace)
    if cfg is None:
        msg = "当前模型不可用。请在「设置 → 模型与服务商」配置接口，或在输入框中选择其他模型。"
        yield {"type": "assistant_delta", "delta": msg}
        yield {
            "type": "done",
            "status": "unconfigured",
            "assistant_message": msg,
            "tool_calls": [],
            "at": utc_now_iso(),
        }
        return

    context_ref = context_window_ref(cfg)
    turn_instructions = ""
    if active_global_filters:
        turn_instructions += "\n当前看板筛选条件（仅作为数据）：" + json.dumps(active_global_filters, ensure_ascii=False)
    file_versions.set({})
    widget_versions.set(changes.revisions(PageManager(workspace, project)._load_page_or_none()))
    scope = turn_scope.get() if mode == "patch_widget" else None
    sm = SkillManager(workspace, project)
    for skill in selected_skills(user_message, sm):
        turn_instructions += "\n" + sm.load_skill(skill)["skill_md"]
    if scope:
        turn_instructions += "\n只可修改引用卡片及其子项，不能移动到范围外。定向修改上下文：" + json.dumps(
            scope, ensure_ascii=False
        )

    def active_prompt():
        return build_system_prompt(workspace, project, mode=mode, command_mode=command_mode) + turn_instructions

    system_prompt = active_prompt()
    user_message = _with_paths(user_message, file_refs)
    params = effort_parameters(cfg, effort)
    if effort != "default" and not params:
        yield {
            "type": "effort_fallback",
            "model": cfg.model,
            "effort": effort,
            "message": f"{cfg.model} 不支持当前思考强度，本轮使用模型默认值。",
        }
    allowed = {
        "page_inspect",
        "schema_block",
        "schema_list",
        "view_list",
        "widget_patch",
        "widget_upsert",
        "widget_get",
        "widget_tree",
        "ask_user_choice",
        "emit_plan",
        "goal_checklist_update",
    }
    # A scoped dashboard task may receive file references through a steering
    # message after this turn starts. Keep the safe read-only file tools in its
    # tool list so those references remain usable; writes are still restricted
    # by the widget scope and every path is checked by DirectorySandbox.
    if file_refs or scope:
        allowed.update(("fs_tree", "fs_glob", "fs_read", "data_preview_path"))
    allowed.update(preview_tools.TOOLS)
    preview_turn = None
    has_images = bool(image_ids)
    vision = supports_images(cfg)
    image_error = f"当前模型 {cfg.model} 不支持图片输入，请切换到视觉模型。"
    if has_images and vision is False:
        yield {"type": "assistant_delta", "delta": image_error}
        yield {"type": "done", "status": "error", "assistant_message": image_error, "tool_calls": []}
        return
    working_history = list(history or [])
    current_input = {"role": "user", "content": user_message}

    # Check context window usage and trigger automatic compaction at threshold (default 75%)
    usage = estimate_context_usage(
        system_prompt,
        [*working_history, current_input],
        model_id=cfg.model,
        model_ref=context_ref,
        auto_compact_threshold=auto_compact_threshold,
    )
    yield {"type": "context_usage", "usage": usage}
    if usage["should_auto_compact"] and working_history and (
        len(working_history) > 1 or working_history[0].get("kind") != "compacted_summary"
    ):
        yield {
            "type": "status",
            "step": 0,
            "model": cfg.model,
            "message": f"上下文已达 {usage['usage_pct']}%，正在自动摘要压缩历史上下文...",
        }
        resolved_for_compact = resolve_effective_llm_config(workspace=workspace, override=llm_override)
        # Reserve the current input, system prompt, tool schemas and summary
        # before deciding whether the four most recent messages actually fit.
        budget = int(usage["max_tokens"] * auto_compact_threshold / 100)
        budget -= usage["used_tokens"] - usage["history_tokens"] + estimate_history_tokens([current_input]) + 1024
        comp = await compact_chat_history(
            workspace,
            project,
            working_history,
            llm_cfg=resolved_for_compact,
            focus_note=f"自动上下文压缩（达到 {auto_compact_threshold}% 阈值）",
            keep_recent=4,
            recent_token_budget=max(0, budget),
            system_prompt=system_prompt,
            persist=False,
            model_ref=context_ref,
        )
        # The journal already contains this turn's prompt, and may contain
        # steering received during the await. Both are delivered separately.
        try:
            Journal(project, current_session.get()).checkpoint(
                comp["compacted_history"][0], comp["archived_count"], working_history, allow_appended=True
            )
        except RevisionConflict:
            # Another summary won the race. Keep this one local to the running turn.
            pass
        working_history = comp["compacted_history"]
        usage = estimate_context_usage(
            system_prompt,
            [*working_history, current_input],
            model_id=cfg.model,
            model_ref=context_ref,
            auto_compact_threshold=auto_compact_threshold,
        )
        yield {
            "type": "context_compacted",
            "auto": True,
            "archived_count": comp["archived_count"],
            "before_tokens": comp["before_tokens"],
            "after_tokens": comp["after_tokens"],
            "saved_pct": comp["saved_pct"],
            "summary": comp["summary"],
        }
        yield {"type": "context_usage", "usage": usage}

    tool_trace: list[dict[str, Any]] = []
    full_assistant_parts: list[str] = []
    has_reasoning = False
    consecutive_errors = 0
    is_anthropic = cfg.protocol == "anthropic"
    plan_approved = command_mode != "plan"

    # Build initial message list (include compacted summary + recent turns)
    messages: list[dict[str, Any]] = [] if is_anthropic else [{"role": "system", "content": system_prompt}]
    for h in working_history:
        if h.get("role") in ("user", "assistant") and h.get("content"):
            messages.append({"role": h["role"], "content": _with_paths(str(h["content"]), h.get("file_refs"))})

    if image_ids:
        asset_mgr = AssetManager(workspace, project)
        parts: list[dict[str, Any]] = [{"type": "text", "text": user_message}]
        for aid in image_ids:
            try:
                meta = asset_mgr.get_asset(aid)
                parts.append({"type": "text", "text": f"[Attached Image asset_id={aid}, file={meta.get('filename')}]"})
                parts.append(_model_image(asset_mgr, aid, is_anthropic))
            except (OSError, HarnessError):
                msg = "未能读取图片附件，请重新添加图片再发送。"
                yield {"type": "assistant_delta", "delta": msg}
                yield {"type": "done", "status": "error", "assistant_message": msg, "tool_calls": []}
                return
        messages.append({"role": "user", "content": parts})
    else:
        messages.append({"role": "user", "content": user_message})

    base = cfg.base_url.rstrip("/")
    url = (
        (f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages")
        if is_anthropic
        else (f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions")
    )
    headers = llm_auth_headers(cfg, content_type=True)

    working_history.append(current_input)
    pending_steering: list[str] = []
    async with httpx.AsyncClient(timeout=180.0) as client:
        for step_idx in count():
            if max_turns is not None and step_idx >= max_turns:
                break
            mode_badge = {"plan": "规划", "grill": "对齐", "goal": "目标闭环"}.get(command_mode, "思考")
            context_history = _compactable_messages(messages)
            usage = estimate_context_usage(
                system_prompt,
                context_history,
                model_id=cfg.model,
                model_ref=context_ref,
                auto_compact_threshold=auto_compact_threshold,
            )
            yield {"type": "context_usage", "usage": usage}
            # Before the first request only past turns may be summarized. In
            # particular the user's new text and images must reach the model intact.
            if step_idx and usage["should_auto_compact"] and len(context_history) >= 2:
                yield {
                    "type": "status",
                    "step": step_idx + 1,
                    "model": cfg.model,
                    "message": f"上下文已达 {usage['usage_pct']}%，正在自动摘要压缩当前任务...",
                }
                comp = await compact_chat_history(
                    workspace,
                    project,
                    context_history,
                    llm_cfg=resolve_effective_llm_config(workspace=workspace, override=llm_override),
                    focus_note="长任务运行中自动压缩上下文",
                    keep_recent=4,
                    system_prompt=system_prompt,
                    persist=False,
                    model_ref=context_ref,
                )
                messages = _messages_from_compaction(system_prompt, comp["compacted_history"], anthropic=is_anthropic)
                compacted_usage = estimate_context_usage(
                    system_prompt,
                    _compactable_messages(messages),
                    model_id=cfg.model,
                    model_ref=context_ref,
                    auto_compact_threshold=auto_compact_threshold,
                )
                yield {
                    "type": "context_compacted",
                    "auto": True,
                    "during_job": True,
                    "archived_count": comp["archived_count"],
                    "before_tokens": comp["before_tokens"],
                    "after_tokens": compacted_usage["used_tokens"],
                    "saved_pct": round(
                        max(0, comp["before_tokens"] - compacted_usage["used_tokens"])
                        / max(1, comp["before_tokens"])
                        * 100.0,
                        1,
                    ),
                    "summary": comp["summary"],
                }
                yield {"type": "context_usage", "usage": compacted_usage}
            # Fresh steering must reach the next request verbatim, even when it
            # arrived during summarization or just before the previous final reply.
            if on_steering is not None:
                pending_steering.extend(await on_steering())
            if pending_steering:
                for instruction in pending_steering:
                    message = {"role": "user", "content": instruction}
                    messages.append(message)
                    working_history.append(message)
                pending_steering.clear()
                yield {
                    "type": "context_usage",
                    "usage": estimate_context_usage(
                        system_prompt,
                        _compactable_messages(messages),
                        model_id=cfg.model,
                        model_ref=context_ref,
                        auto_compact_threshold=auto_compact_threshold,
                    ),
                }
            turn_label = f"{step_idx + 1}/{max_turns}" if max_turns is not None else str(step_idx + 1)
            yield {
                "type": "status",
                "phase": "model",
                "step": step_idx + 1,
                "model": cfg.model,
                "message": f"{mode_badge}中（模型交互第 {turn_label} 轮 · {cfg.model}）...",
            }
            step_text = ""
            step_reasoning = False
            pending_tool_calls: list[dict[str, Any]] = []
            raw_assistant_blocks: list[dict[str, Any]] = []

            try:
                if is_anthropic:
                    payload = {
                        "model": cfg.model,
                        "max_tokens": 4096,
                        "system": system_prompt,
                        "messages": messages,
                        "tools": [t for t in _to_anthropic_tools() if not scope or t["name"] in allowed],
                    }
                    step_fn = _stream_anthropic_step
                else:
                    payload = {
                        "model": cfg.model,
                        "messages": messages,
                        "tools": [t for t in _all_openai_tools() if not scope or t["function"]["name"] in allowed],
                        "tool_choice": "auto",
                    }
                    step_fn = _stream_openai_step
                async for chunk in _stream_with_effort(
                    step_fn, client, url, headers, payload, params, can_fallback=step_idx == 0
                ):
                    if chunk["kind"] == "effort_fallback":
                        params = {}
                        yield {
                            "type": "effort_fallback",
                            "model": cfg.model,
                            "effort": effort,
                            "message": f"{cfg.model} 接口拒绝指定思考强度，已改用模型默认值重试一次。",
                        }
                    elif chunk["kind"] == "http_error":
                        err_msg = f"模型接口返回 HTTP {chunk['status']}（{cfg.model}）：{chunk['detail']}"
                        if has_images:
                            # A provider may echo request data in errors. Never copy that into the session.
                            err_msg = f"模型 {cfg.model} 的图片请求失败（HTTP {chunk['status']}）。"
                            if chunk["status"] in (400, 413, 415, 422):
                                err_msg += "当前模型或接口可能不支持图片输入，请选用视觉模型或缩小图片后重试。"
                        yield {"type": "assistant_delta", "delta": err_msg}
                        yield {
                            "type": "done",
                            "status": "error",
                            "assistant_message": err_msg,
                            "tool_calls": tool_trace,
                            "model": cfg.model,
                            "protocol": cfg.protocol,
                            "at": utc_now_iso(),
                        }
                        return
                    elif chunk["kind"] == "reasoning_delta" and chunk.get("delta"):
                        # A display-only stream, not assistant content or future chat history.
                        separator = "\n\n" if has_reasoning and not step_reasoning else ""
                        yield {"type": "reasoning_delta", "delta": separator + chunk["delta"]}
                        has_reasoning = step_reasoning = True
                    elif chunk["kind"] == "text_delta":
                        step_text += chunk["delta"]
                        yield {"type": "assistant_delta", "delta": chunk["delta"]}
                    elif chunk["kind"] == "step_complete" and is_anthropic:
                        raw_assistant_blocks = chunk["blocks"]
                        for b in raw_assistant_blocks:
                            if b.get("type") == "tool_use":
                                pending_tool_calls.append(
                                    {"id": b["id"], "name": b["name"], "args": b.get("input") or {}}
                                )
                    elif chunk["kind"] == "step_complete":
                        for tc in chunk["tool_calls"]:
                            fn_obj = tc.get("function") or {}
                            try:
                                parsed_args = json.loads(fn_obj.get("arguments") or "{}")
                            except Exception:
                                parsed_args = {}
                            pending_tool_calls.append(
                                {"id": tc["id"], "name": fn_obj.get("name") or "", "args": parsed_args}
                            )
                        raw_assistant_blocks = chunk["tool_calls"]
            except httpx.HTTPError as exc:
                err_msg = f"模型请求失败（{type(exc).__name__}）：请检查本地 API 服务或模型设置后重试。"
                yield {"type": "assistant_delta", "delta": err_msg}
                yield {
                    "type": "done",
                    "status": "error",
                    "assistant_message": err_msg,
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": cfg.protocol,
                    "at": utc_now_iso(),
                }
                return

            if step_text.strip():
                full_assistant_parts.append(step_text.strip())

            if not pending_tool_calls:
                incoming = await on_steering(final=True) if on_steering is not None else []
                if incoming:
                    if step_text.strip():
                        messages.append({"role": "assistant", "content": step_text.strip()})
                    pending_steering.extend(incoming)
                    continue
                final_msg = "\n\n".join(full_assistant_parts).strip()
                post_usage = estimate_context_usage(
                    system_prompt,
                    [
                        *working_history,
                        {"role": "assistant", "content": final_msg, "tool_calls": tool_trace},
                    ],
                    model_id=cfg.model,
                    model_ref=context_ref,
                    auto_compact_threshold=auto_compact_threshold,
                )
                yield {"type": "context_usage", "usage": post_usage}
                yield {
                    "type": "done",
                    "status": "ok",
                    "assistant_message": final_msg,
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": cfg.protocol,
                    "usage": post_usage,
                    "at": utc_now_iso(),
                }
                return

            # Append assistant tool request turn
            if is_anthropic:
                messages.append({"role": "assistant", "content": raw_assistant_blocks})
            else:
                messages.append({"role": "assistant", "content": step_text or None, "tool_calls": raw_assistant_blocks})

            anth_tool_results: list[dict[str, Any]] = []
            openai_images: list[dict] = []
            for tc in pending_tool_calls:
                tool_image = None
                fn = tc["name"]
                fn_args = tc["args"] if isinstance(tc["args"], dict) else {}
                cat = classify_tool_category(fn)
                dec = None
                command = execution_start(fn, fn_args)
                display_args = command or fn_args

                yield {
                    "type": "tool_start",
                    "tool": fn,
                    "category": cat,
                    "args_preview": json.dumps(display_args, ensure_ascii=False)[:240],
                    **command,
                }

                # Special Harness Interactive Tools
                if scope and (
                    fn not in allowed or (fn in card_tools.WRITES and not card_tools.in_scope(scope, fn, fn_args))
                ):
                    result = {
                        "error": True,
                        "message": "仅可修改所引用的卡片与子项。跨范围编辑请另开一轮。",
                    }
                    approved = True
                    is_err = True
                elif fn == "goal_checklist_update":
                    raw_items = fn_args.get("items") or []
                    norm_items = [
                        {
                            "id": str(it.get("id") or f"step_{idx + 1}"),
                            "title": str(it.get("title") or ""),
                            "status": str(it.get("status") or "pending"),
                            "note": str(it.get("note") or ""),
                        }
                        for idx, it in enumerate(raw_items)
                        if isinstance(it, dict)
                    ]
                    yield {"type": "goal_checklist", "items": norm_items}
                    result = {"status": "ok", "items": norm_items}
                    is_err = False
                    approved = True
                elif fn == "ask_user_choice":
                    q_payload = {
                        "question": str(fn_args.get("question") or ""),
                        "options": [str(o) for o in (fn_args.get("options") or [])][:6],
                        "allow_multi": bool(fn_args.get("allow_multi", False)),
                        "context_note": str(fn_args.get("context_note") or ""),
                    }
                    if on_user_prompt is not None:
                        ans = await on_user_prompt("grill_question", q_payload)
                        if ans.get("cancelled"):
                            raise asyncio.CancelledError()
                        result = {"status": "ok", "user_answer": ans}
                    else:
                        yield {"type": "grill_question", "prompt_id": "inline", **q_payload}
                        result = {"status": "ok", "note": "已向用户展示问题卡片，等待用户下一轮回复。"}
                    is_err = False
                    approved = True
                elif fn == "emit_plan":
                    p_payload = {
                        "title": str(fn_args.get("title") or "实施计划"),
                        "summary": str(fn_args.get("summary") or ""),
                        "steps": [str(s) for s in (fn_args.get("steps") or [])],
                        "affected_files": [str(f) for f in (fn_args.get("affected_files") or [])],
                        "verification_items": [str(v) for v in (fn_args.get("verification_items") or [])],
                    }
                    if on_user_prompt is not None:
                        ans = await on_user_prompt("plan_approval", p_payload)
                        if ans.get("approved"):
                            plan_approved = True
                            result = {
                                "status": "approved",
                                "message": "用户已批准实施计划，请立即按步骤开始执行并验证。",
                                "note": str(ans.get("note") or ""),
                            }
                        else:
                            result = {
                                "status": "revision_requested",
                                "message": f"用户要求调整计划（暂不执行写操作）：{ans.get('note') or ans.get('text') or '请补充更细的方案'}",
                            }
                    else:
                        yield {"type": "plan_card", "prompt_id": "inline", **p_payload}
                        result = {"status": "presented", "message": "计划卡片已展示给用户，等待批准。"}
                    is_err = False
                    approved = True
                elif command_mode == "plan" and not plan_approved and cat != "read":
                    # Enforce strict read-only boundary during /plan before user approval
                    approved = False
                    result = {
                        "error": True,
                        "code": "PLAN_MODE_READ_ONLY",
                        "message": f"当前处于 `/plan` 只读规划模式，在调用 `emit_plan` 并获用户批准前禁止执行 `{fn}`。请先使用只读工具完成探查并提交 `emit_plan`。",
                    }
                    is_err = True
                elif fn in preview_tools.TOOLS:
                    approved = False
                    try:
                        preview_tools.validate_command(fn, fn_args)
                        if scope and fn_args["widget_id"] not in scope.get(
                            "allowed_widgets", [scope["target_widget_id"]]
                        ):
                            raise HarnessError("预览操作仅限所引用的卡片及其子项。")
                        if fn == "preview_screenshot" and vision is False:
                            raise HarnessError(image_error)
                        if preview_turn is None:
                            preview_turn = preview_tools.PreviewTurn(
                                project.project_id,
                                current_session.get(),
                                project.document_id,
                                changes.active_turn.get(),
                            )
                        if preview_turn.scope["document_id"] != project.document_id:
                            preview_turn.close()
                            raise HarnessError("看板已切换，本轮预览授权已失效。")
                        req = preview_turn.approval(fn, cfg.model)
                        if req:
                            yield {"type": "approval_required", "approval": req.to_public()}
                            dec = await GLOBAL_APPROVAL_BROKER.wait_for_decision(req)
                            yield {"type": "approval_resolved", "approval_id": req.approval_id, **dec}
                            if dec["decision"] != "allow_once":
                                preview_turn.close()
                                raise HarnessError(
                                    dec.get("feedback") or "未获得本轮预览授权。",
                                    code="APPROVAL_TIMEOUT" if dec["decision"] == "timeout" else "USER_REJECTED",
                                )
                        approved = True
                        manager = AssetManager(workspace, project)
                        yield preview_turn.issue(fn, fn_args, cursor=changes.cursor(project))
                        result = await preview_turn.result(manager)
                        if fn == "preview_screenshot":
                            tool_image = _model_image(manager, result["images"][0]["asset_id"], is_anthropic)
                            has_images = True
                    except HarnessError as exc:
                        result = exc.to_dict()
                    except OSError:
                        result = {"error": True, "message": "无法保存或读取预览截图。"}
                    is_err = bool(result.get("error"))
                elif fn == "skill_install":
                    # A skill can affect all future sessions: hold the exact preview until explicit
                    # confirmation, independent of normal automation and session grants.
                    approved = False
                    preview = None
                    try:
                        source = fn_args.get("source", "")
                        if not isinstance(source, str) or not source.strip():
                            raise HarnessError("请提供技能地址")
                        if "://" not in source:
                            source = str(DirectorySandbox(workspace, project).resolve_safe_path(source))
                        preview = await asyncio.to_thread(
                            registry.preview,
                            workspace,
                            project,
                            source,
                            fn_args.get("scope", "user"),
                            fn_args.get("ref", ""),
                            fn_args.get("subdir", ""),
                        )
                        who = "所有项目" if preview["scope"] == "user" else "当前项目"
                        details = {k: v for k, v in preview.items() if k != "token"}
                        req = GLOBAL_APPROVAL_BROKER.create_request(
                            project_id=project.project_id,
                            tool_name=fn,
                            summary=f"{'更新' if preview['overwrite'] else '安装'}技能 {preview['name']} · {who} · 不自动运行脚本",
                            args=details,
                            diff_preview=json.dumps(details, ensure_ascii=False, indent=2),
                        )
                        yield {"type": "approval_required", "approval": req.to_public()}
                        dec = await GLOBAL_APPROVAL_BROKER.wait_for_decision(req)
                        yield {"type": "approval_resolved", "approval_id": req.approval_id, **dec}
                        if dec["decision"] == "allow_once":
                            approved = True
                            result = await asyncio.to_thread(registry.install, workspace, preview["token"])
                            emit_event(workspace, "skills_changed", {})
                        elif dec["decision"] == "timeout":
                            result = {"error": True, "code": "APPROVAL_TIMEOUT"}
                        else:
                            result = {"error": True, "code": "USER_REJECTED", "message": "用户未允许安装技能。"}
                    except HarnessError as exc:
                        result = exc.to_dict()
                    finally:
                        if preview:
                            registry.discard(preview["token"])
                    is_err = bool(result.get("error"))
                else:
                    # Check 3-mode HITL approval gate
                    approved = True
                    reject_feedback = ""
                    raw_path = str(fn_args.get("path") or fn_args.get("source") or "")
                    outside = False
                    if raw_path:
                        try:
                            DirectorySandbox(workspace, project).resolve_safe_path(raw_path)
                        except HarnessError:
                            outside = True
                    detail = fn in ("data_preview_path", "source_preview", "audit_reconcile", "audit_discover") or (
                        fn == "fs_read"
                        and Path(raw_path).suffix.lower() in (".csv", ".tsv", ".jsonl", ".parquet", ".xlsx", ".json")
                    )
                    if (permission_mode != "full" and (outside or detail)) or GLOBAL_APPROVAL_BROKER.needs_approval(
                        project.project_id, fn, permission_mode
                    ):
                        summary, diff_prev = _build_approval_preview(workspace, project, fn, fn_args)
                        if detail:
                            summary = f"允许将明细样本发送给 {cfg.model}？ " + summary
                        if outside:
                            summary = "项目外访问 · " + summary
                        req = GLOBAL_APPROVAL_BROKER.create_request(
                            project_id=project.project_id,
                            tool_name=fn,
                            summary=summary,
                            args=fn_args,
                            diff_preview=diff_prev,
                            single_use=bool(outside or detail),
                        )
                        yield {"type": "approval_required", "approval": req.to_public()}
                        dec = await GLOBAL_APPROVAL_BROKER.wait_for_decision(req)
                        yield {"type": "approval_resolved", "approval_id": req.approval_id, **dec}
                        approved = dec["decision"] in ("allow_once", "allow_category_session")
                        reject_feedback = dec.get("feedback") or "用户拒绝执行此操作。"

                    if dec and dec["decision"] == "timeout":
                        result = {"error": True, "code": "APPROVAL_TIMEOUT"}
                        is_err = True
                    elif not approved:
                        result = {
                            "error": True,
                            "code": "USER_REJECTED",
                            "message": f"用户拒绝了 `{fn}` 的执行。用户修改意见：{reject_feedback}。请根据意见调整方案或直接回复用户。",
                        }
                        is_err = True
                    else:
                        token = current_permission.set("full" if outside else permission_mode)
                        try:
                            result = await _execute_tool_async(workspace, project, fn, fn_args)
                        finally:
                            current_permission.reset(token)
                        if fn in (
                            "document_open",
                            "dashboard_draft",
                            "data_ingest",
                            "view_upsert",
                            "source_materialize",
                        ) and result.get("document_id"):
                            change_doc = project.document_id != result["document_id"]
                            if change_doc:
                                if preview_turn is not None:
                                    preview_turn.close()
                                    preview_turn = None
                                project = documents.document(project, result["document_id"])
                                documents.selected.set((project.project_id, project.document_id))
                                system_prompt = active_prompt()
                                if not is_anthropic:
                                    messages[0] = {"role": "system", "content": system_prompt}
                            if change_doc or fn in ("dashboard_draft", "document_open"):
                                widget_versions.set(
                                    changes.revisions(PageManager(workspace, project)._load_page_or_none())
                                )
                                yield {"type": "document_created", "document_id": project.document_id}
                            # Never forward local source paths, raw data samples or the entire view SQL registry.
                            # Keep non-sensitive profile anomalies and contract audit summaries so the agent can react.
                            filtered: dict[str, Any] = {
                                k: result[k]
                                for k in ("document_id", "title", "datasets", "revision", "dirty", "row_count")
                                if k in result
                            }
                            if isinstance(result.get("profile"), dict):
                                prof = result["profile"]
                                clean_findings = [
                                    {k: v for k, v in f.items() if k != "samples"}
                                    for f in (prof.get("noise_findings") or [])
                                    if isinstance(f, dict)
                                ]
                                filtered["profile_summary"] = {
                                    "table": prof.get("table"),
                                    "row_count": prof.get("row_count"),
                                    "column_count": prof.get("column_count") or len(prof.get("columns") or []),
                                    "null_sentinels_normalized": prof.get("total_sentinel_empty"),
                                    "noise_findings": clean_findings[:20],
                                }
                            if isinstance(result.get("audit"), dict):
                                aud = result["audit"]
                                grain = aud.get("grain")
                                if isinstance(grain, dict):
                                    grain = {k: v for k, v in grain.items() if k != "duplicate_samples"}
                                filtered["audit_summary"] = {
                                    "passed": aud.get("passed"),
                                    "warnings": aud.get("warnings") or [],
                                    "grain": grain,
                                    "parent": aud.get("parent"),
                                    "conservation": aud.get("conservation") or [],
                                }
                            result = filtered
                        is_err = bool(result.get("error")) or result.get("status") == "error"

                timed_out = dec is not None and dec["decision"] == "timeout"
                if timed_out:
                    result["message"] = "审批超时，此操作未执行。本轮已停止，如需继续请重新发起。"
                consecutive_errors = consecutive_errors + 1 if (is_err and approved) else 0
                receipt = execution_result(fn, result)
                display_result = (receipt or {"status": "error" if is_err else "ok"}) if command else result
                trace = {"tool": fn, "args": display_args, "error": is_err, "result_preview": str(display_result)[:300]}
                if command:
                    trace.update(command, **receipt)
                if tool_image:
                    trace["image_ids"] = [result["images"][0]["asset_id"]]
                tool_trace.append(trace)

                # Extract live visual artifacts (images / tables) for instant chat rendering!
                yield {
                    "type": "tool_result",
                    "tool": fn,
                    "category": cat,
                    "ok": not is_err,
                    "preview": str(display_result.get("message") or display_result.get("status") or display_result)[
                        :260
                    ],
                    **receipt,
                    **({"image_ids": trace["image_ids"]} if tool_image else {}),
                    "images": result.get("images") or [],
                    "tables": result.get("tables")
                    or (
                        [
                            {
                                "title": fn,
                                "columns": result.get("columns", []),
                                "rows": result.get("rows", [])[:20],
                                "row_count": result.get("row_count", 0),
                            }
                        ]
                        if result.get("columns") and result.get("rows")
                        else []
                    ),
                }

                if timed_out:
                    # Stop before another tool in this batch or a new model request can retry.
                    yield {
                        "type": "done",
                        "status": "error",
                        "assistant_message": result["message"],
                        "tool_calls": tool_trace,
                        "at": utc_now_iso(),
                    }
                    return

                # REAL-TIME LIVE GUI RENDERING: notify center canvas immediately after every mutating tool!
                if not is_err:
                    targets = _canvas_targets_for_tool(fn)
                    if targets:
                        emit_event(
                            workspace,
                            "canvas_refresh",
                            {"project_id": project.project_id, "targets": targets, "tool": fn},
                        )
                        yield {"type": "canvas_refresh", "targets": targets, "tool": fn}

                serialized = json.dumps(result, ensure_ascii=False, default=str)[:12000]
                if is_anthropic:
                    content = [{"type": "text", "text": serialized}, tool_image] if tool_image else serialized
                    anth_tool_results.append(
                        {"type": "tool_result", "tool_use_id": tc["id"], "content": content, "is_error": is_err}
                    )
                else:
                    messages.append({"role": "tool", "tool_call_id": tc["id"], "content": serialized})
                    if tool_image:
                        openai_images.extend([{"type": "text", "text": f"[{tc['id']}] {serialized}"}, tool_image])

                if consecutive_errors >= 3:
                    stop_msg = f"已触发 3 次连续工具校验/执行失败止损机制，最后报错：{result.get('message') or result.get('error')}。"
                    yield {"type": "assistant_delta", "delta": "\n\n" + stop_msg}
                    yield {
                        "type": "done",
                        "status": "stopped_3_strike",
                        "assistant_message": stop_msg,
                        "tool_calls": tool_trace,
                        "model": cfg.model,
                        "protocol": cfg.protocol,
                        "at": utc_now_iso(),
                    }
                    return

            if is_anthropic:
                messages.append({"role": "user", "content": anth_tool_results})
            elif openai_images:
                # Complete the entire tool-call group before sending a user multimodal message.
                messages.append({"role": "user", "content": openai_images})

    if max_turns is None:
        return

    max_msg = (
        f"已达到本次模型交互上限（{max_turns} 轮）。"
        "每轮是一次模型请求，其中可以包含多个工具调用；已完成的操作和结果已保留。你可以继续发送下一条指令。"
    )
    yield {"type": "assistant_delta", "delta": "\n\n" + max_msg}
    yield {
        "type": "done",
        "status": "max_turns",
        "assistant_message": max_msg,
        "tool_calls": tool_trace,
        "model": cfg.model,
        "protocol": cfg.protocol,
        "at": utc_now_iso(),
    }


async def run_btw_question(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    question: str,
    history: list[dict[str, Any]] | None = None,
    llm_override: dict[str, Any] | None = None,
    effort: str = "default",
) -> dict[str, Any]:
    """Isolated `/btw` side question: reads workspace & recent history snapshot, NEVER mutates chat_history or blocks jobs."""
    cfg = LLMConfig.from_env_or_override(llm_override, workspace=workspace)
    if cfg is None:
        return {
            "status": "unconfigured",
            "question": question,
            "answer": "尚未配置可用模型，请先在左下角「⚙️ 设置」中连接本地 API 或手动填写凭证。",
            "at": utc_now_iso(),
        }

    system_prompt = (
        build_system_prompt(workspace, project, mode="full")
        + "\n## `/btw` Side Question Mode\n"
        + "- Answer the user's side question concisely and directly using the current workspace context and conversation snapshot.\n"
        + "- Do NOT propose or invoke mutating actions; this is an isolated read-only quick answer.\n"
    )
    is_anthropic = cfg.protocol == "anthropic"
    msgs: list[dict[str, Any]] = [] if is_anthropic else [{"role": "system", "content": system_prompt}]
    for h in (history or [])[-8:]:
        if h.get("role") in ("user", "assistant") and h.get("content"):
            msgs.append({"role": h["role"], "content": str(h["content"])[:2000]})
    msgs.append({"role": "user", "content": f"[/btw 旁路快问] {question}"})

    base = cfg.base_url.rstrip("/")
    url = (base if base.endswith("/v1") else f"{base}/v1") + ("/messages" if is_anthropic else "/chat/completions")
    headers = llm_auth_headers(cfg, content_type=True)
    payload = {"model": cfg.model, **output_limit(cfg, 1024), "messages": msgs}
    if is_anthropic:
        payload["system"] = system_prompt
    params = effort_parameters(cfg, effort)
    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.post(url, headers=headers, json={**payload, **params})
            if (
                params
                and resp.is_error
                and _effort_rejected({"kind": "http_error", "status": resp.status_code, "detail": resp.text}, params)
            ):
                resp = await client.post(url, headers=headers, json=payload)
            resp.raise_for_status()
            if is_anthropic:
                blocks = resp.json().get("content") or []
                answer = "".join(
                    str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
            else:
                answer = str((resp.json().get("choices") or [{}])[0].get("message", {}).get("content") or "").strip()
        return {
            "status": "ok",
            "question": question,
            "answer": answer or "（模型未返回内容）",
            "model": cfg.model,
            "protocol": cfg.protocol,
            "isolated": True,
            "at": utc_now_iso(),
        }
    except Exception as exc:
        return {
            "status": "error",
            "question": question,
            "answer": f"旁路快问失败：{exc}",
            "model": cfg.model,
            "isolated": True,
            "at": utc_now_iso(),
        }
