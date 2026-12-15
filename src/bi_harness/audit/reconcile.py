"""Cross-table and old-vs-new metric reconciliation with slice diffs, root-cause tags, and sample persistence."""

from __future__ import annotations

import uuid
from contextlib import contextmanager
from tempfile import TemporaryDirectory
from typing import Any, Iterator

import duckdb

from bi_harness.audit import audit_target
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.storage import replace_json
from bi_harness.core.workspace import ProjectPaths, Workspace
from bi_harness.data.duckdb_conn import (
    attach_scratch_db,
    get_relation_schema,
    open_project_db,
    quote_ident,
    to_json_safe,
    validate_ident,
)

NORM_MODES = {
    "exact": "CAST({col} AS VARCHAR)",
    "trim_upper": "UPPER(TRIM(CAST({col} AS VARCHAR)))",
    "normalize_strip_prefix": "REGEXP_REPLACE(UPPER(TRIM(CAST({col} AS VARCHAR))), '^(ORD|PAY|ACC|ENT|CUST|USER|TXN)[-_ ]*', '')",
}


@contextmanager
def _reconciliation_db(project: ProjectPaths) -> Iterator[duckdb.DuckDBPyConnection]:
    if not project.document_id:
        with open_project_db(project, read_only=False) as con:
            attach_scratch_db(con, project, read_only=False, create_if_missing=True)
            yield con
        return

    # Only the materialized inputs live in the snapshot. Keep the writable
    # scratch catalog and any DuckDB spill files local to this invocation.
    snapshot = project.duckdb_path
    if not snapshot.is_file():
        raise HarnessError("看板缓存不存在，请重新打开已保存的文件")
    with TemporaryDirectory() as tmp, duckdb.connect(
        ":memory:", config={"temp_directory": tmp}
    ) as con:
        path = str(snapshot).replace("'", "''")
        con.execute(f"ATTACH '{path}' AS snapshot (READ_ONLY)")
        con.execute("ATTACH ':memory:' AS scratch")
        con.execute("USE snapshot")
        yield con


def _parse_composite_keys(raw: str, label: str) -> list[str]:
    parts = [p.strip() for p in str(raw or "").split(",") if p.strip()]
    if not parts:
        raise HarnessError(f"At least one {label} column must be specified.")
    return [validate_ident(p, label) for p in parts]


def _build_key_exprs(keys: list[str], norm_tpl: str) -> tuple[str, str]:
    """Build (norm_key_expr, raw_key_expr) for single or composite keys."""
    if len(keys) == 1:
        qk = quote_ident(keys[0])
        return norm_tpl.format(col=qk), f"CAST({qk} AS VARCHAR)"
    norm_parts = [f"COALESCE({norm_tpl.format(col=quote_ident(k))}, '')" for k in keys]
    raw_parts = [f"COALESCE(CAST({quote_ident(k)} AS VARCHAR), '')" for k in keys]
    return f"CONCAT_WS('|', {', '.join(norm_parts)})", f"CONCAT_WS('|', {', '.join(raw_parts)})"


def reconcile_metrics(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    left_relation: str,
    right_relation: str,
    key: str,
    metric: str,
    right_key: str | None = None,
    right_metric: str | None = None,
    dims: list[str] | None = None,
    key_norm: str = "normalize_strip_prefix",
    top_n: int = 10,
    ignore_zero_diff: bool = False,
) -> dict[str, Any]:
    """Reconcile left vs right metrics by single or composite key, quantify diffs by slice, tag root causes, persist details."""
    validate_ident(left_relation, "left relation")
    validate_ident(right_relation, "right relation")
    left_keys = _parse_composite_keys(key, "left key")
    right_keys = _parse_composite_keys(right_key or key, "right key")
    if len(left_keys) != len(right_keys):
        raise HarnessError(
            f"Composite key column count mismatch: left has {len(left_keys)} ({left_keys}), "
            f"right has {len(right_keys)} ({right_keys})."
        )
    validate_ident(metric, "left metric")
    r_metric = validate_ident(right_metric or metric, "right metric")
    norm_tpl = NORM_MODES.get(key_norm)
    if not norm_tpl:
        raise HarnessError(f"Unsupported key_norm '{key_norm}'. Choose from {sorted(NORM_MODES)}.")

    artifacts, scope = audit_target(project)
    run_id = uuid.uuid4().hex[:8]
    scratch_table = f"reconcile_{run_id}"
    dims = [validate_ident(d, "dimension") for d in (dims or [])]

    ql = quote_ident(left_relation)
    qr = quote_ident(right_relation)
    lk_expr, l_raw_expr = _build_key_exprs(left_keys, norm_tpl)
    rk_expr, r_raw_expr = _build_key_exprs(right_keys, norm_tpl)
    l_key_label = ",".join(left_keys)
    r_key_label = ",".join(right_keys)

    with _reconciliation_db(project) as con:
        l_cols = {c["name"] for c in get_relation_schema(con, left_relation)}
        r_cols = {c["name"] for c in get_relation_schema(con, right_relation)}
        missing_l = [k for k in left_keys if k not in l_cols]
        if missing_l or metric not in l_cols:
            raise HarnessError(
                f"Left relation '{left_relation}' missing key(s) {missing_l or left_keys} or metric '{metric}'."
            )
        missing_r = [k for k in right_keys if k not in r_cols]
        if missing_r or r_metric not in r_cols:
            raise HarnessError(
                f"Right relation '{right_relation}' missing key(s) {missing_r or right_keys} or metric '{r_metric}'."
            )

        valid_dims = [d for d in dims if d in l_cols or d in r_cols]
        dim_select_l = "".join(
            f", ANY_VALUE({quote_ident(d)}) AS {quote_ident('l_' + d)}" for d in valid_dims if d in l_cols
        )
        dim_select_r = "".join(
            f", ANY_VALUE({quote_ident(d)}) AS {quote_ident('r_' + d)}" for d in valid_dims if d in r_cols
        )
        dim_coalesce = "".join(
            f", COALESCE(l.{quote_ident('l_' + d)}, r.{quote_ident('r_' + d)}) AS {quote_ident(d)}"
            if (d in l_cols and d in r_cols)
            else (
                f", l.{quote_ident('l_' + d)} AS {quote_ident(d)}"
                if d in l_cols
                else f", r.{quote_ident('r_' + d)} AS {quote_ident(d)}"
            )
            for d in valid_dims
        )

        zero_diff_first = (
            "WHEN ABS(COALESCE(l.left_metric, 0.0) - COALESCE(r.right_metric, 0.0)) < 0.01 THEN 'MATCHED'\n"
            if ignore_zero_diff
            else ""
        )

        # Build key-level reconciliation table in scratch
        reconcile_sql = f"""
            WITH l_agg AS (
                SELECT
                    {lk_expr} AS norm_key,
                    ANY_VALUE({l_raw_expr}) AS left_raw_key,
                    COUNT(*) AS left_row_count,
                    ROUND(SUM(COALESCE(CAST({quote_ident(metric)} AS DOUBLE), 0.0)), 4) AS left_metric
                    {dim_select_l}
                FROM {ql}
                GROUP BY 1
            ),
            r_agg AS (
                SELECT
                    {rk_expr} AS norm_key,
                    ANY_VALUE({r_raw_expr}) AS right_raw_key,
                    COUNT(*) AS right_row_count,
                    ROUND(SUM(COALESCE(CAST({quote_ident(r_metric)} AS DOUBLE), 0.0)), 4) AS right_metric
                    {dim_select_r}
                FROM {qr}
                GROUP BY 1
            )
            SELECT
                COALESCE(l.norm_key, r.norm_key) AS norm_key,
                l.left_raw_key,
                r.right_raw_key,
                COALESCE(l.left_row_count, 0) AS left_row_count,
                COALESCE(r.right_row_count, 0) AS right_row_count,
                COALESCE(l.left_metric, 0.0) AS left_metric,
                COALESCE(r.right_metric, 0.0) AS right_metric,
                ROUND(COALESCE(l.left_metric, 0.0) - COALESCE(r.right_metric, 0.0), 4) AS diff_amount,
                CASE
                    {zero_diff_first}
                    WHEN l.norm_key IS NOT NULL AND r.norm_key IS NULL AND COALESCE(l.left_metric, 0) < 0 THEN 'NEGATIVE_OR_REFUND'
                    WHEN l.norm_key IS NOT NULL AND r.norm_key IS NULL THEN 'LEFT_ONLY_ORPHAN'
                    WHEN l.norm_key IS NULL AND r.norm_key IS NOT NULL THEN 'RIGHT_ONLY_ORPHAN'
                    WHEN ABS(COALESCE(l.left_metric, 0.0) - COALESCE(r.right_metric, 0.0)) < 0.01 THEN 'MATCHED'
                    WHEN COALESCE(l.left_row_count, 0) > 1 AND COALESCE(r.right_row_count, 0) = 1 THEN 'DUPLICATE_KEY_FANOUT'
                    WHEN COALESCE(l.left_metric, 0) < 0 OR COALESCE(r.right_metric, 0) < 0 THEN 'NEGATIVE_OR_REFUND'
                    ELSE 'VALUE_MISMATCH'
                END AS root_cause
                {dim_coalesce}
            FROM l_agg l
            FULL OUTER JOIN r_agg r ON l.norm_key = r.norm_key
        """
        con.execute(f"CREATE OR REPLACE TABLE scratch.{quote_ident(scratch_table)} AS {reconcile_sql}")

        # Totals summary
        totals = con.execute(
            f"""
            SELECT
                COUNT(*) AS total_keys,
                ROUND(SUM(left_metric), 2) AS left_total,
                ROUND(SUM(right_metric), 2) AS right_total,
                ROUND(SUM(diff_amount), 2) AS total_diff,
                SUM(CASE WHEN root_cause = 'MATCHED' THEN 1 ELSE 0 END) AS matched_keys,
                SUM(CASE WHEN root_cause <> 'MATCHED' THEN 1 ELSE 0 END) AS mismatched_keys,
                SUM(CASE WHEN left_row_count > 1 THEN 1 ELSE 0 END) AS left_dup_keys,
                SUM(CASE WHEN right_row_count > 1 THEN 1 ELSE 0 END) AS right_dup_keys,
                SUM(CASE WHEN (left_row_count = 0 OR right_row_count = 0) AND ABS(diff_amount) < 0.01 THEN 1 ELSE 0 END) AS zero_diff_orphans
            FROM scratch.{quote_ident(scratch_table)}
            """
        ).fetchone()

        left_total = float(totals[1] or 0.0)
        right_total = float(totals[2] or 0.0)
        total_diff = float(totals[3] or 0.0)
        diff_pct = round((total_diff / abs(left_total)) * 100.0, 4) if left_total != 0 else 0.0

        # Breakdown by root_cause + up to 10 sample keys per category
        rc_rows = con.execute(
            f"""
            SELECT
                root_cause,
                COUNT(*) AS key_count,
                ROUND(SUM(left_metric), 2) AS left_sum,
                ROUND(SUM(right_metric), 2) AS right_sum,
                ROUND(SUM(diff_amount), 2) AS diff_sum
            FROM scratch.{quote_ident(scratch_table)}
            GROUP BY 1
            ORDER BY ABS(diff_sum) DESC, key_count DESC
            """
        ).fetchall()

        root_cause_breakdown: list[dict[str, Any]] = []
        sample_keys_by_cause: dict[str, list[dict[str, Any]]] = {}
        for rc, cnt, l_s, r_s, d_s in rc_rows:
            root_cause_breakdown.append(
                {
                    "root_cause": str(rc),
                    "key_count": int(cnt),
                    "left_sum": float(l_s or 0.0),
                    "right_sum": float(r_s or 0.0),
                    "diff_sum": float(d_s or 0.0),
                }
            )
            if rc != "MATCHED":
                samps = con.execute(
                    f"""
                    SELECT norm_key, left_raw_key, right_raw_key, left_row_count, right_row_count,
                           left_metric, right_metric, diff_amount
                    FROM scratch.{quote_ident(scratch_table)}
                    WHERE root_cause = ?
                    ORDER BY ABS(diff_amount) DESC, norm_key
                    LIMIT 10
                    """,
                    [rc],
                ).fetchall()
                sample_keys_by_cause[str(rc)] = [
                    {
                        "norm_key": to_json_safe(s[0]),
                        "left_raw_key": to_json_safe(s[1]),
                        "right_raw_key": to_json_safe(s[2]),
                        "left_rows": int(s[3]),
                        "right_rows": int(s[4]),
                        "left_metric": float(s[5]),
                        "right_metric": float(s[6]),
                        "diff_amount": float(s[7]),
                    }
                    for s in samps
                ]

        # Top diff slices by requested dims
        top_diff_slices: list[dict[str, Any]] = []
        if valid_dims:
            q_dims = ", ".join(quote_ident(d) for d in valid_dims)
            slice_rows = con.execute(
                f"""
                SELECT
                    {q_dims},
                    COUNT(*) AS key_count,
                    ROUND(SUM(left_metric), 2) AS left_sum,
                    ROUND(SUM(right_metric), 2) AS right_sum,
                    ROUND(SUM(diff_amount), 2) AS diff_sum
                FROM scratch.{quote_ident(scratch_table)}
                WHERE root_cause <> 'MATCHED'
                GROUP BY {q_dims}
                ORDER BY ABS(diff_sum) DESC
                LIMIT {int(top_n)}
                """
            ).fetchall()
            for r in slice_rows:
                dim_obj = {d: to_json_safe(r[i]) for i, d in enumerate(valid_dims)}
                off = len(valid_dims)
                top_diff_slices.append(
                    {
                        "dims": dim_obj,
                        "mismatched_keys": int(r[off]),
                        "left_sum": float(r[off + 1] or 0.0),
                        "right_sum": float(r[off + 2] or 0.0),
                        "diff_sum": float(r[off + 3] or 0.0),
                    }
                )

        # Publish diff rows only once every analysis query has succeeded.
        artifacts.mkdir(parents=True, exist_ok=True)
        diff_parquet = artifacts / f"{scratch_table}_diffs.parquet"
        dp_esc = str(diff_parquet).replace("'", "''")
        try:
            con.execute(
                f"COPY (SELECT * FROM scratch.{quote_ident(scratch_table)} WHERE root_cause <> 'MATCHED') "
                f"TO '{dp_esc}' (FORMAT PARQUET)"
            )
        except Exception:
            diff_parquet.unlink(missing_ok=True)
            raise

    result = {
        "status": "ok",
        **scope,
        "reconcile_id": run_id,
        "left": {"relation": left_relation, "key": l_key_label, "keys": left_keys, "metric": metric},
        "right": {"relation": right_relation, "key": r_key_label, "keys": right_keys, "metric": r_metric},
        "key_norm": key_norm,
        "ignore_zero_diff": ignore_zero_diff,
        "summary": {
            "total_keys": int(totals[0] or 0),
            "left_total": left_total,
            "right_total": right_total,
            "total_diff": total_diff,
            "diff_pct": diff_pct,
            "matched_keys": int(totals[4] or 0),
            "mismatched_keys": int(totals[5] or 0),
            "left_multi_row_keys": int(totals[6] or 0),
            "right_multi_row_keys": int(totals[7] or 0),
            "zero_diff_orphan_count": int(totals[8] or 0),
        },
        "root_cause_breakdown": root_cause_breakdown,
        "top_diff_slices": top_diff_slices,
        "sample_keys_by_cause": sample_keys_by_cause,
        "scratch_table": None if project.document_id else f"scratch.{scratch_table}",
        "diff_parquet_path": str(diff_parquet),
    }

    report_path = artifacts / f"{scratch_table}_report.json"
    try:
        replace_json(report_path, result)
    except Exception:
        diff_parquet.unlink(missing_ok=True)
        raise
    result["report_path"] = str(report_path)

    emit_event(
        workspace,
        "audit_reconciled",
        {
            **scope,
            "left": left_relation,
            "right": right_relation,
            "total_diff": total_diff,
        },
    )
    return result
