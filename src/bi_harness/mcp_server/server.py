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
from bi_harness.core.events import emit_event, request_document_preview
from bi_harness.core.global_config import load_global_settings
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.data.ingest import ingest_data
from bi_harness.doc.manager import DataDocManager
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page import changes, documents, external, models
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
    if not load_global_settings()["mcp_server"]:
        raise HarnessError("MCP Server 已关闭，请在设置中开启")
    mcp = MCPServer(
        "bi-harness-studio",
        instructions=(
            "Open existing .bihx dashboards inside BI Harness Studio with document_open, not by unzipping, "
            "hosting or opening index.html in a browser. Use project_list to select the project and document_create "
            "for new dashboards. Use the returned document_id with document_read and widget_get. "
            "Save only when explicitly requested."
        ),
    )
    from functools import wraps

    def exposed(fn):
        @wraps(fn)
        def checked(*a, **kw):
            if not load_global_settings()["mcp_server"]:
                raise HarnessError("MCP Server 已关闭")
            return fn(*a, **kw)

        return mcp.tool()(checked)

    @mcp.prompt()
    def bi_harness_system_prompt(project_id: str | None = None) -> str:
        """Return the BI Harness Studio Agent System Prompt with live runtime context."""
        if not load_global_settings()["mcp_server"]:
            raise HarnessError("MCP Server 已关闭")
        proj = ws.get_project(project_id) if project_id else None
        return build_system_prompt(ws, proj)

    @exposed
    def project_list() -> str:
        """List known projects, recent folders and standalone BIHX documents for explicit selection."""
        return _safe_json(lambda: {"projects": ws.discover_projects()})

    @exposed
    def project_init(project_id: str, title: str | None = None, description: str = "") -> str:
        """Initialize an isolated project directory in Phase 1 discovery mode."""

        def _run():
            p = ws.init_project(project_id, title=title, description=description)
            return {"status": "ok", "project_id": p.project_id, "root": str(p.root)}

        return _safe_json(_run)

    @exposed
    def data_ingest(
        source: str,
        table_name: str,
        project_id: str | None = None,
        sheet_name: str | None = None,
        document_id: str = "",
        mode: str = "replace",
        revision: str | None = None,
        source_table: str | None = None,
        source_schema: str | None = None,
    ) -> str:
        """Import a project-relative file into the selected document. Pass its current revision."""

        def run():
            p = models.scope(ws, project_id, document_id)
            src = DirectorySandbox(ws, p).resolve_safe_path(source)
            if p.document_id:
                return models.ingest(
                    ws,
                    p,
                    src,
                    table_name,
                    sheet_name,
                    mode,
                    revision,
                    source_table=source_table,
                    source_schema=source_schema,
                )
            return ingest_data(ws, p, source=str(src), table_name=table_name, sheet_name=sheet_name)

        return _safe_json(run)

    @exposed
    def view_upsert(
        view_name: str,
        sql_text: str | None = None,
        sql_file: str | None = None,
        strict: bool = False,
        project_id: str | None = None,
        document_id: str = "",
        revision: str | None = None,
    ) -> str:
        """Create/replace a document-local view with contract checks (@grain, @parent, @conserve)."""

        def run():
            p = models.scope(ws, project_id, document_id)
            safe_sql_file = str(DirectorySandbox(ws, p).resolve_safe_path(sql_file)) if sql_file else None
            if p.document_id:
                sql = DirectorySandbox(ws, p).resolve_safe_path(sql_file).read_text("utf8") if sql_file else sql_text
                return models.upsert(ws, p, view_name, sql, strict, revision)
            return upsert_view(ws, p, view_name=view_name, sql_text=sql_text, sql_file=safe_sql_file, strict=strict)

        return _safe_json(run)

    @exposed
    def view_list(project_id: str | None = None, document_id: str = "") -> str:
        """List saved DuckDB views and their contract metadata."""
        return _safe_json(lambda: {"views": list_views(models.scope(ws, project_id, document_id))})

    @exposed
    def audit_discover(
        tables: list[str] | None = None, project_id: str | None = None, document_id: str = ""
    ) -> str:
        """Run blind multi-table key collision (exact + dirty-key cleaned), cardinality, fan-out, orphan & interval overlap audit."""
        return _safe_json(lambda: discover_relationships(ws, models.scope(ws, project_id, document_id), tables=tables))

    @exposed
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
        document_id: str = "",
    ) -> str:
        """Reconcile metrics across two tables/views and return total diff, top slices, root causes, and sample keys."""
        return _safe_json(
            lambda: reconcile_metrics(
                ws,
                models.scope(ws, project_id, document_id),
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

    @exposed
    def py_run(script_path: str, hypothesis: str, project_id: str | None = None) -> str:
        """Execute an exploration script in the controlled Python sandbox (read-only main DB, rw scratch DB, stdout circuit breaker)."""

        def run():
            p = ws.get_project(project_id)
            safe_script = str(DirectorySandbox(ws, p).resolve_safe_path(script_path))
            return run_python_sandbox(ws, p, script_path=safe_script, hypothesis=hypothesis)

        return _safe_json(run)

    @exposed
    def skill_list() -> str:
        """List installed domain skills metadata index."""
        return _safe_json(lambda: {"skills": SkillManager(ws).list_skills()})

    @exposed
    def skill_load(skill_name: str) -> str:
        """Load complete SKILL.md methodology and macros for a domain skill."""
        return _safe_json(lambda: SkillManager(ws).load_skill(skill_name))

    @exposed
    def skill_run(command: str, args: dict[str, Any] | None = None, project_id: str | None = None) -> str:
        """Execute a deterministic domain skill audit `<skill_name>:<audit_cmd>`."""
        return _safe_json(
            lambda: SkillManager(ws).run_skill_audit(ws.get_project(project_id), command=command, args=args)
        )

    @exposed
    def schema_list() -> str:
        """List available themes, templates, and preset block types."""
        return _safe_json(list_all_schemas)

    @exposed
    def schema_block(block_type: str) -> str:
        """Read JSON Schema, global filter rules, and minimal example for a preset block type."""
        return _safe_json(lambda: get_block_schema(block_type))

    @exposed
    def page_inspect(project_id: str | None = None, document_id: str = "") -> str:
        """Inspect current page.json configuration, widgets, insights, phase, and active patch lock."""
        return _safe_json(lambda: PageManager(ws, models.scope(ws, project_id, document_id)).inspect_page())

    @exposed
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

    @exposed
    def document_list(project_id: str) -> str:
        return _safe_json(lambda: documents.listing(ws.get_project(project_id)))

    def preview(p, board, session_id, reveal):
        board["preview_requested"] = reveal and request_document_preview(
            ws, p.project_id, board["document_id"], session_id
        )
        return board

    @exposed
    def document_create(
        project_id: str,
        title: str,
        datasets: list[str] | None = None,
        widgets: list[dict[str, Any]] | None = None,
        legacy: bool = False,
        session_id: str | None = None,
        reveal: bool = True,
    ) -> str:
        """Create a draft and request a preview in an open Studio window for this project.

        Use datasets only for existing legacy tables, not filenames. Pass session_id to target
        a chat or reveal=false to create silently. preview_requested is not display confirmation.
        """

        def run():
            p = ws.get_project(project_id)
            draft = documents.create_draft(ws, p, title, datasets or [], widgets, legacy)
            return preview(p, draft, session_id, reveal)

        return _safe_json(run)

    @exposed
    def document_model(project_id: str, document_id: str) -> str:
        """Inspect document-local schemas, SQL, dependencies, lineage and revision."""
        return _safe_json(lambda: models.describe(documents.document(ws.get_project(project_id), document_id)))

    @exposed
    def document_open(project_id: str, path: str, session_id: str | None = None, reveal: bool = True) -> str:
        """Open an existing .bihx in BI Harness Studio, not a browser. Use a project or mounted path.

        Request a preview in one already open window of this project. Pass session_id to target an
        active chat, or reveal=false to import without switching. preview_requested is not a display
        confirmation; if Studio is closed, open the file in BI Harness Studio.
        """

        def run():
            p = ws.get_project(project_id)
            opened = documents.open_file(ws, DirectorySandbox(ws, p).resolve_safe_path(path), p)
            return preview(p, opened, session_id, reveal)

        return _safe_json(run)

    def manager(project_id, did):
        p = ws.get_project(project_id)
        return PageManager(ws, documents.document(p, did) if did else p)

    @exposed
    def widget_get(project_id: str, widget_id: str, document_id: str = "") -> str:
        return _safe_json(lambda: changes.get_widget(manager(project_id, document_id), widget_id))

    @exposed
    def widget_upsert(
        project_id: str, widget_id: str, spec: dict[str, Any], document_id: str = "", revision: str | None = None
    ) -> str:
        return _safe_json(
            lambda: changes.edit(
                manager(project_id, document_id), widget_id, spec, revision=revision, create=not revision, replace=True
            )
        )

    @exposed
    def widget_patch(
        project_id: str, widget_id: str, revision: str, patch: dict[str, Any], document_id: str = ""
    ) -> str:
        return _safe_json(lambda: changes.edit(manager(project_id, document_id), widget_id, patch, revision=revision))

    @exposed
    def widget_tree(
        project_id: str, action: str, widget_id: str, revision: str, document_id: str = "",
        parent_id: str | None = None, index: int | None = None, subtree_revision: str | None = None,
    ) -> str:
        """Move, copy or delete a subtree. Use widget_get's revision and subtree_revision. Index is zero-based."""
        return _safe_json(lambda: changes.tree_edit(
            manager(project_id, document_id), action, widget_id, revision,
            parent_id=parent_id, index=index, subtree_revision=subtree_revision,
        ))

    @exposed
    def document_read(project_id: str, document_id: str) -> str:
        """Read the draft and document revision required for document_save.

        The fixed hero_card is the dashboard heading, not a section_card. To change
        the page title or subtitle use its actual ID with widget_get and widget_patch.
        """

        def read():
            pm = manager(project_id, document_id)
            with changes.database(pm.project, write=True):
                return {**pm.inspect_page(), **documents.info(pm.project)}

        return _safe_json(read)

    @exposed
    def document_save(
        project_id: str, document_id: str, revision: str, path: str | None = None, datasets: list[str] | None = None
    ) -> str:
        def run():
            d = documents.document(ws.get_project(project_id), document_id)
            safe_path = DirectorySandbox(ws, d).resolve_safe_path(path) if path is not None else None
            return documents.save(ws, d, safe_path, revision, datasets)

        return _safe_json(run)

    @exposed
    def document_external(
        project_id: str,
        document_id: str,
        action: str = "status",
        path: str | None = None,
        tables: list[dict[str, Any]] | None = None,
        source_ids: list[str] | None = None,
        mode: str = "reference",
        revision: str | None = None,
    ) -> str:
        """External data: status, inspect, add, relink (one source), relink_directory, refresh or pack.
        Use inspect before add. Pack modes: reference, snapshot, file (includes entire file)."""

        def run():
            d = documents.document(ws.get_project(project_id), document_id)
            if action == "status":
                return external.status(ws, d)
            if action == "pack":
                return external.pack(ws, d, mode, source_ids, revision)
            if action == "refresh":
                return external.refresh(ws, d, source_ids, revision)
            source = DirectorySandbox(ws, d).resolve_safe_path(path or "", allow_root=action == "relink_directory")
            if action == "inspect":
                return external.inspect_source(ws, d, source)
            if action == "add":
                return external.add(ws, d, source, tables, revision)
            if action == "relink_directory":
                return external.relink(ws, d, directory=source, revision=revision)
            if action == "relink" and source_ids and len(source_ids) == 1:
                return external.relink(ws, d, source_id=source_ids[0], path=source, revision=revision)
            raise HarnessError("未知操作，单文件重连请指定一个 source_id")

        def result():
            status = run()
            for item in status.get("sources", []):
                item.pop("path", None)
            return status

        return _safe_json(result)

    @exposed
    def document_refresh(project_id: str, document_id: str, revision: str | None = None) -> str:
        return _safe_json(
            lambda: documents.refresh(documents.document(ws.get_project(project_id), document_id), revision)
        )

    @exposed
    def insight_set(slot_id: str, markdown: str, project_id: str | None = None, document_id: str = "") -> str:
        """Update markdown content in a named insight slot."""
        return _safe_json(
            lambda: PageManager(ws, models.scope(ws, project_id, document_id)).set_insight(
                slot_id=slot_id, markdown=markdown
            )
        )

    @exposed
    def page_export(
        mode: str = "snapshot",
        with_lineage: bool = False,
        wasm_runtime: str = "inline",
        project_id: str | None = None,
        document_id: str = "",
    ) -> str:
        """Export page to standalone offline HTML (`snapshot` or `wasm` with column pruning & PII guard)."""
        return _safe_json(
            lambda: export_page(
                ws,
                models.scope(ws, project_id, document_id),
                mode=mode,
                with_lineage=with_lineage,
                wasm_runtime=wasm_runtime,
            )
        )

    @exposed
    def doc_list(project_id: str | None = None) -> str:
        """List all structured dataset documentation contracts (`docs/*.json`) in the project."""
        return _safe_json(lambda: {"docs": DataDocManager(ws, ws.get_project(project_id)).list_docs()})

    @exposed
    def doc_inspect(doc_id: str, project_id: str | None = None) -> str:
        """Inspect a dataset documentation contract by doc_id."""
        return _safe_json(lambda: DataDocManager(ws, ws.get_project(project_id)).inspect_doc(doc_id))

    @exposed
    def doc_upsert(spec: dict[str, Any], doc_id: str | None = None, project_id: str | None = None) -> str:
        """Validate and upsert a structured 8-section dataset documentation contract (`DataDocSpec`)."""
        return _safe_json(
            lambda: DataDocManager(ws, ws.get_project(project_id)).upsert_doc(payload=spec, doc_id=doc_id)
        )

    @exposed
    def doc_export(doc_id: str, output_path: str | None = None, project_id: str | None = None) -> str:
        """Export a dataset documentation contract to a standalone 8-section interactive HTML file."""

        def run():
            p = ws.get_project(project_id)
            safe_out = str(DirectorySandbox(ws, p).resolve_safe_path(output_path)) if output_path else None
            return DataDocManager(ws, p).export_doc(doc_id, output_path=safe_out)

        return _safe_json(run)

    @exposed
    def doc_export_all(output_dir: str | None = None, project_id: str | None = None) -> str:
        """Export all dataset documentation contracts in the project to standalone HTML files."""

        def run():
            p = ws.get_project(project_id)
            safe_dir = str(DirectorySandbox(ws, p).resolve_safe_path(output_dir, allow_root=True)) if output_dir else None
            return DataDocManager(ws, p).export_all_docs(output_dir=safe_dir)

        return _safe_json(run)

    @exposed
    def context_index() -> str:
        """Read read-only shared/INDEX.md summary."""
        return _safe_json(lambda: ContextManager(ws).read_index())

    @exposed
    def context_propose(proposal_type: str, title: str, content: str, project_id: str | None = None) -> str:
        """Submit a shared knowledge proposal (`glossary|entity|relation|macro|trap|finding`) for human approval."""
        return _safe_json(
            lambda: ContextManager(ws).propose(
                proposal_type=proposal_type, title=title, content=content, project_id=project_id
            )
        )

    @exposed
    def gate_status(project_id: str | None = None) -> str:
        """Return current project Phase (phase_1_discovery / phase_1_gate_pending / phase_2_modeling) and decisions."""

        def _run():
            p = ws.get_project(project_id)
            sm = StateManager(p)
            return {"state": sm.load_state(), "decisions": sm.get_decisions()}

        return _safe_json(_run)

    @exposed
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

    @exposed
    def source_add(
        path: str, copy: bool = False, description: str = "", project_id: str | None = None, document_id: str = ""
    ) -> str:
        """Register an Excel/CSV/Parquet/JSON file for zero-table Explore (by reference or copied into sources/)."""

        def run():
            p = models.scope(ws, project_id, document_id)
            safe_path = str(DirectorySandbox(ws, p).resolve_safe_path(path))
            return SourceManager(ws, p).register_local_path(path=safe_path, copy=copy, description=description)

        return _safe_json(run)

    @exposed
    def source_list(project_id: str | None = None, document_id: str = "") -> str:
        """List raw Explore sources, Excel sheet names, and BI materialization status."""
        return _safe_json(
            lambda: {"sources": SourceManager(ws, models.scope(ws, project_id, document_id)).list_sources()}
        )

    @exposed
    def source_preview(
        source_id: str,
        sheet: str | None = None,
        limit: int = 80,
        offset: int = 0,
        project_id: str | None = None,
        document_id: str = "",
    ) -> str:
        """Zero-table on-the-fly preview of any Excel sheet or CSV/Parquet/JSON file with quick column health badges."""
        return _safe_json(
            lambda: SourceManager(ws, models.scope(ws, project_id, document_id)).preview_source(
                source_id=source_id, sheet=sheet, limit=limit, offset=offset
            )
        )

    @exposed
    def source_materialize(specs: list[dict[str, Any]], project_id: str | None = None, document_id: str = "") -> str:
        """BI stage: truly create/refresh physical DuckDB tables from selected sources/sheets."""
        return _safe_json(
            lambda: SourceManager(ws, models.scope(ws, project_id, document_id)).materialize_sources(specs)
        )

    @exposed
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

    @exposed
    def explore_list(project_id: str | None = None) -> str:
        """List all Explore Feed cards in the project."""
        return _safe_json(lambda: {"cards": ExploreManager(ws, ws.get_project(project_id)).list_cards()})

    @exposed
    def explore_pin(card_id: str, project_id: str | None = None) -> str:
        """Pin an Explore card (e.g. caliber_diff or finding) into Tier-2 Project Memory."""
        return _safe_json(lambda: ExploreManager(ws, ws.get_project(project_id)).pin_card_to_memory(card_id))

    @exposed
    def asset_list(tag: str | None = None, project_id: str | None = None) -> str:
        """List persistent image assets (screenshots, legacy boards, caliber docs, style refs) with local paths."""
        return _safe_json(lambda: {"assets": AssetManager(ws, ws.get_project(project_id)).list_assets(tag=tag)})

    @exposed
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

    @exposed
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

    @exposed
    def memory_read(project_id: str | None = None) -> str:
        """Read Tier-2 Project Memory (`MEMORY.md`, structured caliber ledger `calibers.json`, and pinned notes)."""
        return _safe_json(lambda: ProjectMemoryManager(ws, ws.get_project(project_id)).read_memory())

    @exposed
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

    @exposed
    def memory_add_note(
        title: str, content: str, tags: list[str] | None = None, source_ref: str = "", project_id: str | None = None
    ) -> str:
        """Save a persistent Markdown note into `memory/notes/` and refresh `MEMORY.md`."""
        return _safe_json(
            lambda: ProjectMemoryManager(ws, ws.get_project(project_id)).add_note(
                title=title, content=content, tags=tags, source_ref=source_ref
            )
        )

    @exposed
    def memory_search(query: str, project_id: str | None = None) -> str:
        """Search across Project Memories, Caliber Ledgers, Explore Cards, and Global `shared/` knowledge."""
        return _safe_json(lambda: search_workspace_memory(ws, query, project_id=project_id))

    return mcp
