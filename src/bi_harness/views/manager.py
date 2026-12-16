"""DuckDB view upsert with SQL contract headers, macro loading, lineage extraction, and conservation audit."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import sqlglot
from sqlglot import exp

from bi_harness.core.errors import ContractViolationError, HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.macros import expand_date_macros, resolve_project_data_date
from bi_harness.core.state import StateManager
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import (
    get_relation_schema,
    list_relations,
    load_all_macros,
    open_project_db,
    quote_ident,
    to_json_safe,
    validate_ident,
)
from bi_harness.query.compiler import _validate_safe_expr

HEADER_RE = re.compile(r"^\s*--\s*@([a-zA-Z_]+)\s*:\s*(.+?)\s*$")
CONSERVE_TOLERANCE_DEFAULT = 0.001  # 0.1% relative delta triggers warning/strict failure


@dataclass
class ViewContract:
    grain: list[str] = field(default_factory=list)
    parent: str | None = None
    conserve: list[str] = field(default_factory=list)
    description: str = ""
    materialized: bool = False


def parse_view_contract(sql_text: str) -> ViewContract:
    """Parse optional top-of-file `-- @grain:`, `-- @parent:`, `-- @conserve:`, `-- @description:`, `-- @materialized:` headers."""
    contract = ViewContract()
    for line in sql_text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if not stripped.startswith("--"):
            break
        m = HEADER_RE.match(line)
        if not m:
            continue
        tag = m.group(1).lower()
        val = m.group(2).strip()
        if tag == "grain":
            contract.grain = [c.strip() for c in val.split(",") if c.strip()]
        elif tag == "parent":
            contract.parent = val
        elif tag == "conserve":
            contract.conserve.extend([c.strip() for c in val.split(";") if c.strip()])
        elif tag == "description":
            contract.description = val
        elif tag == "materialized":
            contract.materialized = val.lower() in ("true", "1", "yes", "table")
    return contract


def extract_sql_dependencies(sql_text: str) -> tuple[list[str], list[str]]:
    """Validate read-only single SELECT/WITH query and return (referenced_tables, scratch_refs)."""
    cleaned = sql_text.strip().rstrip(";").strip()
    if not cleaned:
        raise ContractViolationError("View SQL cannot be empty.")

    try:
        parsed = sqlglot.parse(cleaned, read="duckdb")
    except Exception as exc:
        raise ContractViolationError(f"Invalid DuckDB SQL syntax: {exc}") from exc

    statements = [s for s in parsed if s is not None]
    if len(statements) != 1:
        raise ContractViolationError("View SQL must contain exactly one SELECT/WITH statement.")

    stmt = statements[0]
    if not isinstance(stmt, (exp.Select, exp.Union, exp.Subquery)):
        raise ContractViolationError(
            f"View SQL must be a read-only SELECT query (got {type(stmt).__name__})."
        )

    cte_names = {cte.alias_or_name.lower() for cte in stmt.find_all(exp.CTE) if cte.alias_or_name}
    referenced: list[str] = []
    scratch_refs: list[str] = []

    for tbl in stmt.find_all(exp.Table):
        tname = tbl.name
        if not tname:
            continue
        db_part = (tbl.db or "").lower()
        cat_part = (tbl.catalog or "").lower()
        if not db_part and not cat_part and tname.lower() in cte_names:
            continue
        full_name = f"{db_part}.{tname}" if db_part else tname
        if db_part == "scratch" or cat_part == "scratch":
            scratch_refs.append(full_name)
        if full_name not in referenced:
            referenced.append(full_name)

    return referenced, scratch_refs


def _update_lineage_for_view(
    project: ProjectPaths,
    view_name: str,
    upstream_tables: list[str],
    contract: ViewContract,
    row_count: int,
    fan_out_ratio: float | None,
) -> None:
    if project.lineage_path.exists():
        lineage = json.loads(project.lineage_path.read_text(encoding="utf-8"))
    else:
        lineage = {"nodes": [], "edges": []}

    layer = "view"
    low = view_name.lower()
    if low.startswith("stg_"):
        layer = "stg_view"
    elif low.startswith("int_"):
        layer = "int_view"
    elif low.startswith("mart_"):
        layer = "mart_view"

    nodes = [n for n in lineage.get("nodes", []) if n.get("id") != view_name]
    nodes.append(
        {
            "id": view_name,
            "label": view_name,
            "kind": layer,
            "row_count": row_count,
            "grain": contract.grain,
            "description": contract.description,
            "sql_file": f"views/{view_name}.sql",
            "updated_at": utc_now_iso(),
        }
    )

    # Replace previous derivation edges targeting this view, keep discovery edges intact
    edges = [
        e
        for e in lineage.get("edges", [])
        if not (e.get("target") == view_name and e.get("kind") == "derivation")
    ]
    for up in upstream_tables:
        edges.append(
            {
                "id": f"derive:{up}->{view_name}",
                "source": up,
                "target": view_name,
                "kind": "derivation",
                "label": f"fan-out {fan_out_ratio:.2f}x" if (fan_out_ratio is not None and up == contract.parent) else "SQL view",
            }
        )

    lineage["nodes"] = nodes
    lineage["edges"] = edges
    lineage["updated_at"] = utc_now_iso()
    project.lineage_path.write_text(json.dumps(lineage, ensure_ascii=False, indent=2), encoding="utf-8")


def upsert_view(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    view_name: str,
    sql_text: str | None = None,
    sql_file: str | None = None,
    strict: bool = False,
) -> dict[str, Any]:
    """Create or replace a layered DuckDB view with contract validation & audit summary."""
    validate_ident(view_name, "view name")
    state_mgr = StateManager(project)
    if not project.document_id and not project.model_stage:
        state_mgr.enforce_view_layer_allowed(view_name)
    state_mgr.enforce_patch_scope_for_view(view_name)

    if sql_file:
        fp = Path(sql_file).expanduser()
        if not fp.is_absolute():
            fp = fp.resolve() if fp.exists() else (workspace.root / fp).resolve()
        if not fp.exists():
            raise NotFoundError(f"SQL file '{sql_file}' not found.")
        raw_sql = fp.read_text(encoding="utf-8")
    elif sql_text is not None:
        raw_sql = sql_text
    else:
        raise HarnessError("Either sql_file or sql_text must be provided.")

    if project.document_id:
        from bi_harness.page import models
        return models.upsert(workspace, project, view_name, raw_sql, strict=strict)
    effective_data_date = resolve_project_data_date(project)
    expanded_sql = expand_date_macros(raw_sql, effective_data_date)

    contract = parse_view_contract(raw_sql)
    upstream_tables, scratch_refs = extract_sql_dependencies(expanded_sql)

    if view_name.lower().startswith("mart_") and scratch_refs:
        raise ContractViolationError(
            f"Presentation view '{view_name}' cannot depend on sandbox scratch tables: {scratch_refs}. "
            "Formal mart_* views must derive cleanly from raw tables, stg_*/int_* views, and SQL macros.",
            details={"view": view_name, "scratch_refs": scratch_refs},
        )

    body_sql = expanded_sql.strip().rstrip(";")
    qv = quote_ident(view_name)
    warnings: list[str] = []
    violations: list[str] = []

    with open_project_db(project, read_only=False, attach_scratch=bool(scratch_refs)) as con:
        if project.model_stage:
            con.execute("SET enable_external_access=false")
            loaded_macros = []  # loaded once from enabled document providers by the staging coordinator
        else:
            loaded_macros = load_all_macros(con, project)

        # Capture previous definition in case strict mode rolls back
        prev_sql_path = project.views_dir / f"{view_name}.sql"
        prev_sql = prev_sql_path.read_text(encoding="utf-8") if prev_sql_path.exists() else None

        def _drop_existing_kind(target_kind: str) -> None:
            row = con.execute(
                "SELECT table_type FROM information_schema.tables WHERE table_schema = 'main' AND table_name = ?",
                [view_name],
            ).fetchone()
            if not row:
                return
            cur_type = str(row[0]).upper()
            if target_kind == "TABLE" and "VIEW" in cur_type:
                con.execute(f"DROP VIEW IF EXISTS {qv}")
            elif target_kind == "VIEW" and "VIEW" not in cur_type:
                con.execute(f"DROP TABLE IF EXISTS {qv}")

        try:
            if contract.materialized or project.model_stage:
                _drop_existing_kind("TABLE")
                con.execute(f"CREATE OR REPLACE TABLE {qv} AS\n{body_sql}")
            else:
                _drop_existing_kind("VIEW")
                con.execute(f"CREATE OR REPLACE VIEW {qv} AS\n{body_sql}")
            schema = get_relation_schema(con, view_name)
            row_count = int(con.execute(f"SELECT COUNT(*) FROM {qv}").fetchone()[0])
        except Exception as exc:
            raise ContractViolationError(f"DuckDB failed to create/evaluate view '{view_name}': {exc}") from exc

        # 1. Grain uniqueness audit
        grain_audit: dict[str, Any] | None = None
        if contract.grain:
            cols_in_view = {c["name"] for c in schema}
            missing_g = [g for g in contract.grain if g not in cols_in_view]
            if missing_g:
                msg = f"@grain columns {missing_g} not found in view '{view_name}'."
                warnings.append(msg)
                violations.append(msg)
            else:
                q_grain = ", ".join(quote_ident(g) for g in contract.grain)
                distinct_g = int(
                    con.execute(f"SELECT COUNT(*) FROM (SELECT DISTINCT {q_grain} FROM {qv})").fetchone()[0]
                )
                dup_excess = row_count - distinct_g
                dup_samples: list[Any] = []
                if dup_excess > 0:
                    rows_d = con.execute(
                        f"SELECT {q_grain}, COUNT(*) AS cnt FROM {qv} GROUP BY {q_grain} HAVING COUNT(*) > 1 ORDER BY cnt DESC LIMIT 10"
                    ).fetchall()
                    dup_samples = [
                        {"key": [to_json_safe(v) for v in r[:-1]], "occurrences": int(r[-1])}
                        for r in rows_d
                    ]
                    msg = f"@grain ({', '.join(contract.grain)}) is NOT unique in '{view_name}': {dup_excess} excess duplicate rows."
                    warnings.append(msg)
                    violations.append(msg)
                grain_audit = {
                    "grain": contract.grain,
                    "is_unique": dup_excess == 0,
                    "distinct_keys": distinct_g,
                    "duplicate_excess_rows": dup_excess,
                    "duplicate_samples": dup_samples,
                }

        # 2. Parent fan-out audit
        parent_audit: dict[str, Any] | None = None
        fan_out_ratio: float | None = None
        if contract.parent:
            try:
                validate_ident(contract.parent, "parent relation")
                parent_rows = int(con.execute(f"SELECT COUNT(*) FROM {quote_ident(contract.parent)}").fetchone()[0])
                fan_out_ratio = round(row_count / parent_rows, 4) if parent_rows > 0 else None
                parent_audit = {
                    "parent": contract.parent,
                    "parent_rows": parent_rows,
                    "view_rows": row_count,
                    "fan_out_ratio": fan_out_ratio,
                }
                if fan_out_ratio is not None and fan_out_ratio > 1.001:
                    msg = (
                        f"Row fan-out detected vs @parent '{contract.parent}': "
                        f"{parent_rows} -> {row_count} ({fan_out_ratio:.4f}x)."
                    )
                    warnings.append(msg)
                    violations.append(msg)
            except Exception as exc:
                warnings.append(f"Could not audit @parent '{contract.parent}': {exc}")

        # 3. Metric conservation audit (`-- @conserve: sum(col)` or `-- @conserve: view_expr = parent_expr`)
        conservation_audits: list[dict[str, Any]] = []
        for expr_spec in contract.conserve:
            if "=" in expr_spec:
                v_expr, p_expr = [s.strip() for s in expr_spec.split("=", 1)]
            else:
                v_expr, p_expr = expr_spec, expr_spec
            entry: dict[str, Any] = {"expression": expr_spec, "view_expr": v_expr, "parent_expr": p_expr}
            try:
                safe_v_expr = _validate_safe_expr(v_expr, "@conserve view expression").sql(dialect="duckdb")
                v_val = con.execute(f"SELECT CAST(({safe_v_expr}) AS DOUBLE) FROM {qv}").fetchone()[0]
                v_val_f = float(v_val) if v_val is not None else 0.0
                entry["view_value"] = round(v_val_f, 4)
                if contract.parent:
                    safe_p_expr = _validate_safe_expr(p_expr, "@conserve parent expression").sql(dialect="duckdb")
                    p_val = con.execute(
                        f"SELECT CAST(({safe_p_expr}) AS DOUBLE) FROM {quote_ident(contract.parent)}"
                    ).fetchone()[0]
                    p_val_f = float(p_val) if p_val is not None else 0.0
                    delta = round(v_val_f - p_val_f, 4)
                    delta_pct = round((delta / abs(p_val_f)) * 100.0, 4) if p_val_f != 0 else (0.0 if delta == 0 else 100.0)
                    conserved = abs(delta_pct) <= CONSERVE_TOLERANCE_DEFAULT * 100.0
                    entry.update(
                        {
                            "parent_value": round(p_val_f, 4),
                            "delta": delta,
                            "delta_pct": delta_pct,
                            "conserved": conserved,
                        }
                    )
                    if not conserved:
                        msg = (
                            f"@conserve mismatch for '{expr_spec}': view={v_val_f:.2f} vs "
                            f"parent '{contract.parent}'={p_val_f:.2f} (delta={delta:+.2f}, {delta_pct:+.2f}%)."
                        )
                        warnings.append(msg)
                        violations.append(msg)
            except Exception as exc:
                entry["error"] = str(exc)
                warnings.append(f"@conserve evaluation error for '{expr_spec}': {exc}")
            conservation_audits.append(entry)

        if strict and violations:
            # Roll back view change when strict mode fails
            if prev_sql is not None:
                prev_c = parse_view_contract(prev_sql)
                prev_body = expand_date_macros(prev_sql, effective_data_date).strip().rstrip(";")
                if prev_c.materialized:
                    _drop_existing_kind("TABLE")
                    con.execute(f"CREATE OR REPLACE TABLE {qv} AS\n{prev_body}")
                else:
                    _drop_existing_kind("VIEW")
                    con.execute(f"CREATE OR REPLACE VIEW {qv} AS\n{prev_body}")
            else:
                _drop_existing_kind("TABLE")
                _drop_existing_kind("VIEW")
            raise ContractViolationError(
                f"View '{view_name}' failed strict contract audit: {'; '.join(violations)}",
                details={
                    "violations": violations,
                    "grain_audit": grain_audit,
                    "parent_audit": parent_audit,
                    "conservation_audits": conservation_audits,
                },
            )

    # Persist view SQL source and update lineage DAG
    project.views_dir.mkdir(parents=True, exist_ok=True)
    saved_sql_path = project.views_dir / f"{view_name}.sql"
    saved_sql_path.write_text(raw_sql, encoding="utf-8")
    _update_lineage_for_view(project, view_name, upstream_tables, contract, row_count, fan_out_ratio)

    if not project.model_stage:
        emit_event(
            workspace,
            "view_upserted",
            {"project_id": project.project_id, "view": view_name, "row_count": row_count, "warnings": len(warnings)},
        )

    return {
        "status": "ok",
        "project_id": project.project_id,
        "view": view_name,
        "sql_path": f"views/{view_name}.sql",
        "data_date_applied": effective_data_date,
        "row_count": row_count,
        "schema": schema,
        "upstream_tables": upstream_tables,
        "loaded_macros": loaded_macros,
        "contract": {
            "grain": contract.grain,
            "parent": contract.parent,
            "conserve": contract.conserve,
            "description": contract.description,
        },
        "audit": {
            "grain": grain_audit,
            "parent": parent_audit,
            "conservation": conservation_audits,
            "warnings": warnings,
            "passed": len(violations) == 0,
        },
    }


def _view_layer_rank(view_name: str) -> tuple[int, str]:
    low = view_name.lower()
    if low.startswith("stg_"):
        return (0, low)
    if low.startswith("int_"):
        return (1, low)
    if low.startswith("mart_"):
        return (3, low)
    return (2, low)


def refresh_all_views(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    strict: bool = False,
) -> dict[str, Any]:
    """Topologically sort all saved views/*.sql by SQLGlot dependencies and re-materialize/recreate them."""
    if project.document_id:
        from bi_harness.page import models
        return models.rebuild(workspace, project, strict=strict)
    if not project.views_dir.exists():
        return {
            "status": "ok",
            "project_id": project.project_id,
            "data_date": resolve_project_data_date(project),
            "refreshed_count": 0,
            "order": [],
            "results": [],
        }

    effective_data_date = resolve_project_data_date(project)
    sql_files = sorted(project.views_dir.glob("*.sql"))
    view_files: dict[str, Path] = {f.stem: f for f in sql_files}
    view_names = set(view_files.keys())

    # Build dependency graph among saved views
    deps: dict[str, set[str]] = {v: set() for v in view_names}
    dependents: dict[str, set[str]] = {v: set() for v in view_names}
    for vname, fp in view_files.items():
        raw_sql = fp.read_text(encoding="utf-8")
        expanded = expand_date_macros(raw_sql, effective_data_date)
        upstream, _ = extract_sql_dependencies(expanded)
        for up in upstream:
            base = up.split(".")[-1]
            if base in view_names and base != vname:
                deps[vname].add(base)
                dependents[base].add(vname)

    # Kahn's topological sort with deterministic layer-rank tie-breaking
    in_degree = {v: len(d) for v, d in deps.items()}
    ready = sorted([v for v, deg in in_degree.items() if deg == 0], key=_view_layer_rank)
    ordered: list[str] = []
    while ready:
        cur = ready.pop(0)
        ordered.append(cur)
        for nxt in sorted(dependents[cur], key=_view_layer_rank):
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                ready.append(nxt)
                ready.sort(key=_view_layer_rank)

    if len(ordered) < len(view_names):
        remaining = sorted(view_names - set(ordered), key=_view_layer_rank)
        raise ContractViolationError(
            f"Cyclic view dependency detected among views: {remaining}.",
            details={"cycle_views": remaining},
        )

    results: list[dict[str, Any]] = []
    for vname in ordered:
        res = upsert_view(
            workspace,
            project,
            view_name=vname,
            sql_file=str(view_files[vname]),
            strict=strict,
        )
        results.append(
            {
                "view": vname,
                "row_count": res["row_count"],
                "warnings": res["audit"]["warnings"],
                "passed": res["audit"]["passed"],
            }
        )

    return {
        "status": "ok",
        "project_id": project.project_id,
        "data_date": effective_data_date,
        "refreshed_count": len(ordered),
        "order": ordered,
        "results": results,
    }


def list_views(project: ProjectPaths) -> list[dict[str, Any]]:
    """Return metadata for all saved SQL views in the project."""
    results: list[dict[str, Any]] = []
    if project.document_id:
        # The generation metadata and its SQL change atomically. Do not advertise
        # project-relative paths for views belonging to a BIHX document.
        metadata = json.loads((project.document_dir / "local.json").read_text("utf8"))
        missing = set(metadata.get("missing", []))
        schemas = metadata.get("schemas", {})
        with open_project_db(project, read_only=True) as con:
            existing = {r["name"] for r in list_relations(con)}
            for name, spec in metadata.get("views", {}).items():
                if name in missing or name not in existing:
                    results.append(
                        {
                            **spec,
                            **spec["contract"],
                            "row_count": None,
                            "schema": schemas.get(name, []),
                            "active_in_db": False,
                            "missing": True,
                        }
                    )
                    continue
                row_count = con.execute(f"SELECT COUNT(*) FROM {quote_ident(name)}").fetchone()[0]
                results.append(
                    {
                        **spec,
                        **spec["contract"],
                        "row_count": row_count,
                        "schema": get_relation_schema(con, name),
                        "active_in_db": True,
                    }
                )
        return results
    if not project.views_dir.exists():
        return results
    with open_project_db(project, read_only=True) as con:
        existing = {
            r[0]
            for r in con.execute(
                "SELECT table_name FROM information_schema.tables WHERE table_schema='main' AND table_type IN ('VIEW', 'BASE TABLE')"
            ).fetchall()
        }
        for sql_file in sorted(project.views_dir.glob("*.sql")):
            vname = sql_file.stem
            sql_text = sql_file.read_text(encoding="utf-8")
            contract = parse_view_contract(sql_text)
            row_count = None
            schema = []
            if vname in existing:
                try:
                    row_count = int(con.execute(f"SELECT COUNT(*) FROM {quote_ident(vname)}").fetchone()[0])
                    schema = get_relation_schema(con, vname)
                except Exception:
                    pass
            results.append(
                {
                    "view": vname,
                    "sql_path": f"views/{vname}.sql",
                    "active_in_db": vname in existing,
                    "row_count": row_count,
                    "schema": schema,
                    "grain": contract.grain,
                    "parent": contract.parent,
                    "conserve": contract.conserve,
                    "description": contract.description,
                }
            )
    return results
