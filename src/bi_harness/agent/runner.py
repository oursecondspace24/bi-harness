"""Lightweight built-in OpenAI-compatible Tool-Calling Agent Runner (optional when API key configured)."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import Any, AsyncIterator, Awaitable, Callable

import httpx

from bi_harness.agent.approvals import GLOBAL_APPROVAL_BROKER, classify_tool_category
from bi_harness.agent.compactor import compact_chat_history, estimate_context_usage
from bi_harness.agent.llm_config import ResolvedLLMConfig, resolve_effective_llm_config
from bi_harness.agent.mcp_client import call_external_mcp_tool, get_cached_mcp_tools
from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.assets.manager import AssetManager
from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.ingest import ingest_data
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import get_block_schema, list_all_schemas
from bi_harness.sandbox.runner import run_python_sandbox
from bi_harness.skills.manager import SkillManager
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import list_views, upsert_view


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
    tools = list(OPENAI_TOOL_SCHEMAS)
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
            "name": "widget_upsert",
            "description": "Add or replace a widget by ID with schema validation.",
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


def dispatch_tool(workspace: Workspace, project: ProjectPaths, name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Execute a tool call against the unified BI Harness core runtime."""
    try:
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
            return {"skills": SkillManager(workspace).list_skills()}
        if name == "skill_load":
            return SkillManager(workspace).load_skill(args["skill_name"])
        if name == "skill_run":
            return SkillManager(workspace).run_skill_audit(project, command=args["command"], args=args.get("args"))
        if name == "data_ingest":
            return ingest_data(workspace, project, source=args["source"], table_name=args["table_name"])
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
            return upsert_view(
                workspace,
                project,
                view_name=args["view_name"],
                sql_text=args.get("sql_text"),
                sql_file=args.get("sql_file"),
                strict=bool(args.get("strict", False)),
            )
        if name == "view_list":
            return {"views": list_views(project)}
        if name == "schema_list":
            return list_all_schemas()
        if name == "schema_block":
            return get_block_schema(args["block_type"])
        if name == "page_inspect":
            return PageManager(workspace, project).inspect_page()
        if name == "page_init":
            return PageManager(workspace, project).init_page(
                template=args["template"],
                theme=args["theme"],
                title=args.get("title"),
                subtitle=args.get("subtitle"),
            )
        if name == "widget_upsert":
            return PageManager(workspace, project).upsert_widget(widget_id=args["widget_id"], spec=args["spec"])
        if name == "widget_patch":
            return PageManager(workspace, project).patch_widget(widget_id=args["widget_id"], patch=args["patch"])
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
            return search_workspace_memory(workspace, args["query"])
        if name == "fs_tree":
            return DirectorySandbox(workspace, project).list_tree(max_depth=int(args.get("max_depth", 4)))
        if name == "fs_read":
            return DirectorySandbox(workspace, project).read_file(args["path"])
        if name == "fs_write":
            return DirectorySandbox(workspace, project).write_file(args["path"], args["content"])
        if name == "fs_edit":
            return DirectorySandbox(workspace, project).edit_file(args["path"], args["old_text"], args["new_text"])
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
            return DirectorySandbox(workspace, project).run_sql(args["sql"], limit=int(args.get("limit", 200)))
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
            inserted = []
            for w in widgets:
                pm.upsert_widget(widget_id=w["id"], spec=w)
                inserted.append(w["id"])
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


async def _run_anthropic_turn(
    workspace: Workspace,
    project: ProjectPaths,
    cfg: LLMConfig,
    system_prompt: str,
    user_message: str,
    image_ids: list[str] | None,
    history: list[dict[str, Any]] | None,
    max_steps: int,
) -> dict[str, Any]:
    """Multi-step tool-calling turn against Anthropic Messages API (`/v1/messages`, incl. Claude Code proxy)."""
    messages: list[dict[str, Any]] = []
    for h in (history or [])[-12:]:
        if h.get("role") in ("user", "assistant") and h.get("content"):
            messages.append({"role": h["role"], "content": str(h["content"])})

    if image_ids:
        asset_mgr = AssetManager(workspace, project)
        parts: list[dict[str, Any]] = [{"type": "text", "text": user_message}]
        for aid in image_ids:
            try:
                mime, b64, meta = asset_mgr.get_asset_base64(aid)
                parts.append(
                    {
                        "type": "text",
                        "text": f"[Attached Image asset_id={aid}, tag={meta.get('tag')}, file={meta.get('filename')}]",
                    }
                )
                parts.append(
                    {
                        "type": "image",
                        "source": {"type": "base64", "media_type": mime, "data": b64},
                    }
                )
            except Exception:
                continue
        messages.append({"role": "user", "content": parts})
    else:
        messages.append({"role": "user", "content": user_message})

    anth_tools = _to_anthropic_tools()
    base = cfg.base_url.rstrip("/")
    url = f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"
    tool_trace: list[dict[str, Any]] = []
    consecutive_errors = 0

    async with httpx.AsyncClient(timeout=120.0) as client:
        for _step in range(max_steps):
            try:
                resp = await client.post(
                    url,
                    headers={
                        "x-api-key": cfg.api_key,
                        "x-codex-mixin-client-key": cfg.api_key,
                        "Authorization": f"Bearer {cfg.api_key}",
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        "max_tokens": 4096,
                        "system": system_prompt,
                        "messages": messages,
                        "tools": anth_tools,
                        "temperature": 0.1,
                    },
                )
            except httpx.HTTPError as exc:
                return {
                    "status": "error",
                    "assistant_message": f"模型请求失败（{type(exc).__name__}）：请检查本地 API 服务或模型设置后重试。",
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": "anthropic",
                    "at": utc_now_iso(),
                }
            if resp.status_code >= 400:
                detail = resp.text[:300].strip()
                return {
                    "status": "error",
                    "assistant_message": f"模型接口返回 HTTP {resp.status_code}（{cfg.model}）：{detail or resp.reason_phrase}",
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": "anthropic",
                    "at": utc_now_iso(),
                }
            data = resp.json()
            blocks = data.get("content") or []
            tool_uses = [b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use"]
            text_parts = [str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"]

            if not tool_uses:
                return {
                    "status": "ok",
                    "assistant_message": "\n".join(p for p in text_parts if p).strip(),
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": "anthropic",
                    "at": utc_now_iso(),
                }

            messages.append({"role": "assistant", "content": blocks})
            tool_results: list[dict[str, Any]] = []
            for tu in tool_uses:
                fn = str(tu.get("name") or "")
                fn_args = tu.get("input") if isinstance(tu.get("input"), dict) else {}
                result = dispatch_tool(workspace, project, fn, fn_args)
                is_err = bool(result.get("error"))
                consecutive_errors = consecutive_errors + 1 if is_err else 0
                tool_trace.append({"tool": fn, "args": fn_args, "error": is_err, "result_preview": str(result)[:300]})
                tool_results.append(
                    {
                        "type": "tool_result",
                        "tool_use_id": tu["id"],
                        "content": json.dumps(result, ensure_ascii=False)[:12000],
                        "is_error": is_err,
                    }
                )
                if consecutive_errors >= 3:
                    return {
                        "status": "stopped_3_strike",
                        "assistant_message": (
                            f"已触发 3 次连续工具校验/执行失败止损机制，最后报错：{result.get('message')}。"
                            "请核对报错原因或补充缺失口径信息后再继续。"
                        ),
                        "tool_calls": tool_trace,
                        "model": cfg.model,
                        "protocol": "anthropic",
                    }
            messages.append({"role": "user", "content": tool_results})

    return {
        "status": "max_steps",
        "assistant_message": "本轮工具调用已达步骤上限，已保留中间进度。请继续指示下一步。",
        "tool_calls": tool_trace,
        "model": cfg.model,
        "protocol": "anthropic",
    }


async def run_agent_turn(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    user_message: str,
    image_ids: list[str] | None = None,
    history: list[dict[str, Any]] | None = None,
    llm_override: dict[str, Any] | None = None,
    mode: str = "full",
    max_steps: int = 8,
) -> dict[str, Any]:
    """Run one multi-step tool-calling turn against an Anthropic Messages or OpenAI-compatible endpoint."""
    cfg = LLMConfig.from_env_or_override(llm_override, workspace=workspace)
    if cfg is None:
        return {
            "status": "unconfigured",
            "assistant_message": (
                "未检测到可用模型配置（可在右上角「模型设置」启用 Claude Code 本地 API 或手动填写 Base URL / API Key）。"
                "当前处于「外部 Agent 协同模式」：上传的文件、粘贴的图片与探查记录均已持久落盘，"
                "Antigravity / Claude Code / Codex 可直接通过 CLI (`bih`) 或 MCP (`bih mcp`) 读图并热更新画布。"
            ),
            "tool_calls": [],
        }

    system_prompt = build_system_prompt(workspace, project, mode=mode)
    if cfg.protocol == "anthropic":
        return await _run_anthropic_turn(
            workspace,
            project,
            cfg,
            system_prompt,
            user_message,
            image_ids,
            history,
            max_steps,
        )

    messages: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
    for h in (history or [])[-12:]:
        if h.get("role") in ("user", "assistant") and h.get("content"):
            messages.append({"role": h["role"], "content": str(h["content"])})

    # Attach multimodal image_url content blocks when user pasted/uploaded images
    if image_ids:
        asset_mgr = AssetManager(workspace, project)
        parts: list[dict[str, Any]] = [{"type": "text", "text": user_message}]
        for aid in image_ids:
            try:
                mime, b64, meta = asset_mgr.get_asset_base64(aid)
                parts.append(
                    {
                        "type": "text",
                        "text": f"[Attached Image asset_id={aid}, tag={meta.get('tag')}, file={meta.get('filename')}]",
                    }
                )
                parts.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:{mime};base64,{b64}"},
                    }
                )
            except Exception:
                continue
        messages.append({"role": "user", "content": parts})
    else:
        messages.append({"role": "user", "content": user_message})

    tool_trace: list[dict[str, Any]] = []
    consecutive_errors = 0

    base = cfg.base_url.rstrip("/")
    chat_url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
    async with httpx.AsyncClient(timeout=120.0) as client:
        for _step in range(max_steps):
            try:
                resp = await client.post(
                    chat_url,
                    headers={
                        "Authorization": f"Bearer {cfg.api_key}",
                        "x-codex-mixin-client-key": cfg.api_key,
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        "messages": messages,
                        "tools": OPENAI_TOOL_SCHEMAS,
                        "tool_choice": "auto",
                        "temperature": 0.1,
                    },
                )
            except httpx.HTTPError as exc:
                return {
                    "status": "error",
                    "assistant_message": f"模型请求失败（{type(exc).__name__}）：请检查本地 API 服务或模型设置后重试。",
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": "openai",
                    "at": utc_now_iso(),
                }
            if resp.status_code >= 400:
                detail = resp.text[:300].strip()
                return {
                    "status": "error",
                    "assistant_message": f"模型接口返回 HTTP {resp.status_code}（{cfg.model}）：{detail or resp.reason_phrase}",
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "protocol": "openai",
                    "at": utc_now_iso(),
                }
            data = resp.json()
            choice = data["choices"][0]["message"]
            tcalls = choice.get("tool_calls") or []

            if not tcalls:
                content = choice.get("content") or ""
                return {
                    "status": "ok",
                    "assistant_message": content,
                    "tool_calls": tool_trace,
                    "model": cfg.model,
                    "at": utc_now_iso(),
                }

            messages.append(choice)
            for tc in tcalls:
                fn = tc["function"]["name"]
                try:
                    fn_args = json.loads(tc["function"].get("arguments") or "{}")
                except Exception:
                    fn_args = {}
                result = dispatch_tool(workspace, project, fn, fn_args)
                is_err = bool(result.get("error"))
                consecutive_errors = consecutive_errors + 1 if is_err else 0
                tool_trace.append({"tool": fn, "args": fn_args, "error": is_err, "result_preview": str(result)[:300]})
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc["id"],
                        "content": json.dumps(result, ensure_ascii=False)[:12000],
                    }
                )
                if consecutive_errors >= 3:
                    return {
                        "status": "stopped_3_strike",
                        "assistant_message": (
                            f"已触发 3 次连续工具校验/执行失败止损机制，最后报错：{result.get('message')}。"
                            "请核对报错原因或补充缺失口径信息后再继续。"
                        ),
                        "tool_calls": tool_trace,
                    }

    return {
        "status": "max_steps",
        "assistant_message": "本轮工具调用已达步骤上限，已保留中间进度。请继续指示下一步。",
        "tool_calls": tool_trace,
    }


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
    if tool_name in ("view_upsert", "data_ingest", "source_materialize"):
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
        return "在当前目录 DuckDB 执行 SQL", str(args.get("sql") or "")[:1800]
    if tool_name == "py_run_file":
        tgt = str(args.get("path") or "Python 代码片段")
        return f"在当前目录执行 Python（{tgt}）", str(args.get("code") or f"执行文件：{tgt}")[:1800]
    if tool_name == "view_upsert":
        return f"创建/更新 DuckDB 视图 `{args.get('view_name', '')}`", str(args.get("sql_text") or "")[:1800]
    if tool_name.startswith("mcp__"):
        parts = tool_name.split("__", 2)
        srv = parts[1] if len(parts) > 1 else "mcp"
        tname = parts[2] if len(parts) > 2 else tool_name
        return f"调用外部 MCP 工具 `{srv}:{tname}`", json.dumps(args, ensure_ascii=False, indent=2)[:1500]
    return f"执行工具 `{tool_name}`", json.dumps(args, ensure_ascii=False, indent=2)[:1500]


async def _execute_tool_async(
    workspace: Workspace, project: ProjectPaths, name: str, args: dict[str, Any]
) -> dict[str, Any]:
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
                if isinstance(b, dict) and b.get("type") == "text" and b.get("text"):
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
                if cb.get("type") == "text":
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
                if dtype == "text_delta" or (dtype is None and "text" in delta):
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
        if blocks_by_idx[k].get("type") == "tool_use"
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


async def run_agent_turn_stream(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    user_message: str,
    image_ids: list[str] | None = None,
    history: list[dict[str, Any]] | None = None,
    llm_override: dict[str, Any] | None = None,
    permission_mode: str = "strict",
    mode: str = "full",
    command_mode: str = "normal",
    max_steps: int = 12,
    auto_compact_threshold: int = 75,
    on_user_prompt: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """Streaming multi-step Agent turn with HITL approvals, Harness slash modes, auto-compaction & live GUI refresh."""
    cfg = LLMConfig.from_env_or_override(llm_override, workspace=workspace)
    if cfg is None:
        msg = (
            "未检测到可用模型配置（可在左下角「⚙️ 设置 → 模型与本地 API」启用 Claude Code 本地 API 或手动填写 Base URL / API Key）。"
            "当前处于「外部 Agent 协同模式」：工作区文件、图片与探查记录均已持久落盘。"
        )
        yield {"type": "assistant_delta", "delta": msg}
        yield {
            "type": "done",
            "status": "unconfigured",
            "assistant_message": msg,
            "tool_calls": [],
            "at": utc_now_iso(),
        }
        return

    system_prompt = build_system_prompt(workspace, project, mode=mode, command_mode=command_mode)
    scope = StateManager(project).get_patch_lock() if mode == "patch_widget" else None
    if scope:
        system_prompt += "\n定向修改上下文：" + json.dumps(scope, ensure_ascii=False)
    allowed = {
        "page_inspect",
        "schema_block",
        "schema_list",
        "view_list",
        "widget_patch",
        "widget_upsert",
        "ask_user_choice",
        "emit_plan",
        "goal_checklist_update",
    }
    working_history = list(history or [])

    # Check context window usage and trigger automatic compaction at threshold (default 75%)
    usage = estimate_context_usage(
        system_prompt,
        working_history,
        model_id=cfg.model,
        auto_compact_threshold=auto_compact_threshold,
    )
    yield {"type": "context_usage", "usage": usage}
    if usage["should_auto_compact"] and len(working_history) >= 6:
        yield {
            "type": "status",
            "step": 0,
            "model": cfg.model,
            "message": f"上下文已达 {usage['usage_pct']}%，正在自动摘要压缩历史上下文...",
        }
        resolved_for_compact = resolve_effective_llm_config(workspace=workspace, override=llm_override)
        comp = await compact_chat_history(
            workspace,
            project,
            working_history,
            llm_cfg=resolved_for_compact,
            focus_note="自动上下文压缩（达到 75% 阈值）",
            keep_recent=4,
            system_prompt=system_prompt,
            persist=False,
        )
        working_history = comp["compacted_history"]
        # Persist compacted history + keep current user turn already appended at end of chat_history.json
        try:
            disk_hist = (
                json.loads(project.chat_history_path.read_text(encoding="utf-8"))
                if project.chat_history_path.exists()
                else []
            )
            tail = disk_hist[-1:] if disk_hist and disk_hist[-1].get("role") == "user" else []
            project.chat_history_path.write_text(
                json.dumps([*working_history, *tail], ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            pass
        usage = comp["usage"]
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
    consecutive_errors = 0
    is_anthropic = cfg.protocol == "anthropic"
    plan_approved = command_mode != "plan"

    # Build initial message list (include compacted summary + recent turns)
    messages: list[dict[str, Any]] = [] if is_anthropic else [{"role": "system", "content": system_prompt}]
    for h in working_history[-16:]:
        if h.get("role") in ("user", "assistant") and h.get("content"):
            messages.append({"role": h["role"], "content": str(h["content"])})

    if image_ids:
        asset_mgr = AssetManager(workspace, project)
        parts: list[dict[str, Any]] = [{"type": "text", "text": user_message}]
        for aid in image_ids:
            try:
                mime, b64, meta = asset_mgr.get_asset_base64(aid)
                parts.append({"type": "text", "text": f"[Attached Image asset_id={aid}, file={meta.get('filename')}]"})
                if is_anthropic:
                    parts.append({"type": "image", "source": {"type": "base64", "media_type": mime, "data": b64}})
                else:
                    parts.append({"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}})
            except Exception:
                continue
        messages.append({"role": "user", "content": parts})
    else:
        messages.append({"role": "user", "content": user_message})

    base = cfg.base_url.rstrip("/")
    url = (
        (f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages")
        if is_anthropic
        else (f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions")
    )
    headers = (
        {
            "x-api-key": cfg.api_key,
            "x-codex-mixin-client-key": cfg.api_key,
            "Authorization": f"Bearer {cfg.api_key}",
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
        }
        if is_anthropic
        else {
            "Authorization": f"Bearer {cfg.api_key}",
            "x-codex-mixin-client-key": cfg.api_key,
            "Content-Type": "application/json",
        }
    )

    async with httpx.AsyncClient(timeout=180.0) as client:
        for step_idx in range(max_steps):
            mode_badge = {"plan": "规划", "grill": "对齐", "goal": "目标闭环"}.get(command_mode, "思考")
            yield {
                "type": "status",
                "step": step_idx + 1,
                "model": cfg.model,
                "message": f"{mode_badge}中（第 {step_idx + 1}/{max_steps} 步 · {cfg.model}）...",
            }
            step_text = ""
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
                        "temperature": 0.1,
                    }
                    async for chunk in _stream_anthropic_step(client, url, headers, payload):
                        if chunk["kind"] == "http_error":
                            err_msg = f"模型接口返回 HTTP {chunk['status']}（{cfg.model}）：{chunk['detail']}"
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
                        if chunk["kind"] == "text_delta":
                            step_text += chunk["delta"]
                            yield {"type": "assistant_delta", "delta": chunk["delta"]}
                        elif chunk["kind"] == "step_complete":
                            raw_assistant_blocks = chunk["blocks"]
                            for b in raw_assistant_blocks:
                                if b.get("type") == "tool_use":
                                    pending_tool_calls.append(
                                        {"id": b["id"], "name": b["name"], "args": b.get("input") or {}}
                                    )
                else:
                    payload = {
                        "model": cfg.model,
                        "messages": messages,
                        "tools": [t for t in _all_openai_tools() if not scope or t["function"]["name"] in allowed],
                        "tool_choice": "auto",
                        "temperature": 0.1,
                    }
                    async for chunk in _stream_openai_step(client, url, headers, payload):
                        if chunk["kind"] == "http_error":
                            err_msg = f"模型接口返回 HTTP {chunk['status']}（{cfg.model}）：{chunk['detail']}"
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
                        if chunk["kind"] == "text_delta":
                            step_text += chunk["delta"]
                            yield {"type": "assistant_delta", "delta": chunk["delta"]}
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
                final_msg = "\n\n".join(full_assistant_parts).strip()
                post_usage = estimate_context_usage(
                    system_prompt,
                    [
                        *working_history,
                        {"role": "user", "content": user_message},
                        {"role": "assistant", "content": final_msg, "tool_calls": tool_trace},
                    ],
                    model_id=cfg.model,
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
            for tc in pending_tool_calls:
                fn = tc["name"]
                fn_args = tc["args"] if isinstance(tc["args"], dict) else {}
                cat = classify_tool_category(fn)

                yield {
                    "type": "tool_start",
                    "tool": fn,
                    "category": cat,
                    "args_preview": json.dumps(fn_args, ensure_ascii=False)[:240],
                }

                # Special Harness Interactive Tools
                if scope and (
                    fn not in allowed
                    or (
                        fn in ("widget_patch", "widget_upsert")
                        and fn_args.get("widget_id") != scope["target_widget_id"]
                    )
                ):
                    result = {
                        "error": True,
                        "message": "仅可修改目标组件。请通过 ask_user_choice 确认是否结束本轮，另开联动调整。",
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
                else:
                    # Check 3-mode HITL approval gate
                    approved = True
                    reject_feedback = ""
                    if GLOBAL_APPROVAL_BROKER.needs_approval(project.project_id, fn, permission_mode):
                        summary, diff_prev = _build_approval_preview(workspace, project, fn, fn_args)
                        req = GLOBAL_APPROVAL_BROKER.create_request(
                            project_id=project.project_id,
                            tool_name=fn,
                            summary=summary,
                            args=fn_args,
                            diff_preview=diff_prev,
                        )
                        yield {"type": "approval_required", "approval": req.to_public()}
                        dec = await GLOBAL_APPROVAL_BROKER.wait_for_decision(req)
                        yield {"type": "approval_resolved", "approval_id": req.approval_id, **dec}
                        if dec["decision"] == "reject":
                            approved = False
                            reject_feedback = dec.get("feedback") or "用户拒绝执行此操作。"

                    if not approved:
                        result = {
                            "error": True,
                            "code": "USER_REJECTED",
                            "message": f"用户拒绝了 `{fn}` 的执行。用户修改意见：{reject_feedback}。请根据意见调整方案或直接回复用户。",
                        }
                        is_err = True
                    else:
                        result = await _execute_tool_async(workspace, project, fn, fn_args)
                        is_err = bool(result.get("error")) or result.get("status") == "error"

                consecutive_errors = consecutive_errors + 1 if (is_err and approved) else 0
                tool_trace.append({"tool": fn, "args": fn_args, "error": is_err, "result_preview": str(result)[:300]})

                # Extract live visual artifacts (images / tables) for instant chat rendering!
                yield {
                    "type": "tool_result",
                    "tool": fn,
                    "category": cat,
                    "ok": not is_err,
                    "preview": str(result.get("message") or result.get("status") or str(result))[:260],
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
                    anth_tool_results.append(
                        {"type": "tool_result", "tool_use_id": tc["id"], "content": serialized, "is_error": is_err}
                    )
                else:
                    messages.append({"role": "tool", "tool_call_id": tc["id"], "content": serialized})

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

    max_msg = "本轮工具调用已达步骤上限，已保留中间进度。请继续指示下一步。"
    yield {"type": "assistant_delta", "delta": "\n\n" + max_msg}
    yield {
        "type": "done",
        "status": "max_steps",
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
    try:
        async with httpx.AsyncClient(timeout=45.0) as client:
            if is_anthropic:
                url = f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"
                resp = await client.post(
                    url,
                    headers={
                        "x-api-key": cfg.api_key,
                        "x-codex-mixin-client-key": cfg.api_key,
                        "Authorization": f"Bearer {cfg.api_key}",
                        "anthropic-version": "2023-06-01",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        "max_tokens": 1024,
                        "system": system_prompt,
                        "messages": msgs,
                        "temperature": 0.2,
                    },
                )
                resp.raise_for_status()
                blocks = resp.json().get("content") or []
                answer = "".join(
                    str(b.get("text") or "") for b in blocks if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
            else:
                url = f"{base}/chat/completions" if base.endswith("/v1") else f"{base}/v1/chat/completions"
                resp = await client.post(
                    url,
                    headers={
                        "Authorization": f"Bearer {cfg.api_key}",
                        "x-codex-mixin-client-key": cfg.api_key,
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": cfg.model,
                        "max_tokens": 1024,
                        "messages": msgs,
                        "temperature": 0.2,
                    },
                )
                resp.raise_for_status()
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
