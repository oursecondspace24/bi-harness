"""BI Harness Studio MCP Server (stdio / streamable-http), 100% unified with CLI and Core Runtime."""

from __future__ import annotations

import json
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.types import ImageContent, TextContent

from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.assets.manager import AssetManager
from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.data.ingest import ingest_data
from bi_harness.doc.manager import DataDocManager
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page import changes
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import get_block_schema, list_all_schemas
from bi_harness.sandbox.runner import run_python_sandbox
from bi_harness.skills.manager import SkillManager
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import list_views, upsert_view


def _safe_json(fn) -> str:
    try:
        return json.dumps(fn(), ensure_ascii=False, indent=2)
    except HarnessError as exc:
        return json.dumps(exc.to_dict(), ensure_ascii=False, indent=2)
    except Exception as exc:
        return json.dumps({"error": True, "code": "INTERNAL_ERROR", "message": str(exc)}, ensure_ascii=False)


def create_mcp_server(workspace: Workspace | None = None) -> MCPServer:
    ws = workspace or Workspace()
    mcp = MCPServer("bi-harness-studio")

    @mcp.prompt()
    def bi_harness_system_prompt(project_id: str | None = None) -> str:
        """Return the BI Harness Studio Agent System Prompt with live runtime context."""
        proj = ws.get_project(project_id) if project_id else None
        return build_system_prompt(ws, proj)

    @mcp.tool()
    def project_list() -> str:
        """List all analysis projects in the BI Harness workspace."""
        return _safe_json(lambda: {"projects": ws.list_projects()})

    @mcp.tool()
    def project_init(project_id: str, title: str | None = None, description: str = "") -> str:
        """Initialize an isolated project directory in Phase 1 discovery mode."""

        def _run():
            p = ws.init_project(project_id, title=title, description=description)
            return {"status": "ok", "project_id": p.project_id, "root": str(p.root)}

        return _safe_json(_run)

    @mcp.tool()
    def data_ingest(source: str, table_name: str, project_id: str | None = None, sheet_name: str | None = None) -> str:
        """Ingest CSV/Parquet/JSON/Excel/SQL into project workspace.duckdb and return single-table profiling."""
        return _safe_json(
            lambda: ingest_data(
                ws, ws.get_project(project_id), source=source, table_name=table_name, sheet_name=sheet_name
            )
        )

    @mcp.tool()
    def view_upsert(
        view_name: str,
        sql_text: str | None = None,
        sql_file: str | None = None,
        strict: bool = False,
        project_id: str | None = None,
    ) -> str:
        """Create/replace a layered DuckDB view with SQL contract header audit (`@grain`, `@parent`, `@conserve`)."""
        return _safe_json(
            lambda: upsert_view(
                ws, ws.get_project(project_id), view_name=view_name, sql_text=sql_text, sql_file=sql_file, strict=strict
            )
        )

    @mcp.tool()
    def view_list(project_id: str | None = None) -> str:
        """List saved DuckDB views and their contract metadata."""
        return _safe_json(lambda: {"views": list_views(ws.get_project(project_id))})

    @mcp.tool()
    def audit_discover(tables: list[str] | None = None, project_id: str | None = None) -> str:
        """Run blind multi-table key collision (exact + dirty-key cleaned), cardinality, fan-out, orphan & interval overlap audit."""
        return _safe_json(lambda: discover_relationships(ws, ws.get_project(project_id), tables=tables))

    @mcp.tool()
    def audit_reconcile(
        left_relation: str,
        right_relation: str,
        key: str,
        metric: str,
        right_key: str | None = None,
        right_metric: str | None = None,
        dims: list[str] | None = None,
        ignore_zero_diff: bool = False,
        project_id: str | None = None,
    ) -> str:
        """Reconcile metrics across two tables/views and return total diff, top slices, root causes, and sample keys."""
        return _safe_json(
            lambda: reconcile_metrics(
                ws,
                ws.get_project(project_id),
                left_relation=left_relation,
                right_relation=right_relation,
                key=key,
                metric=metric,
                right_key=right_key,
                right_metric=right_metric,
                dims=dims,
                ignore_zero_diff=ignore_zero_diff,
            )
        )

    @mcp.tool()
    def py_run(script_path: str, hypothesis: str, project_id: str | None = None) -> str:
        """Execute an exploration script in the controlled Python sandbox (read-only main DB, rw scratch DB, stdout circuit breaker)."""
        return _safe_json(
            lambda: run_python_sandbox(ws, ws.get_project(project_id), script_path=script_path, hypothesis=hypothesis)
        )

    @mcp.tool()
    def skill_list() -> str:
        """List installed domain skills metadata index."""
        return _safe_json(lambda: {"skills": SkillManager(ws).list_skills()})

    @mcp.tool()
    def skill_load(skill_name: str) -> str:
        """Load complete SKILL.md methodology and macros for a domain skill."""
        return _safe_json(lambda: SkillManager(ws).load_skill(skill_name))

    @mcp.tool()
    def skill_run(command: str, args: dict[str, Any] | None = None, project_id: str | None = None) -> str:
        """Execute a deterministic domain skill audit `<skill_name>:<audit_cmd>`."""
        return _safe_json(
            lambda: SkillManager(ws).run_skill_audit(ws.get_project(project_id), command=command, args=args)
        )

    @mcp.tool()
    def schema_list() -> str:
        """List available themes, templates, and preset block types."""
        return _safe_json(list_all_schemas)

    @mcp.tool()
    def schema_block(block_type: str) -> str:
        """Read JSON Schema, global filter rules, and minimal example for a preset block type."""
        return _safe_json(lambda: get_block_schema(block_type))

    @mcp.tool()
    def page_inspect(project_id: str | None = None) -> str:
        """Inspect current page.json configuration, widgets, insights, phase, and active patch lock."""
        return _safe_json(lambda: PageManager(ws, ws.get_project(project_id)).inspect_page())

    @mcp.tool()
    def page_init(
        template: str,
        theme: str,
        title: str | None = None,
        subtitle: str | None = None,
        global_filters: list[dict[str, Any]] | None = None,
        project_id: str | None = None,
    ) -> str:
        """Initialize or reset the page skeleton with a preset template and theme."""
        return _safe_json(
            lambda: PageManager(ws, ws.get_project(project_id)).init_page(
                template=template, theme=theme, title=title, subtitle=subtitle, global_filters=global_filters
            )
        )

    @mcp.tool()
    def widget_upsert(widget_id: str, spec: dict[str, Any], project_id: str | None = None) -> str:
        """Add or replace a widget after JSON Schema & static contract validation, pushing GUI hot-reload."""
        return _safe_json(
            lambda: PageManager(ws, ws.get_project(project_id)).upsert_widget(widget_id=widget_id, spec=spec)
        )

    @mcp.tool()
    def widget_patch(
        widget_id: str, patch: dict[str, Any], project_id: str | None = None, ticket_id: str | None = None
    ) -> str:
        """Apply incremental field-level patch to an existing widget."""
        if ticket_id:
            return _safe_json(
                lambda: changes.external_step(
                    PageManager(ws, ws.get_project(project_id)), ticket_id, "patch", widget_id=widget_id, patch=patch
                )
            )
        return _safe_json(
            lambda: PageManager(ws, ws.get_project(project_id)).patch_widget(widget_id=widget_id, patch=patch)
        )

    @mcp.tool()
    def insight_set(slot_id: str, markdown: str, project_id: str | None = None) -> str:
        """Update markdown content in a named insight slot."""
        return _safe_json(
            lambda: PageManager(ws, ws.get_project(project_id)).set_insight(slot_id=slot_id, markdown=markdown)
        )

    @mcp.tool()
    def page_export(
        mode: str = "snapshot",
        with_lineage: bool = False,
        wasm_runtime: str = "inline",
        project_id: str | None = None,
    ) -> str:
        """Export page to standalone offline HTML (`snapshot` or `wasm` with column pruning & PII guard)."""
        return _safe_json(
            lambda: export_page(
                ws, ws.get_project(project_id), mode=mode, with_lineage=with_lineage, wasm_runtime=wasm_runtime
            )
        )

    @mcp.tool()
    def doc_list(project_id: str | None = None) -> str:
        """List all structured dataset documentation contracts (`docs/*.json`) in the project."""
        return _safe_json(lambda: {"docs": DataDocManager(ws, ws.get_project(project_id)).list_docs()})

    @mcp.tool()
    def doc_inspect(doc_id: str, project_id: str | None = None) -> str:
        """Inspect a dataset documentation contract by doc_id."""
        return _safe_json(lambda: DataDocManager(ws, ws.get_project(project_id)).inspect_doc(doc_id))

    @mcp.tool()
    def doc_upsert(spec: dict[str, Any], doc_id: str | None = None, project_id: str | None = None) -> str:
        """Validate and upsert a structured 8-section dataset documentation contract (`DataDocSpec`)."""
        return _safe_json(
            lambda: DataDocManager(ws, ws.get_project(project_id)).upsert_doc(payload=spec, doc_id=doc_id)
        )

    @mcp.tool()
    def doc_export(doc_id: str, output_path: str | None = None, project_id: str | None = None) -> str:
        """Export a dataset documentation contract to a standalone 8-section interactive HTML file."""
        return _safe_json(
            lambda: DataDocManager(ws, ws.get_project(project_id)).export_doc(doc_id, output_path=output_path)
        )

    @mcp.tool()
    def doc_export_all(output_dir: str | None = None, project_id: str | None = None) -> str:
        """Export all dataset documentation contracts in the project to standalone HTML files."""
        return _safe_json(lambda: DataDocManager(ws, ws.get_project(project_id)).export_all_docs(output_dir=output_dir))

    @mcp.tool()
    def context_index() -> str:
        """Read read-only shared/INDEX.md summary."""
        return _safe_json(lambda: ContextManager(ws).read_index())

    @mcp.tool()
    def context_propose(proposal_type: str, title: str, content: str, project_id: str | None = None) -> str:
        """Submit a shared knowledge proposal (`glossary|entity|relation|macro|trap|finding`) for human approval."""
        return _safe_json(
            lambda: ContextManager(ws).propose(
                proposal_type=proposal_type, title=title, content=content, project_id=project_id
            )
        )

    @mcp.tool()
    def gate_status(project_id: str | None = None) -> str:
        """Return current project Phase (phase_1_discovery / phase_1_gate_pending / phase_2_modeling) and decisions."""

        def _run():
            p = ws.get_project(project_id)
            sm = StateManager(p)
            return {"state": sm.load_state(), "decisions": sm.get_decisions()}

        return _safe_json(_run)

    @mcp.tool()
    def gate_request(
        summary_markdown: str, proposed_decisions: list[dict[str, Any]] | None = None, project_id: str | None = None
    ) -> str:
        """Submit Phase 1 confirmation checklist to GUI and wait for analyst approval before Phase 2."""

        def _run():
            p = ws.get_project(project_id)
            st = StateManager(p).request_gate(summary_markdown=summary_markdown, proposed_decisions=proposed_decisions)
            emit_event(ws, "gate_changed", {"project_id": p.project_id, "phase": st["phase"]})
            return {"status": "ok", "state": st}

        return _safe_json(_run)

    @mcp.tool()
    def patch_get_active(project_id: str | None = None) -> str:
        """Retrieve active GUI-initiated Scoped Patch micro-context lock if one exists."""

        def _run():
            p = ws.get_project(project_id)
            return {"patch_lock": StateManager(p).get_patch_lock()}

        return _safe_json(_run)

    def step(project_id, ticket_id, action, **args):
        return _safe_json(
            lambda: changes.external_step(PageManager(ws, ws.get_project(project_id)), ticket_id, action, **args)
        )

    @mcp.tool()
    def patch_claim(project_id: str, ticket_id: str) -> str:
        """Claim Studio handoff, then use widget_patch with this ticket_id for each complete step. Only edit the referenced widget."""
        return step(project_id, ticket_id, "claim")

    @mcp.tool()
    def patch_progress(project_id: str, ticket_id: str, message: str) -> str:
        """Show a short progress update in the originating Studio conversation."""
        return step(project_id, ticket_id, "progress", message=message)

    @mcp.tool()
    def patch_ask_user(project_id: str, ticket_id: str, question: str, options: list[str]) -> str:
        """Ask one /grill-me question in Studio. Wait for patch_get_answer before continuing."""
        return step(project_id, ticket_id, "ask", question=question, options=options)

    @mcp.tool()
    def patch_get_answer(project_id: str, ticket_id: str) -> str:
        """Read ticket stage and most recent answer. If waiting, check again later."""
        return step(project_id, ticket_id, "status")

    @mcp.tool()
    def patch_finish(project_id: str, ticket_id: str, summary: str, failed: bool = False) -> str:
        """Finish this turn; successful steps remain visible and can be undone as a group."""
        return step(project_id, ticket_id, "finish", summary=summary, failed=failed)

    # --- V2 Explore-First Sources, Explore Feed, Multimodal Image Assets & 3-Tier Memory ---

    @mcp.tool()
    def source_add(path: str, copy: bool = False, description: str = "", project_id: str | None = None) -> str:
        """Register an Excel/CSV/Parquet/JSON file for zero-table Explore (by reference or copied into sources/)."""
        return _safe_json(
            lambda: SourceManager(ws, ws.get_project(project_id)).register_local_path(
                path=path, copy=copy, description=description
            )
        )

    @mcp.tool()
    def source_list(project_id: str | None = None) -> str:
        """List raw Explore sources, Excel sheet names, and BI materialization status."""
        return _safe_json(lambda: {"sources": SourceManager(ws, ws.get_project(project_id)).list_sources()})

    @mcp.tool()
    def source_preview(
        source_id: str, sheet: str | None = None, limit: int = 80, offset: int = 0, project_id: str | None = None
    ) -> str:
        """Zero-table on-the-fly preview of any Excel sheet or CSV/Parquet/JSON file with quick column health badges."""
        return _safe_json(
            lambda: SourceManager(ws, ws.get_project(project_id)).preview_source(
                source_id=source_id, sheet=sheet, limit=limit, offset=offset
            )
        )

    @mcp.tool()
    def source_materialize(specs: list[dict[str, Any]], project_id: str | None = None) -> str:
        """BI stage: truly create/refresh physical DuckDB tables from selected sources/sheets."""
        return _safe_json(lambda: SourceManager(ws, ws.get_project(project_id)).materialize_sources(specs))

    @mcp.tool()
    def explore_render(
        kind: str,
        title: str,
        payload: dict[str, Any],
        subtitle: str = "",
        source_ref: str = "",
        card_id: str | None = None,
        project_id: str | None = None,
    ) -> str:
        """Render a zero-table Explore card (`table`, `chart`, `caliber_diff`, `note`, `image_ref`) directly in Studio GUI."""
        return _safe_json(
            lambda: ExploreManager(ws, ws.get_project(project_id)).render_card(
                kind=kind, title=title, payload=payload, subtitle=subtitle, source_ref=source_ref, card_id=card_id
            )
        )

    @mcp.tool()
    def explore_list(project_id: str | None = None) -> str:
        """List all Explore Feed cards in the project."""
        return _safe_json(lambda: {"cards": ExploreManager(ws, ws.get_project(project_id)).list_cards()})

    @mcp.tool()
    def explore_pin(card_id: str, project_id: str | None = None) -> str:
        """Pin an Explore card (e.g. caliber_diff or finding) into Tier-2 Project Memory."""
        return _safe_json(lambda: ExploreManager(ws, ws.get_project(project_id)).pin_card_to_memory(card_id))

    @mcp.tool()
    def asset_list(tag: str | None = None, project_id: str | None = None) -> str:
        """List persistent image assets (screenshots, legacy boards, caliber docs, style refs) with local paths."""
        return _safe_json(lambda: {"assets": AssetManager(ws, ws.get_project(project_id)).list_assets(tag=tag)})

    @mcp.tool()
    def asset_read_image(asset_id: str, project_id: str | None = None) -> list[Any]:
        """Return an uploaded/pasted project image directly as native MCP ImageContent + metadata for visual inspection."""
        try:
            mime, b64, meta = AssetManager(ws, ws.get_project(project_id)).get_asset_base64(asset_id)
            return [
                TextContent(type="text", text=json.dumps(meta, ensure_ascii=False)),
                ImageContent(type="image", data=b64, mime_type=mime),
            ]
        except HarnessError as exc:
            return [TextContent(type="text", text=json.dumps(exc.to_dict(), ensure_ascii=False))]

    @mcp.tool()
    def asset_update_notes(
        asset_id: str,
        extracted_notes: str,
        caption: str | None = None,
        tag: str | None = None,
        pin_to_memory: bool = False,
        project_id: str | None = None,
    ) -> str:
        """Persist extracted baseline numbers or caliber notes from a screenshot back to asset metadata & Project Memory."""
        return _safe_json(
            lambda: AssetManager(ws, ws.get_project(project_id)).update_asset_notes(
                asset_id=asset_id,
                extracted_notes=extracted_notes,
                caption=caption,
                tag=tag,
                pin_to_memory=pin_to_memory,
            )
        )

    @mcp.tool()
    def memory_read(project_id: str | None = None) -> str:
        """Read Tier-2 Project Memory (`MEMORY.md`, structured caliber ledger `calibers.json`, and pinned notes)."""
        return _safe_json(lambda: ProjectMemoryManager(ws, ws.get_project(project_id)).read_memory())

    @mcp.tool()
    def memory_upsert_caliber(
        metric: str,
        confirmed_formula: str = "",
        candidates: list[dict[str, Any]] | None = None,
        diff_summary: str = "",
        status: str = "draft",
        source_ref: str = "",
        project_id: str | None = None,
    ) -> str:
        """Create or update a metric entry in the structured Project Caliber Ledger (`calibers.json`) and refresh `MEMORY.md`."""
        return _safe_json(
            lambda: ProjectMemoryManager(ws, ws.get_project(project_id)).upsert_caliber(
                metric=metric,
                confirmed_formula=confirmed_formula,
                candidates=candidates,
                diff_summary=diff_summary,
                status=status,
                source_ref=source_ref,
            )
        )

    @mcp.tool()
    def memory_add_note(
        title: str, content: str, tags: list[str] | None = None, source_ref: str = "", project_id: str | None = None
    ) -> str:
        """Save a persistent Markdown note into `memory/notes/` and refresh `MEMORY.md`."""
        return _safe_json(
            lambda: ProjectMemoryManager(ws, ws.get_project(project_id)).add_note(
                title=title, content=content, tags=tags, source_ref=source_ref
            )
        )

    @mcp.tool()
    def memory_search(query: str, project_id: str | None = None) -> str:
        """Search across Project Memories, Caliber Ledgers, Explore Cards, and Global `shared/` knowledge."""
        return _safe_json(lambda: search_workspace_memory(ws, query, project_id=project_id))

    return mcp
