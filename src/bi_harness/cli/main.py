"""BI Harness Studio CLI (`bih`) — 100% unified with MCP Server and Local Web Studio."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Optional

import typer

from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.assets.manager import AssetManager
from bi_harness.audit.discover import discover_relationships
from bi_harness.audit.reconcile import reconcile_metrics
from bi_harness.context.manager import ContextManager
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import Workspace
from bi_harness.data.ingest import ingest_data, parse_null_strings_option
from bi_harness.doc.manager import DataDocManager
from bi_harness.explore.manager import ExploreManager
from bi_harness.export.exporter import export_page
from bi_harness.export.verifier import verify_exported_html_in_browser
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory
from bi_harness.page import changes, documents, external, models
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import get_block_schema, list_all_schemas
from bi_harness.sandbox.runner import run_python_sandbox
from bi_harness.skills.manager import SkillManager
from bi_harness.sources.manager import SourceManager
from bi_harness.views.manager import list_views, refresh_all_views, upsert_view

app = typer.Typer(name="bih", help="BI Harness Studio CLI", no_args_is_help=True)

project_app = typer.Typer(help="Manage isolated analysis projects")
data_app = typer.Typer(help="Ingest raw datasets into DuckDB and run single-table profiling")
view_app = typer.Typer(help="Create/update layered DuckDB views with contract auditing")
audit_app = typer.Typer(help="Blind relationship discovery and cross-table reconciliation")
py_app = typer.Typer(help="Run exploratory Python scripts in the controlled sandbox")
skill_app = typer.Typer(help="Progressive domain skill discovery, loading, and audit execution")
schema_app = typer.Typer(help="Read-only lookup for preset block JSON Schemas, themes, and templates")
page_app = typer.Typer(help="Inspect, initialize, and export declarative BI pages")
widget_app = typer.Typer(help="Upsert or incrementally patch widgets with schema validation")
insight_app = typer.Typer(help="Update narrative insight markdown slots")
context_app = typer.Typer(help="Read shared/INDEX.md and govern shared knowledge proposals")
gate_app = typer.Typer(help="Manage Phase 1 -> Phase 2 human confirmation gate")
patch_app = typer.Typer(help="Inspect or release a legacy Studio 2 patch lock", hidden=True)
source_app = typer.Typer(help="Explore-stage zero-table Excel/CSV sources & BI-stage table materialization")
explore_app = typer.Typer(help="Render zero-table inline charts, tables, and caliber diffs on Explore Feed")
asset_app = typer.Typer(help="Manage persistent multimodal project images (screenshots, caliber docs, style refs)")
memory_app = typer.Typer(help="Read/update Tier-2 Project Memory, Caliber Ledger, Notes, and cross-project search")
metric_tree_app = typer.Typer(help="Upsert and validate project metric_tree.json definitions")
doc_app = typer.Typer(help="Manage structured dataset documentation (`docs/*.json`) and export standalone HTML")

app.add_typer(project_app, name="project")
app.add_typer(source_app, name="source")
app.add_typer(explore_app, name="explore")
app.add_typer(asset_app, name="asset")
app.add_typer(memory_app, name="memory")
app.add_typer(data_app, name="data")
app.add_typer(view_app, name="view")
app.add_typer(audit_app, name="audit")
app.add_typer(py_app, name="py")
app.add_typer(skill_app, name="skill")
app.add_typer(schema_app, name="schema")
app.add_typer(page_app, name="page")
app.add_typer(widget_app, name="widget")
board_app = typer.Typer(help="BIHX documents and shared drafts")
app.add_typer(board_app, name="board")


@board_app.command("list")
def cmd_board_list(project: str = typer.Option(..., "--project", "-p")):
    _run_guarded(lambda: documents.listing(Workspace().get_project(project)))


@board_app.command("create")
def cmd_board_create(
    project: str = typer.Option(..., "--project", "-p"),
    title: str = "未命名看板",
    dataset: Optional[list[str]] = typer.Option(None, "--dataset", help="Copy explicitly named legacy relations"),
    legacy: bool = typer.Option(False, "--legacy", help="Copy the old page and selected view definitions"),
):
    ws = Workspace()
    _run_guarded(lambda: documents.create_draft(ws, ws.get_project(project), title, dataset or [], legacy=legacy))


@board_app.command("model")
def cmd_board_model(document_id: str, project: str = typer.Option(..., "--project", "-p")):
    """Inspect the document's datasets, view definitions, dependencies and revision."""
    _run_guarded(lambda: models.describe(models.scope(Workspace(), project, document_id)))


@board_app.command("open")
def cmd_board_open(file: Path, project: str = typer.Option(..., "--project", "-p")):
    ws = Workspace()
    _run_guarded(lambda: documents.open_file(ws, file, ws.get_project(project)))


@board_app.command("save")
def cmd_board_save(
    document_id: str,
    revision: str,
    project: str = typer.Option(..., "--project", "-p"),
    path: Optional[str] = None,
    dataset: Optional[list[str]] = typer.Option(None, "--dataset", help="Repeat to select packaged datasets"),
):
    ws = Workspace()
    _run_guarded(
        lambda: documents.save(ws, documents.document(ws.get_project(project), document_id), path, revision, dataset)
    )


@board_app.command("external")
def cmd_board_external(
    document_id: str,
    project: str = typer.Option(..., "--project", "-p"),
    inspect: Optional[str] = None,
    pack: Optional[str] = None,
    source_id: Optional[list[str]] = typer.Option(None, "--source-id"),
    relink: Optional[str] = None,
    directory: Optional[str] = None,
    refresh: bool = False,
    revision: Optional[str] = None,
):
    """List, inspect, relink, refresh or pack external data (reference, snapshot, file)."""

    def run():
        ws = Workspace()
        d = documents.document(ws.get_project(project), document_id)
        if inspect:
            return external.inspect_source(ws, d, inspect)
        if pack:
            return external.pack(ws, d, pack, source_id, revision)
        if refresh:
            return external.refresh(ws, d, source_id, revision)
        if relink or directory:
            sid = source_id[0] if source_id and len(source_id) == 1 else None
            return external.relink(ws, d, source_id=sid, path=relink, directory=directory, revision=revision)
        return external.status(ws, d)

    _run_guarded(run)


@board_app.command("refresh")
def cmd_board_refresh(document_id: str, project: str = typer.Option(..., "--project", "-p")):
    """Refresh linked sources and rebuild views without overwriting the BIHX file."""
    _run_guarded(lambda: documents.refresh(documents.document(Workspace().get_project(project), document_id)))


app.add_typer(insight_app, name="insight")
app.add_typer(metric_tree_app, name="metric-tree")
app.add_typer(doc_app, name="doc")
app.add_typer(context_app, name="context")
app.add_typer(gate_app, name="gate")
app.add_typer(patch_app, name="patch")


def _emit(data: Any) -> None:
    typer.echo(json.dumps(data, ensure_ascii=False, indent=2, default=str))


def _run_guarded(fn):
    try:
        res = fn()
        _emit(res)
    except HarnessError as exc:
        _emit(exc.to_dict())
        raise typer.Exit(code=1)
    except Exception as exc:
        _emit({"error": True, "code": "UNEXPECTED_ERROR", "message": str(exc)})
        raise typer.Exit(code=1)


# --- project ---
@project_app.command("init")
def cmd_project_init(
    project_id: str = typer.Argument(..., help="Unique project slug"),
    title: Optional[str] = typer.Option(None, "--title", help="Display title"),
    description: str = typer.Option("", "--description", help="Short project description"),
):
    ws = Workspace()
    _run_guarded(
        lambda: {
            "status": "ok",
            "project_id": ws.init_project(project_id, title=title, description=description).project_id,
            "workspace": str(ws.root),
        }
    )


@project_app.command("list")
def cmd_project_list():
    ws = Workspace()
    _run_guarded(lambda: {"projects": ws.discover_projects()})


@project_app.command("use")
def cmd_project_use(project_id: str = typer.Argument(...)):
    ws = Workspace()

    def _do():
        ws.set_active_project(project_id)
        return {"status": "ok", "active_project": project_id}

    _run_guarded(_do)


# --- data ---
@data_app.command("ingest")
def cmd_data_ingest(
    source: str = typer.Argument(..., help="Path to CSV/Parquet/JSON/XLSX, or DuckDB/SQLite for BIHX documents"),
    table: str = typer.Option(..., "--table", help="Target table name"),
    sheet: Optional[str] = typer.Option(None, "--sheet", help="Worksheet name for Excel files"),
    source_table: Optional[str] = typer.Option(None, "--source-table", help="DuckDB / SQLite table or view"),
    source_schema: Optional[str] = typer.Option(None, "--source-schema", help="DuckDB schema"),
    null_strings: Optional[str] = typer.Option(
        None,
        "--null-strings",
        help='Comma-separated null sentinel tokens (default: "", literal "", \\N, \\\\N; pass "none" to disable)',
    ),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
    mode: str = "replace",
    revision: Optional[str] = None,
):
    ws = Workspace()
    parsed_nulls = parse_null_strings_option(null_strings)
    if document_id:
        return _run_guarded(
            lambda: models.ingest(
                ws,
                models.scope(ws, project, document_id),
                source,
                table,
                sheet,
                mode,
                revision,
                null_strings=parsed_nulls,
                source_table=source_table,
                source_schema=source_schema,
            )
        )
    _run_guarded(
        lambda: ingest_data(
            ws,
            models.scope(ws, project, document_id),
            source=source,
            table_name=table,
            sheet_name=sheet,
            null_strings=parsed_nulls,
        )
    )


# --- view ---
@view_app.command("upsert")
def cmd_view_upsert(
    view_name: str = typer.Argument(..., help="View name (e.g. stg_*, int_*, mart_*)"),
    sql_file: Path = typer.Option(
        ..., "--sql-file", help="Path to SQL file with optional @grain/@parent/@conserve headers"
    ),
    strict: bool = typer.Option(False, "--strict", help="Rollback and fail on contract violations"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
    revision: Optional[str] = None,
):
    ws = Workspace()
    if document_id:
        return _run_guarded(
            lambda: models.upsert(
                ws, models.scope(ws, project, document_id), view_name, sql_file.read_text("utf8"), strict, revision
            )
        )
    _run_guarded(
        lambda: upsert_view(
            ws, models.scope(ws, project, document_id), view_name=view_name, sql_file=str(sql_file), strict=strict
        )
    )


@view_app.command("list")
def cmd_view_list(project: Optional[str] = typer.Option(None, "--project", "-p"), document_id: Optional[str] = None):
    ws = Workspace()
    _run_guarded(lambda: {"views": list_views(models.scope(ws, project, document_id))})


@view_app.command("refresh-all")
def cmd_view_refresh_all(
    strict: bool = typer.Option(False, "--strict", help="Rollback and fail on contract violations"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    """Topologically sort all views/*.sql by dependencies and re-materialize/recreate in order."""
    ws = Workspace()
    _run_guarded(lambda: refresh_all_views(ws, models.scope(ws, project, document_id), strict=strict))


# --- audit ---
@audit_app.command("discover")
def cmd_audit_discover(
    tables: Optional[str] = typer.Option(None, "--tables", help="Comma-separated list of tables"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = typer.Option(None, "--document-id", help="BIHX document to audit"),
):
    ws = Workspace()
    tbl_list = [t.strip() for t in tables.split(",") if t.strip()] if tables else None
    _run_guarded(lambda: discover_relationships(ws, models.scope(ws, project, document_id), tables=tbl_list))


@audit_app.command("reconcile")
def cmd_audit_reconcile(
    left: str = typer.Option(..., "--left", help="Left table or view"),
    right: str = typer.Option(..., "--right", help="Right table or view"),
    key: str = typer.Option(
        ..., "--key", help="Join key column(s) in left relation (comma-separated for composite keys)"
    ),
    metric: str = typer.Option(..., "--metric", help="Metric column in left relation"),
    right_key: Optional[str] = typer.Option(
        None, "--right-key", help="Join key column(s) in right relation (comma-separated if composite)"
    ),
    right_metric: Optional[str] = typer.Option(
        None, "--right-metric", help="Metric column in right relation if named differently"
    ),
    dims: Optional[str] = typer.Option(None, "--dims", help="Comma-separated dimensions for Top diff slices"),
    key_norm: str = typer.Option(
        "normalize_strip_prefix", "--key-norm", help="exact|trim_upper|normalize_strip_prefix"
    ),
    ignore_zero_diff: bool = typer.Option(
        False,
        "--ignore-zero-diff",
        help="Treat unmatched/orphan keys with |diff_amount| < 0.01 as matched (exclude from diffs)",
    ),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = typer.Option(None, "--document-id", help="BIHX document to audit"),
):
    ws = Workspace()
    dim_list = [d.strip() for d in dims.split(",") if d.strip()] if dims else None
    _run_guarded(
        lambda: reconcile_metrics(
            ws,
            models.scope(ws, project, document_id),
            left_relation=left,
            right_relation=right,
            key=key,
            metric=metric,
            right_key=right_key,
            right_metric=right_metric,
            dims=dim_list,
            key_norm=key_norm,
            ignore_zero_diff=ignore_zero_diff,
        )
    )


# --- py ---
@py_app.command("run")
def cmd_py_run(
    script: Path = typer.Argument(..., help="Python script path"),
    hypothesis: str = typer.Option(..., "--hypothesis", help="Explicit verification hypothesis"),
    timeout: int = typer.Option(60, "--timeout", help="Timeout seconds"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(
        lambda: run_python_sandbox(
            ws, ws.get_project(project), script_path=str(script), hypothesis=hypothesis, timeout_sec=timeout
        )
    )


# --- skill ---
@skill_app.command("list")
def cmd_skill_list():
    ws = Workspace()
    _run_guarded(lambda: {"skills": SkillManager(ws).list_skills()})


@skill_app.command("load")
def cmd_skill_load(skill_name: str = typer.Argument(...)):
    ws = Workspace()
    _run_guarded(lambda: SkillManager(ws).load_skill(skill_name))


@skill_app.command("run")
def cmd_skill_run(
    command: str = typer.Argument(..., help="<skill_name>:<audit_cmd>"),
    args_json: str = typer.Option("{}", "--args", help="JSON object of audit arguments"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    parsed_args = json.loads(args_json)
    _run_guarded(lambda: SkillManager(ws).run_skill_audit(ws.get_project(project), command=command, args=parsed_args))


# --- schema ---
@schema_app.command("list")
def cmd_schema_list():
    _run_guarded(list_all_schemas)


@schema_app.command("block")
def cmd_schema_block(block_type: str = typer.Argument(...)):
    _run_guarded(lambda: get_block_schema(block_type))


# --- page ---
@page_app.command("inspect")
def cmd_page_inspect(project: Optional[str] = typer.Option(None, "--project", "-p"), document_id: Optional[str] = None):
    ws = Workspace()
    _run_guarded(lambda: PageManager(ws, models.scope(ws, project, document_id)).inspect_page())


@page_app.command("init")
def cmd_page_init(
    template: str = typer.Option(..., "--template", help="explore|reconcile|monitor|deepdive"),
    theme: str = typer.Option("exec_brief", "--theme", help="exec_brief|ops_monitor|dark_cockpit|audit_sheet"),
    title: Optional[str] = typer.Option(None, "--title"),
    subtitle: Optional[str] = typer.Option(None, "--subtitle"),
    org_badge: str = typer.Option("BI HARNESS · STUDIO", "--org-badge"),
    data_date: Optional[str] = typer.Option(None, "--data-date"),
    data_range: Optional[str] = typer.Option(None, "--data-range"),
    caliber_note: Optional[str] = typer.Option(None, "--caliber-note"),
    filters_file: Optional[Path] = typer.Option(None, "--filters-file", help="JSON array of global filter definitions"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()
    gf = json.loads(filters_file.read_text(encoding="utf-8")) if filters_file else None
    _run_guarded(
        lambda: PageManager(ws, models.scope(ws, project, document_id)).init_page(
            template=template,
            theme=theme,
            title=title,
            subtitle=subtitle,
            org_badge=org_badge,
            data_date=data_date,
            data_range=data_range,
            caliber_note=caliber_note,
            global_filters=gf,
        )
    )


@page_app.command("set-meta")
def cmd_page_set_meta(
    title: Optional[str] = typer.Option(None, "--title"),
    subtitle: Optional[str] = typer.Option(None, "--subtitle"),
    org_badge: Optional[str] = typer.Option(None, "--org-badge"),
    data_date: Optional[str] = typer.Option(
        None, "--data-date", help="Project data date (YYYY-MM-DD), synced to page.json & state.json"
    ),
    data_range: Optional[str] = typer.Option(None, "--data-range"),
    caliber_note: Optional[str] = typer.Option(None, "--caliber-note"),
    section_meta_file: Optional[Path] = typer.Option(None, "--section-meta-file", help="JSON object of section_meta"),
    nav_groups_file: Optional[Path] = typer.Option(None, "--nav-groups-file", help="JSON array of nav_groups"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()
    sm = json.loads(section_meta_file.read_text(encoding="utf-8")) if section_meta_file else None
    ng = json.loads(nav_groups_file.read_text(encoding="utf-8")) if nav_groups_file else None
    _run_guarded(
        lambda: PageManager(ws, models.scope(ws, project, document_id)).set_meta(
            title=title,
            subtitle=subtitle,
            org_badge=org_badge,
            data_date=data_date,
            data_range=data_range,
            caliber_note=caliber_note,
            section_meta=sm,
            nav_groups=ng,
        )
    )


@page_app.command("set-filters")
def cmd_page_set_filters(
    filters_file: Optional[Path] = typer.Option(
        None, "--filters-file", "--file", help="JSON array of global filter specs"
    ),
    filters: Optional[str] = typer.Option(None, "--filters", help="Inline JSON array of global filter specs"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()

    def _do():
        if filters_file:
            raw = json.loads(filters_file.read_text(encoding="utf-8"))
        elif filters:
            raw = json.loads(filters)
        else:
            raise HarnessError("Either --filters-file or --filters must be provided.")
        return PageManager(ws, models.scope(ws, project, document_id)).set_global_filters(raw)

    _run_guarded(_do)


@page_app.command("set-controls")
def cmd_page_set_controls(
    section: Optional[str] = typer.Option(
        None, "--section", help="Target section code (omit to replace entire section_controls map)"
    ),
    file: Optional[Path] = typer.Option(
        None, "--file", help="JSON file containing controls list (with --section) or full map"
    ),
    controls: Optional[str] = typer.Option(None, "--controls", help="Inline JSON controls list or map"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()

    def _do():
        if file:
            raw = json.loads(file.read_text(encoding="utf-8"))
        elif controls:
            raw = json.loads(controls)
        else:
            raise HarnessError("Either --file or --controls must be provided.")
        return PageManager(ws, models.scope(ws, project, document_id)).set_section_controls(
            section=section, controls=raw
        )

    _run_guarded(_do)


@page_app.command("export")
def cmd_page_export(
    mode: str = typer.Option("snapshot", "--mode", help="snapshot|wasm"),
    with_lineage: bool = typer.Option(False, "--with-lineage", help="Embed lineage DAG in export"),
    wasm_runtime: str = typer.Option("inline", "--wasm-runtime", help="inline|cdn (for wasm mode)"),
    output: Optional[str] = typer.Option(None, "--output", "-o"),
    allow_pii: bool = typer.Option(False, "--allow-pii", help="Override PII guard if explicitly authorized"),
    max_mb: float = typer.Option(25.0, "--max-mb", help="Max pruned Parquet MB for wasm export"),
    verify_browser: bool = typer.Option(
        False,
        "--verify-browser",
        help="Run Headless Chrome smoke check (WASM ready, 0 console/NaN errors, filter interactivity)",
    ),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()

    def _do():
        res = export_page(
            ws,
            models.scope(ws, project, document_id),
            mode=mode,
            with_lineage=with_lineage,
            wasm_runtime=wasm_runtime,
            output_path=output,
            allow_pii=allow_pii,
            max_data_mb=max_mb,
        )
        if verify_browser:
            res["browser_verification"] = verify_exported_html_in_browser(
                Path(res["output_path"]),
                mode=mode,
            )
        return res

    _run_guarded(_do)


# --- widget ---
@widget_app.command("get")
def cmd_widget_get(
    widget_id: str = typer.Option(..., "--id"),
    document_id: Optional[str] = None,
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    """Read a widget and its current revision before patching."""
    ws = Workspace()

    def read():
        p = ws.get_project(project)
        return changes.get_widget(PageManager(ws, documents.document(p, document_id) if document_id else p), widget_id)

    _run_guarded(read)


@widget_app.command("upsert")
def cmd_widget_upsert(
    widget_id: str = typer.Option(..., "--id", help="Widget ID"),
    spec_file: Path = typer.Option(..., "--spec-file", help="Path to widget JSON spec"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
    revision: Optional[str] = None,
):
    ws = Workspace()

    def run():
        pm = PageManager(ws, models.scope(ws, project, document_id))
        if document_id:
            return changes.edit(
                pm,
                widget_id,
                json.loads(spec_file.read_text("utf8")),
                create=not revision,
                replace=True,
                revision=revision,
            )
        return pm.upsert_widget(widget_id=widget_id, spec_file=str(spec_file))

    _run_guarded(run)


@widget_app.command("patch")
def cmd_widget_patch(
    widget_id: str = typer.Option(..., "--id", help="Widget ID"),
    patch: str = typer.Option(..., "--patch", help="JSON merge patch object"),
    document_id: Optional[str] = None,
    revision: Optional[str] = None,
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()

    def apply():
        patch_obj = json.loads(patch)
        p = ws.get_project(project)
        if document_id:
            if not revision:
                raise HarnessError("请提供组件 --revision")
            p = documents.document(p, document_id)
        return changes.edit(PageManager(ws, p), widget_id, patch_obj, revision=revision)

    _run_guarded(apply)


@widget_app.command("tree")
def cmd_widget_tree(
    action: str = typer.Argument(..., help="move, copy, delete"),
    widget_id: str = typer.Option(..., "--id"),
    revision: str = typer.Option(..., "--revision"),
    subtree_revision: Optional[str] = None,
    parent_id: Optional[str] = None,
    index: Optional[int] = None,
    document_id: Optional[str] = None,
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    """Use the revision and subtree-revision from widget get. Index starts at zero."""
    ws = Workspace()
    _run_guarded(lambda: changes.tree_edit(
        PageManager(ws, models.scope(ws, project, document_id)), action, widget_id, revision,
        parent_id=parent_id, index=index, subtree_revision=subtree_revision,
    ))


@widget_app.command("delete")
def cmd_widget_delete(
    widget_id: str = typer.Option(..., "--id", help="Widget ID to delete"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: PageManager(ws, ws.get_project(project)).delete_widget(widget_id=widget_id))


@widget_app.command("reorder")
def cmd_widget_reorder(
    order: str = typer.Option(..., "--order", help="Comma-separated widget IDs in desired display order"),
    section: Optional[str] = typer.Option(None, "--section", help="Optional section code to restrict reorder scope"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    ids = [x.strip() for x in order.split(",") if x.strip()]
    _run_guarded(lambda: PageManager(ws, ws.get_project(project)).reorder_widgets(order=ids, section=section))


# --- metric-tree ---
@metric_tree_app.command("upsert")
def cmd_metric_tree_upsert(
    file: Path = typer.Option(..., "--file", help="Path to full metric_tree.json or single metric entry JSON"),
    metric_id: Optional[str] = typer.Option(None, "--id", help="Optional metric ID to upsert a single metric entry"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()

    def _do():
        payload = json.loads(file.read_text(encoding="utf-8"))
        return PageManager(ws, ws.get_project(project)).upsert_metric_tree(payload=payload, metric_id=metric_id)

    _run_guarded(_do)


# --- doc (Dataset Documentation) ---
@doc_app.command("list")
def cmd_doc_list(project: Optional[str] = typer.Option(None, "--project", "-p")):
    ws = Workspace()
    _run_guarded(lambda: {"docs": DataDocManager(ws, ws.get_project(project)).list_docs()})


@doc_app.command("inspect")
def cmd_doc_inspect(
    doc_id: str = typer.Argument(..., help="Dataset doc ID (usually table name)"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: DataDocManager(ws, ws.get_project(project)).inspect_doc(doc_id))


@doc_app.command("upsert")
def cmd_doc_upsert(
    file: Path = typer.Option(..., "--file", "-f", help="Path to DataDocSpec JSON file"),
    doc_id: Optional[str] = typer.Option(None, "--id", help="Optional override doc_id"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()

    def _do():
        payload = json.loads(file.read_text(encoding="utf-8"))
        return DataDocManager(ws, ws.get_project(project)).upsert_doc(payload=payload, doc_id=doc_id)

    _run_guarded(_do)


@doc_app.command("delete")
def cmd_doc_delete(
    doc_id: str = typer.Argument(..., help="Dataset doc ID to delete"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: DataDocManager(ws, ws.get_project(project)).delete_doc(doc_id))


@doc_app.command("export")
def cmd_doc_export(
    doc_id: str = typer.Argument(..., help="Dataset doc ID to export as standalone HTML"),
    output: Optional[str] = typer.Option(None, "--output", "-o", help="Optional output .html path"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: DataDocManager(ws, ws.get_project(project)).export_doc(doc_id, output_path=output))


@doc_app.command("export-all")
def cmd_doc_export_all(
    output_dir: Optional[str] = typer.Option(None, "--output-dir", "-o", help="Optional directory for HTML outputs"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: DataDocManager(ws, ws.get_project(project)).export_all_docs(output_dir=output_dir))


# --- insight ---
@insight_app.command("set")
def cmd_insight_set(
    slot: str = typer.Option(..., "--slot", help="Insight slot ID"),
    file: Path = typer.Option(..., "--file", help="Path to Markdown file"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: PageManager(ws, ws.get_project(project)).set_insight(slot_id=slot, md_file=str(file)))


# --- context ---
@context_app.command("index")
def cmd_context_index():
    ws = Workspace()
    _run_guarded(lambda: ContextManager(ws).read_index())


@context_app.command("propose")
def cmd_context_propose(
    prop_type: str = typer.Option(..., "--type", help="glossary|entity|relation|macro|trap|finding"),
    file: Path = typer.Option(..., "--file", help="Path to proposal markdown or SQL draft"),
    title: Optional[str] = typer.Option(None, "--title"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    pid = None
    try:
        pid = ws.resolve_project_id(project)
    except Exception:
        pass
    _run_guarded(
        lambda: ContextManager(ws).propose(proposal_type=prop_type, title=title, draft_file=str(file), project_id=pid)
    )


@context_app.command("list")
def cmd_context_list(status: Optional[str] = typer.Option(None, "--status")):
    ws = Workspace()
    _run_guarded(lambda: {"proposals": ContextManager(ws).list_proposals(status=status)})


@context_app.command("approve")
def cmd_context_approve(
    proposal_id: str = typer.Argument(...),
    reviewer: str = typer.Option("analyst", "--reviewer"),
):
    ws = Workspace()
    _run_guarded(lambda: ContextManager(ws).approve_proposal(proposal_id, reviewer=reviewer))


@context_app.command("reject")
def cmd_context_reject(
    proposal_id: str = typer.Argument(...),
    reason: str = typer.Option("", "--reason"),
):
    ws = Workspace()
    _run_guarded(lambda: ContextManager(ws).reject_proposal(proposal_id, reason=reason))


# --- gate ---
@gate_app.command("status")
def cmd_gate_status(project: Optional[str] = typer.Option(None, "--project", "-p")):
    ws = Workspace()

    def _do():
        p = ws.get_project(project)
        sm = StateManager(p)
        return {"state": sm.load_state(), "decisions": sm.get_decisions()}

    _run_guarded(_do)


@gate_app.command("request")
def cmd_gate_request(
    summary_file: Path = typer.Option(..., "--summary-file", help="Markdown file with Phase 1 findings & checklist"),
    decisions_file: Optional[Path] = typer.Option(
        None, "--decisions-file", help="JSON list of proposed decision options"
    ),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()

    def _do():
        p = ws.get_project(project)
        md = summary_file.read_text(encoding="utf-8")
        pd = json.loads(decisions_file.read_text(encoding="utf-8")) if decisions_file else []
        st = StateManager(p).request_gate(summary_markdown=md, proposed_decisions=pd)
        emit_event(ws, "gate_changed", {"project_id": p.project_id, "phase": st["phase"]})
        return {"status": "ok", "state": st}

    _run_guarded(_do)


@gate_app.command("approve")
def cmd_gate_approve(
    decisions: str = typer.Option("{}", "--decisions", help="JSON object of confirmed business caliber decisions"),
    skip: bool = typer.Option(False, "--skip", help="Explicitly skip manual confirmation and proceed with defaults"),
    approved_by: str = typer.Option("analyst", "--approved-by"),
    note: str = typer.Option("", "--note"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()

    def _do():
        p = ws.get_project(project)
        dec_obj = json.loads(decisions)
        res = StateManager(p).approve_gate(decisions=dec_obj, approved_by=approved_by, skipped=skip, note=note)
        emit_event(ws, "gate_changed", {"project_id": p.project_id, "phase": "phase_2_modeling"})
        return {"status": "ok", **res}

    _run_guarded(_do)


# --- patch ---
@patch_app.command("next")
def cmd_patch_next(project: Optional[str] = typer.Option(None, "--project", "-p")):
    ws = Workspace()
    _run_guarded(lambda: {"patch_lock": StateManager(ws.get_project(project)).get_patch_lock()})


@patch_app.command("release")
def cmd_patch_release(
    summary: str = typer.Option("", "--summary"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()

    def _do():
        p = ws.get_project(project)
        res = StateManager(p).release_patch_lock(summary=summary)
        emit_event(ws, "patch_lock_changed", {"project_id": p.project_id, "lock": None})
        return {"status": "ok", "released": res}

    _run_guarded(_do)


# --- source (Explore zero-table files -> BI materialize) ---
@source_app.command("add")
def cmd_source_add(
    path: str = typer.Argument(..., help="Local path to Excel/CSV/Parquet/JSON"),
    copy: bool = typer.Option(False, "--copy", help="Copy file into project sources/ (default: reference path)"),
    description: str = typer.Option("", "--description"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()
    _run_guarded(
        lambda: SourceManager(ws, models.scope(ws, project, document_id)).register_local_path(
            path=path, copy=copy, description=description
        )
    )


@source_app.command("list")
def cmd_source_list(project: Optional[str] = typer.Option(None, "--project", "-p"), document_id: Optional[str] = None):
    ws = Workspace()
    _run_guarded(lambda: {"sources": SourceManager(ws, models.scope(ws, project, document_id)).list_sources()})


@source_app.command("preview")
def cmd_source_preview(
    source_id: str = typer.Argument(...),
    sheet: Optional[str] = typer.Option(None, "--sheet"),
    limit: int = typer.Option(50, "--limit"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()
    _run_guarded(
        lambda: SourceManager(ws, models.scope(ws, project, document_id)).preview_source(
            source_id=source_id, sheet=sheet, limit=limit
        )
    )


@source_app.command("materialize")
def cmd_source_materialize(
    source_id: str = typer.Argument(..., help="Source ID to materialize"),
    table: Optional[str] = typer.Option(None, "--table", help="Target table name"),
    sheet: Optional[str] = typer.Option(None, "--sheet", help="Excel sheet name"),
    mode: str = typer.Option("replace", "--mode", help="replace|append"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
    document_id: Optional[str] = None,
):
    ws = Workspace()
    spec = {"source_id": source_id, "table_name": table, "sheet": sheet, "mode": mode}
    _run_guarded(lambda: SourceManager(ws, models.scope(ws, project, document_id)).materialize_sources([spec]))


# --- explore (Zero-table Explore Feed) ---
@explore_app.command("render")
def cmd_explore_render(
    kind: str = typer.Option(..., "--kind", help="table|chart|caliber_diff|note|image_ref"),
    title: str = typer.Option(..., "--title"),
    payload_file: Path = typer.Option(..., "--payload-file", help="JSON file for inline explore payload"),
    subtitle: str = typer.Option("", "--subtitle"),
    source_ref: str = typer.Option("", "--source-ref"),
    card_id: Optional[str] = typer.Option(None, "--id"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    payload = json.loads(payload_file.read_text(encoding="utf-8"))
    _run_guarded(
        lambda: ExploreManager(ws, ws.get_project(project)).render_card(
            kind=kind, title=title, payload=payload, subtitle=subtitle, source_ref=source_ref, card_id=card_id
        )
    )


@explore_app.command("list")
def cmd_explore_list(project: Optional[str] = typer.Option(None, "--project", "-p")):
    ws = Workspace()
    _run_guarded(lambda: {"cards": ExploreManager(ws, ws.get_project(project)).list_cards()})


@explore_app.command("pin")
def cmd_explore_pin(
    card_id: str = typer.Argument(...),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: ExploreManager(ws, ws.get_project(project)).pin_card_to_memory(card_id))


# --- asset (Persistent Multimodal Images) ---
@asset_app.command("add")
def cmd_asset_add(
    path: str = typer.Argument(..., help="Path to PNG/JPG/WebP/GIF screenshot"),
    tag: str = typer.Option("other", "--tag", help="legacy_board|caliber_doc|style_ref|schema_er|patch_ref|other"),
    caption: str = typer.Option("", "--caption"),
    notes: str = typer.Option("", "--notes"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(
        lambda: AssetManager(ws, ws.get_project(project)).add_image_from_path(
            source_path=path, tag=tag, caption=caption, extracted_notes=notes
        )
    )


@asset_app.command("list")
def cmd_asset_list(
    tag: Optional[str] = typer.Option(None, "--tag"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: {"assets": AssetManager(ws, ws.get_project(project)).list_assets(tag=tag)})


@asset_app.command("notes")
def cmd_asset_notes(
    asset_id: str = typer.Argument(...),
    notes: str = typer.Option(..., "--notes"),
    pin: bool = typer.Option(False, "--pin", help="Also pin extracted notes into Project Memory"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(
        lambda: AssetManager(ws, ws.get_project(project)).update_asset_notes(
            asset_id=asset_id, extracted_notes=notes, pin_to_memory=pin
        )
    )


# --- memory (Tier-2 Project Memory & Cross-Project Search) ---
@memory_app.command("read")
def cmd_memory_read(project: Optional[str] = typer.Option(None, "--project", "-p")):
    ws = Workspace()
    _run_guarded(lambda: ProjectMemoryManager(ws, ws.get_project(project)).read_memory())


@memory_app.command("caliber")
def cmd_memory_caliber(
    metric: str = typer.Option(..., "--metric"),
    formula: str = typer.Option("", "--formula"),
    diff: str = typer.Option("", "--diff"),
    status: str = typer.Option("draft", "--status", help="draft|confirmed|deprecated"),
    source_ref: str = typer.Option("", "--source-ref"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(
        lambda: ProjectMemoryManager(ws, ws.get_project(project)).upsert_caliber(
            metric=metric, confirmed_formula=formula, diff_summary=diff, status=status, source_ref=source_ref
        )
    )


@memory_app.command("note")
def cmd_memory_note(
    title: str = typer.Option(..., "--title"),
    content: str = typer.Option(..., "--content"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: ProjectMemoryManager(ws, ws.get_project(project)).add_note(title=title, content=content))


@memory_app.command("search")
def cmd_memory_search(
    query: str = typer.Argument(..., help="Search keywords across project memories and shared/"),
    project: Optional[str] = typer.Option(None, "--project", "-p"),
):
    ws = Workspace()
    _run_guarded(lambda: search_workspace_memory(ws, query, project_id=project))


# --- prompt / serve / mcp ---
@app.command("prompt")
def cmd_prompt(project: Optional[str] = typer.Option(None, "--project", "-p")):
    """Print the assembled live Agent System Prompt."""
    ws = Workspace()
    p = None
    try:
        p = ws.get_project(project)
    except Exception:
        pass
    typer.echo(build_system_prompt(ws, p))


@app.command("serve")
def cmd_serve(
    host: str = typer.Option("127.0.0.1", "--host"),
    port: int = typer.Option(8765, "--port", help="Port to bind (pass 0 for OS-assigned ephemeral port)"),
    directory: Optional[str] = typer.Option(None, "--dir", "-d", help="Open this folder or .bihx document on startup"),
    token_stdin: bool = typer.Option(False, "--token-stdin", help="Read sidecar auth token from stdin (for Tauri)"),
    sidecar: bool = typer.Option(False, "--sidecar", help="Emit single-line JSON readiness handshake to stdout"),
):
    """Launch the local BI Harness Studio GUI & live SSE server (also used as Tauri Sidecar)."""
    import socket

    import uvicorn

    from bi_harness.server.app import create_app

    auth_token = ""
    if token_stdin:
        auth_token = sys.stdin.readline().strip()

    ws = Workspace()
    opened_id = None
    if directory:
        target = Path(directory).expanduser().resolve()
        directory = str(target)
        if not (target.is_file() and target.suffix.lower() == ".bihx"):
            p = ws.open_folder(target, initialize=False, record_recent=True)
            opened_id = p.project_id

    from bi_harness.core.events import GLOBAL_EVENT_BUS

    GLOBAL_EVENT_BUS.local_server = True
    fastapi_app = create_app(ws, auth_token=auth_token or None, initial_folder=directory)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    sock.listen(128)
    actual_port = sock.getsockname()[1]

    try:
        ws.server_meta_file.write_text(
            json.dumps(
                {
                    "host": host,
                    "port": actual_port,
                    # The legacy HTTP relay is for standalone web sessions.
                    # Desktop processes consume the per-document change feed
                    # and preview intents directly, not an HTTP callback.
                    "notify_url": None if sidecar or auth_token else f"http://{host}:{actual_port}/api/internal/notify",
                    "opened_folder_id": opened_id,
                }
            ),
            encoding="utf-8",
        )
    except OSError:
        pass

    if sidecar or port == 0:
        handshake = {"ready": True, "host": host, "port": actual_port, "folder_id": opened_id}
        sys.stdout.write(json.dumps(handshake, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    if sidecar:
        # Parent-death watchdog: guarantees zero orphan sidecar processes even if Tauri is SIGTERM/SIGKILLed
        import os
        import threading
        import time

        orig_ppid = os.getppid()

        def _watch_parent() -> None:
            while True:
                time.sleep(0.25)
                cur_ppid = os.getppid()
                if cur_ppid == 1 or cur_ppid != orig_ppid:
                    os._exit(0)

        threading.Thread(target=_watch_parent, daemon=True).start()

    config = uvicorn.Config(
        fastapi_app,
        host=host,
        port=actual_port,
        log_level="warning" if sidecar else "info",
    )
    server = uvicorn.Server(config)
    server.run(sockets=[sock])


@app.command("mcp")
def cmd_mcp(
    transport: str = typer.Option("stdio", "--transport", help="stdio|streamable-http"),
):
    """Launch the BI Harness Studio MCP Server."""
    from bi_harness.mcp_server.server import create_mcp_server

    ws = Workspace()
    server = create_mcp_server(ws)
    server.run(transport=transport)  # type: ignore[arg-type]


if __name__ == "__main__":
    app()
