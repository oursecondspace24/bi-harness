"""Semantic query compilation & DuckDB execution for BI Harness blocks.

Guarantees non-additive metrics (COUNT(DISTINCT ...), ratios, ARPU, retention) are always
computed in DuckDB after pushing `active_global_filters` down to base-grain views.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

import duckdb
import sqlglot
from sqlglot import exp
from sqlglot.optimizer.scope import traverse_scope

from bi_harness.core.errors import HarnessError
from bi_harness.core.macros import (
    ISO_DATE_RE,
    build_date_macros,
    expand_date_macros,
    expand_plain_date_token,
    resolve_dynamic_date_preset,
    resolve_filter_defaults,
)
from bi_harness.data.duckdb_conn import (
    get_relation_schema,
    quote_ident,
    to_json_safe,
    validate_ident,
)

FORBIDDEN_EXPR_NODES = (
    exp.Subquery,
    exp.Select,
    exp.Insert,
    exp.Update,
    exp.Delete,
    exp.Drop,
    exp.Create,
    exp.Alter,
    exp.Command,
)
_FORBIDDEN_FUNC_PREFIXES = (
    "read_",
    "parquet_",
    "sniff_",
    "http_",
    "iceberg_",
    "delta_",
    "sqlite_",
    "postgres_",
    "mysql_",
    "duckdb_",
    "pragma_",
)
_FORBIDDEN_FUNCS = {
    "glob",
    "getenv",
    "st_read",
    "current_setting",
    "set_config",
    "copy",
    "attach",
    "detach",
    "query",
    "query_table",
}

FILTER_TPL_RE = re.compile(r"\{\{filter\.([a-zA-Z0-9_]+)\}\}")


@dataclass
class CompiledQuery:
    sql: str
    params: list[Any]
    view: str
    referenced_columns: list[str]
    applied_filters: dict[str, Any]
    referenced_views: list[str]


def _sql_literal(val: Any) -> str:
    """Render a strictly escaped SQL literal (mirror of bi-shell queryCompiler.ts)."""
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "TRUE" if val else "FALSE"
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        if val != val or val in (float("inf"), float("-inf")):
            return "NULL"
        return str(val)
    s = str(val).replace("'", "''")
    return f"'{s}'"


def _safe_date_literal(val: Any, fallback: str) -> str:
    s = str(val or "").strip()
    if ISO_DATE_RE.match(s):
        return f"'{s}'"
    if ISO_DATE_RE.match(fallback):
        return f"'{fallback}'"
    return "'2026-01-01'"


def _validate_safe_expr(expr_sql: str, label: str = "expression") -> exp.Expression:
    """Parse and validate a single scalar/aggregate SQL expression via SQLGlot (no subqueries/DML/file I/O)."""
    try:
        stmts = [s for s in sqlglot.parse(expr_sql, read="duckdb") if s is not None]
    except Exception as exc:
        raise HarnessError(f"Invalid SQL {label} '{expr_sql}': {exc}") from exc
    if len(stmts) != 1:
        raise HarnessError(f"SQL {label} '{expr_sql}' must be a single expression.")
    parsed = stmts[0]

    for node in parsed.walk():
        if isinstance(node, FORBIDDEN_EXPR_NODES):
            raise HarnessError(
                f"SQL {label} '{expr_sql}' contains disallowed construct '{type(node).__name__}'."
            )
        if isinstance(node, exp.Func):
            fname = (node.name if isinstance(node, exp.Anonymous) else node.sql_name()).lower()
            if fname in _FORBIDDEN_FUNCS or any(fname.startswith(pfx) for pfx in _FORBIDDEN_FUNC_PREFIXES):
                raise HarnessError(f"SQL {label} '{expr_sql}' contains disallowed function '{fname}'.")
    return parsed


def _extract_columns_from_expr(parsed: exp.Expression) -> set[str]:
    return {c.name for c in parsed.find_all(exp.Column) if c.name}


def _compile_measure(measure: dict[str, Any], valid_cols: set[str]) -> tuple[str, set[str]]:
    alias = validate_ident(measure["alias"], "measure alias")
    op = str(measure.get("op", "sum")).lower()
    used_cols: set[str] = set()

    if op in ("sum", "avg", "min", "max", "count"):
        col = measure.get("column")
        if op == "count" and (col is None or col == "*"):
            sql_expr = "COUNT(*)"
        else:
            if not col or col not in valid_cols:
                raise HarnessError(f"Measure '{alias}' references unknown column '{col}'.")
            used_cols.add(col)
            sql_expr = f"{op.upper()}({quote_ident(col)})"
    elif op == "count_distinct":
        col = measure.get("column")
        if not col or col not in valid_cols:
            raise HarnessError(f"Measure '{alias}' references unknown column '{col}'.")
        used_cols.add(col)
        where_expr = measure.get("where")
        if where_expr:
            p = _validate_safe_expr(where_expr, f"measure '{alias}' where")
            used_cols |= _extract_columns_from_expr(p)
            safe_where = p.sql(dialect="duckdb")
            sql_expr = f"COUNT(DISTINCT CASE WHEN ({safe_where}) THEN {quote_ident(col)} END)"
        else:
            sql_expr = f"COUNT(DISTINCT {quote_ident(col)})"
    elif op == "ratio":
        num = measure.get("numerator")
        den = measure.get("denominator")
        if not num or not den:
            raise HarnessError(f"Ratio measure '{alias}' requires both 'numerator' and 'denominator'.")
        p_num = _validate_safe_expr(num, f"measure '{alias}' numerator")
        p_den = _validate_safe_expr(den, f"measure '{alias}' denominator")
        used_cols |= _extract_columns_from_expr(p_num) | _extract_columns_from_expr(p_den)
        scale = float(measure.get("scale", 1.0))
        scale_prefix = f"{scale} * " if scale != 1.0 else ""
        safe_num = p_num.sql(dialect="duckdb")
        safe_den = p_den.sql(dialect="duckdb")
        sql_expr = f"({scale_prefix}CAST(({safe_num}) AS DOUBLE) / NULLIF(CAST(({safe_den}) AS DOUBLE), 0.0))"
    elif op == "expr":
        raw_expr = measure.get("expr")
        if not raw_expr:
            raise HarnessError(f"Expression measure '{alias}' requires 'expr'.")
        p = _validate_safe_expr(raw_expr, f"measure '{alias}' expr")
        used_cols |= _extract_columns_from_expr(p)
        sql_expr = f"({p.sql(dialect='duckdb')})"
    else:
        raise HarnessError(
            f"Unsupported measure op '{op}'. Allowed: sum, avg, min, max, count, count_distinct, ratio, expr."
        )

    decimals = measure.get("round")
    if decimals is not None:
        sql_expr = f"ROUND(CAST({sql_expr} AS DOUBLE), {int(decimals)})"

    return f"{sql_expr} AS {quote_ident(alias)}", used_cols


def _build_where_clauses(
    valid_cols: set[str],
    static_filters: list[dict[str, Any]],
    active_global_filters: dict[str, Any],
    filter_bindings: dict[str, str],
    ignore_filters: list[str],
    *,
    inline_literals: bool = False,
) -> tuple[list[str], list[str], list[Any], set[str], dict[str, Any]]:
    """Build full WHERE clauses and non-date-range `dim_clauses`."""
    clauses: list[str] = []
    dim_clauses: list[str] = []
    params: list[Any] = []
    used_cols: set[str] = set()
    applied: dict[str, Any] = {}

    def _add(expr_param: str, expr_lit: str, pvals: list[Any], is_dim: bool = True) -> None:
        if inline_literals:
            clauses.append(expr_lit)
            if is_dim:
                dim_clauses.append(expr_lit)
        else:
            clauses.append(expr_param)
            if is_dim:
                dim_clauses.append(expr_param)
            params.extend(pvals)

    # 1. Static widget-level filters
    for flt in static_filters:
        col = flt.get("column")
        op = str(flt.get("op", "eq")).lower()
        val = flt.get("value")
        if not col or col not in valid_cols:
            raise HarnessError(f"Static filter references unknown column '{col}'.")
        qc = quote_ident(col)
        used_cols.add(col)
        if op == "eq":
            _add(f"{qc} = ?", f"{qc} = {_sql_literal(val)}", [val])
        elif op == "neq":
            _add(f"{qc} <> ?", f"{qc} <> {_sql_literal(val)}", [val])
        elif op == "gt":
            _add(f"{qc} > ?", f"{qc} > {_sql_literal(val)}", [val])
        elif op == "gte":
            _add(f"{qc} >= ?", f"{qc} >= {_sql_literal(val)}", [val])
        elif op == "lt":
            _add(f"{qc} < ?", f"{qc} < {_sql_literal(val)}", [val])
        elif op == "lte":
            _add(f"{qc} <= ?", f"{qc} <= {_sql_literal(val)}", [val])
        elif op == "in" and isinstance(val, list) and val:
            ph = ", ".join("?" for _ in val)
            lits = ", ".join(_sql_literal(v) for v in val)
            _add(f"{qc} IN ({ph})", f"{qc} IN ({lits})", list(val))
        elif op == "not_in" and isinstance(val, list) and val:
            ph = ", ".join("?" for _ in val)
            lits = ", ".join(_sql_literal(v) for v in val)
            _add(f"{qc} NOT IN ({ph})", f"{qc} NOT IN ({lits})", list(val))
        elif op == "is_not_null":
            _add(f"{qc} IS NOT NULL", f"{qc} IS NOT NULL", [])
        elif op == "is_null":
            _add(f"{qc} IS NULL", f"{qc} IS NULL", [])
        elif op == "between" and isinstance(val, list) and len(val) == 2:
            _add(
                f"{qc} BETWEEN ? AND ?",
                f"{qc} BETWEEN {_sql_literal(val[0])} AND {_sql_literal(val[1])}",
                [val[0], val[1]],
            )
        else:
            raise HarnessError(f"Unsupported static filter op '{op}' on column '{col}'.")

    # 2. Global filters pushed down from GUI active_global_filters
    ignored_set = set(ignore_filters)
    if "*" in ignored_set:
        return clauses, dim_clauses, params, used_cols, applied

    for f_id, f_val in (active_global_filters or {}).items():
        if f_id in ignored_set or f_val is None or f_val == "" or f_val == "ALL":
            continue
        target_col = filter_bindings.get(f_id, f_id)
        if target_col not in valid_cols:
            continue
        qc = quote_ident(target_col)

        if isinstance(f_val, dict) and ("start" in f_val or "end" in f_val):
            start_v = f_val.get("start")
            end_v = f_val.get("end")
            if start_v:
                _add(
                    f"TRY_CAST({qc} AS DATE) >= TRY_CAST(? AS DATE)",
                    f"TRY_CAST({qc} AS DATE) >= TRY_CAST({_sql_literal(str(start_v))} AS DATE)",
                    [str(start_v)],
                    is_dim=False,
                )
            if end_v:
                _add(
                    f"TRY_CAST({qc} AS DATE) <= TRY_CAST(? AS DATE)",
                    f"TRY_CAST({qc} AS DATE) <= TRY_CAST({_sql_literal(str(end_v))} AS DATE)",
                    [str(end_v)],
                    is_dim=False,
                )
            if start_v or end_v:
                used_cols.add(target_col)
                applied[f_id] = f_val
        elif isinstance(f_val, list):
            clean_vals = [v for v in f_val if v is not None and v != "" and v != "ALL"]
            if clean_vals:
                ph = ", ".join("?" for _ in clean_vals)
                lits = ", ".join(_sql_literal(v) for v in clean_vals)
                _add(f"{qc} IN ({ph})", f"{qc} IN ({lits})", clean_vals)
                used_cols.add(target_col)
                applied[f_id] = clean_vals
        elif isinstance(f_val, bool):
            _add(f"{qc} = ?", f"{qc} = {_sql_literal(f_val)}", [f_val])
            used_cols.add(target_col)
            applied[f_id] = f_val
        else:
            _add(f"{qc} = ?", f"{qc} = {_sql_literal(f_val)}", [f_val])
            used_cols.add(target_col)
            applied[f_id] = f_val

    return clauses, dim_clauses, params, used_cols, applied


def _extract_date_window(
    query_spec: dict[str, Any],
    active_global_filters: dict[str, Any],
    data_date: str | None = None,
) -> tuple[str, str]:
    """Resolve active date_start and date_end literals for sql_query templates."""
    macros = build_date_macros(data_date)
    default_start = expand_plain_date_token(query_spec.get("default_date_start"), macros["data_date"]) or macros["data_date_ytd_start"]
    default_end = expand_plain_date_token(query_spec.get("default_date_end"), macros["data_date"]) or macros["data_date"]
    date_key = str(query_spec.get("date_filter_id") or "date_range")
    raw = (active_global_filters or {}).get(date_key)
    if raw is None:
        raw = (active_global_filters or {}).get("date_range")
    dyn = resolve_dynamic_date_preset(raw, macros["data_date"])
    if isinstance(dyn, dict):
        return (
            _safe_date_literal(dyn.get("start"), default_start),
            _safe_date_literal(dyn.get("end"), default_end),
        )
    if isinstance(raw, dict):
        return (
            _safe_date_literal(raw.get("start"), default_start),
            _safe_date_literal(raw.get("end"), default_end),
        )
    return _safe_date_literal(None, default_start), _safe_date_literal(None, default_end)


def _referenced_views(sql: str) -> list[str]:
    """Return base relation names in a SELECT, excluding CTE aliases and subqueries."""
    try:
        statements = sqlglot.parse(sql, read="duckdb")
        if len(statements) != 1 or statements[0] is None:
            return []
        names: set[str] = set()
        for scope in traverse_scope(statements[0]):
            for _, (_, source) in scope.selected_sources.items():
                if isinstance(source, exp.Table):
                    name = source.name
                    if name:
                        names.add(name.lower())
        return sorted(names)
    except Exception:
        return []


def compile_semantic_query(
    query_spec: dict[str, Any],
    view_schema: list[dict[str, str]],
    active_global_filters: dict[str, Any] | None = None,
    *,
    data_date: str | None = None,
) -> CompiledQuery:
    """Compile declarative `query` or validated `sql_query` against a view schema."""
    view = validate_ident(query_spec["view"], "view name")
    valid_cols = {c["name"] for c in view_schema}
    filter_bindings = query_spec.get("filter_bindings") or {}
    ignore_filters = query_spec.get("ignore_filters") or []
    static_filters = query_spec.get("filters") or []
    macros = build_date_macros(data_date)
    active = resolve_filter_defaults(active_global_filters or {}, macros["data_date"])

    # Escape hatch: validated read-only view-scoped sql_query with {{filters}}, {{dim_filters}},
    # {{date_start}}, {{date_end}}, {{data_date*}}, and {{filter.<id>}} placeholders.
    if query_spec.get("sql_query"):
        clauses, dim_clauses, _, used_cols, applied = _build_where_clauses(
            valid_cols,
            static_filters,
            active,
            filter_bindings,
            ignore_filters,
            inline_literals=True,
        )
        raw_tpl = str(query_spec["sql_query"]).strip().rstrip(";")
        where_expr = " AND ".join(clauses) if clauses else "1=1"
        dim_where_expr = " AND ".join(dim_clauses) if dim_clauses else "1=1"
        date_start_lit, date_end_lit = _extract_date_window(query_spec, active, data_date=macros["data_date"])

        rendered = (
            raw_tpl.replace("{{filters}}", where_expr)
            .replace("{{dim_filters}}", dim_where_expr)
            .replace("{{date_start}}", date_start_lit)
            .replace("{{date_end}}", date_end_lit)
        )
        rendered = expand_date_macros(rendered, macros["data_date"])

        # Support {{filter.<id>}} for local controls & dimension keys (strictly escaped literals)
        local_defaults = query_spec.get("filter_defaults") or {}

        def _repl_filter(m: re.Match[str]) -> str:
            fid = m.group(1)
            val = active.get(fid)
            if val is None or val == "":
                val = local_defaults.get(fid, "ALL")
            if isinstance(val, dict):
                return _sql_literal(val.get("end") or val.get("start") or "")
            return _sql_literal(val)

        rendered = FILTER_TPL_RE.sub(_repl_filter, rendered)

        try:
            parsed = sqlglot.parse(rendered, read="duckdb")
        except Exception as exc:
            raise HarnessError(f"Invalid sql_query template: {exc}") from exc
        stmts = [s for s in parsed if s is not None]
        if len(stmts) != 1 or not isinstance(stmts[0], (exp.Select, exp.Union, exp.Subquery)):
            raise HarnessError("sql_query must be a single read-only SELECT statement.")
        if any(isinstance(node, exp.Star) for node in stmts[0].walk()):
            used_cols = set(valid_cols)
        else:
            lower_map = {c.lower(): c for c in valid_cols}
            mentioned = {
                lower_map[c.name.lower()]
                for c in stmts[0].find_all(exp.Column)
                if c.name and c.name.lower() in lower_map
            }
            used_cols |= mentioned
        if not used_cols:
            used_cols = set(valid_cols)
        return CompiledQuery(
            sql=rendered,
            params=[],
            view=view,
            referenced_columns=sorted(used_cols & valid_cols),
            applied_filters=applied,
            referenced_views=_referenced_views(rendered),
        )

    clauses, _, params, used_cols, applied = _build_where_clauses(
        valid_cols,
        static_filters,
        active,
        filter_bindings,
        ignore_filters,
        inline_literals=False,
    )

    dimensions: list[str] = query_spec.get("dimensions") or []
    measures: list[dict[str, Any]] = query_spec.get("measures") or []
    columns: list[str] = query_spec.get("columns") or []

    select_parts: list[str] = []
    group_by_parts: list[str] = []
    valid_sort_fields: set[str] = set()

    if measures or dimensions:
        for dim in dimensions:
            if dim not in valid_cols:
                raise HarnessError(f"Dimension '{dim}' not found in view '{view}'.")
            qd = quote_ident(dim)
            select_parts.append(qd)
            group_by_parts.append(qd)
            used_cols.add(dim)
            valid_sort_fields.add(dim)

        for m in measures:
            m_sql, m_cols = _compile_measure(m, valid_cols)
            select_parts.append(m_sql)
            used_cols |= m_cols
            valid_sort_fields.add(m["alias"])
    else:
        selected = columns if columns else [c["name"] for c in view_schema]
        for col in selected:
            if col not in valid_cols:
                raise HarnessError(f"Column '{col}' not found in view '{view}'.")
            select_parts.append(quote_ident(col))
            used_cols.add(col)
            valid_sort_fields.add(col)

    sql_lines = [f"SELECT {', '.join(select_parts)}", f"FROM {quote_ident(view)}"]
    if clauses:
        sql_lines.append("WHERE " + " AND ".join(clauses))
    if group_by_parts:
        sql_lines.append("GROUP BY " + ", ".join(group_by_parts))

    sort_specs = query_spec.get("sort") or []
    if sort_specs:
        order_bits: list[str] = []
        for s in sort_specs:
            fld = s["field"]
            if fld not in valid_sort_fields and fld not in valid_cols:
                raise HarnessError(f"Sort field '{fld}' is not selected in query.")
            if fld not in valid_sort_fields:
                used_cols.add(fld)
            direction = "DESC" if str(s.get("direction", "asc")).lower() == "desc" else "ASC"
            order_bits.append(f"{quote_ident(fld)} {direction}")
        sql_lines.append("ORDER BY " + ", ".join(order_bits))

    limit = query_spec.get("limit")
    if limit is not None:
        sql_lines.append(f"LIMIT {max(1, min(int(limit), 10000))}")

    return CompiledQuery(
        sql="\n".join(sql_lines),
        params=params,
        view=view,
        referenced_columns=sorted(used_cols & valid_cols),
        applied_filters=applied,
        referenced_views=[view.lower()],
    )


def execute_widget_query(
    con: duckdb.DuckDBPyConnection,
    query_spec: dict[str, Any],
    active_global_filters: dict[str, Any] | None = None,
    *,
    data_date: str | None = None,
) -> dict[str, Any]:
    """Compile and execute a widget query against DuckDB and return JSON-safe rows."""
    view = query_spec["view"]
    schema = get_relation_schema(con, view)
    compiled = compile_semantic_query(query_spec, schema, active_global_filters, data_date=data_date)
    cur = con.execute(compiled.sql, compiled.params)
    col_names = [desc[0] for desc in (cur.description or [])]
    raw_rows = cur.fetchall()
    rows = [{col_names[i]: to_json_safe(r[i]) for i in range(len(col_names))} for r in raw_rows]
    return {
        "view": view,
        "columns": col_names,
        "rows": rows,
        "row_count": len(rows),
        "compiled_sql": compiled.sql,
        "applied_filters": compiled.applied_filters,
        "referenced_columns": compiled.referenced_columns,
        "referenced_views": compiled.referenced_views,
    }


def _walk_select_own_nodes(node: exp.Expression, root_select: exp.Select):
    """Yield AST nodes belonging to `root_select` without descending into nested SELECT/CTE scopes."""
    yield node
    for child in node.iter_expressions():
        if isinstance(child, (exp.Select, exp.CTE)):
            continue
        yield from _walk_select_own_nodes(child, root_select)


def _direct_from_tables(sel: exp.Select) -> list[exp.Table]:
    tables: list[exp.Table] = []
    from_clause = sel.args.get("from_") or sel.args.get("from")
    if from_clause is not None and isinstance(from_clause.this, exp.Table):
        tables.append(from_clause.this)
    for join in sel.args.get("joins") or []:
        if isinstance(join.this, exp.Table):
            tables.append(join.this)
    return tables


def extract_extra_view_columns_for_pruning(
    query_spec: dict[str, Any],
    main_view_schema: list[dict[str, str]],
    extra_view: str,
    extra_view_schema: list[dict[str, str]],
    global_filter_ids: list[str],
    *,
    data_date: str | None = None,
) -> set[str]:
    """Use SQLGlot AST scope analysis to prune unused columns from `extra_views` during WASM export."""
    ev_valid = {c["name"] for c in extra_view_schema}
    ev_lower = {c.lower(): c for c in ev_valid}
    raw_tpl = str(query_spec.get("sql_query") or "")
    if not raw_tpl.strip():
        return set(ev_valid)

    try:
        compiled = compile_semantic_query(
            query_spec,
            main_view_schema,
            active_global_filters={},
            data_date=data_date,
        )
        stmt = sqlglot.parse_one(compiled.sql, read="duckdb")
    except Exception:
        return set(ev_valid)

    target_low = extra_view.lower()
    cols: set[str] = set()
    matched_any_scope = False

    for sel in stmt.find_all(exp.Select):
        direct_tables = _direct_from_tables(sel)
        matching = [t for t in direct_tables if (t.name or "").lower() == target_low]
        if not matching:
            continue
        matched_any_scope = True
        aliases = {target_low} | {t.alias.lower() for t in matching if t.alias}

        # Conservative fallback if SELECT * or alias.* touches this extra_view
        for expr_item in sel.expressions:
            if isinstance(expr_item, exp.Star):
                return set(ev_valid)
            if isinstance(expr_item, exp.Column) and isinstance(expr_item.this, exp.Star):
                if not expr_item.table or expr_item.table.lower() in aliases:
                    return set(ev_valid)

        for node in _walk_select_own_nodes(sel, sel):
            if isinstance(node, exp.Column) and node.name:
                canonical = ev_lower.get(node.name.lower())
                if not canonical:
                    continue
                if node.table:
                    if node.table.lower() in aliases:
                        cols.add(canonical)
                else:
                    cols.add(canonical)

        # Also pick up explicitly-qualified correlated references inside nested subqueries of this scope
        for col in sel.find_all(exp.Column):
            canonical = ev_lower.get(col.name.lower()) if col.name else None
            if col.table and col.table.lower() in aliases and canonical:
                cols.add(canonical)

    if not matched_any_scope:
        return set(ev_valid)

    bindings = query_spec.get("filter_bindings") or {}
    ignored = set(query_spec.get("ignore_filters") or [])
    if "*" not in ignored and ("{{filters}}" in raw_tpl or "{{dim_filters}}" in raw_tpl):
        for fid in global_filter_ids:
            if fid in ignored:
                continue
            mapped = bindings.get(fid, fid)
            if mapped in ev_valid:
                cols.add(mapped)

    return cols or set(ev_valid)


def extract_query_columns_for_pruning(
    query_spec: dict[str, Any],
    view_schema: list[dict[str, str]],
    global_filter_ids: list[str],
    *,
    data_date: str | None = None,
) -> set[str]:
    """Compute minimal columns required by a widget for `wasm` export column pruning."""
    valid_cols = {c["name"] for c in view_schema}
    compiled = compile_semantic_query(query_spec, view_schema, active_global_filters={}, data_date=data_date)
    cols = set(compiled.referenced_columns)
    bindings = query_spec.get("filter_bindings") or {}
    ignored = set(query_spec.get("ignore_filters") or [])
    if "*" not in ignored:
        for fid in global_filter_ids:
            if fid in ignored:
                continue
            mapped = bindings.get(fid, fid)
            if mapped in valid_cols:
                cols.add(mapped)
    # A pure COUNT(*) requires the table's cardinality, not its data.
    measures = query_spec.get("measures") or []
    if measures and not query_spec.get("sql_query") and all(
        m.get("op", "").lower() == "count" and m.get("column") in (None, "*") for m in measures
    ):
        return cols
    return cols or valid_cols
