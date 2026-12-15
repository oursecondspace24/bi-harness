"""Automated multi-table relationship discovery, dirty-key collision, cardinality, fan-out & orphan audit."""

from __future__ import annotations

import json
import re
from itertools import combinations
from typing import Any

import duckdb

from bi_harness.audit import audit_target
from bi_harness.core.errors import HarnessError
from bi_harness.core.events import emit_event
from bi_harness.core.storage import replace_json
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import (
    get_relation_schema,
    list_relations,
    open_project_db,
    quote_ident,
    to_json_safe,
    validate_ident,
)

KEY_TOKEN_RE = re.compile(r"(id|no|code|key|ref|num|uid|oid|aid)$", re.IGNORECASE)
STRIP_PREFIX_SQL = "REGEXP_REPLACE(UPPER(TRIM(CAST({col} AS VARCHAR))), '^(ORD|PAY|ACC|ENT|CUST|USER|TXN)[-_ ]*', '')"
TRIM_UPPER_SQL = "UPPER(TRIM(CAST({col} AS VARCHAR)))"
SENTINEL_EMPTY_SQL = "('', '\"\"', '\\N', '\\\\N')"


def _column_key_score(col_name: str, dtype: str) -> int:
    low = col_name.lower()
    if any(t in dtype.upper() for t in ("DOUBLE", "FLOAT", "DECIMAL", "BOOL", "DATE", "TIMESTAMP")):
        return 0
    score = 0
    if low.endswith("_id") or low == "id":
        score += 4
    elif low.endswith("_ref") or low.endswith("_key") or low.endswith("_code") or low.endswith("_no"):
        score += 3
    elif KEY_TOKEN_RE.search(low):
        score += 2
    if any(tok in low for tok in ("order", "account", "user", "cust", "entitlement", "payment", "org", "tenant")):
        score += 2
    return score


def _semantic_pair_compatible(col_a: str, col_b: str) -> bool:
    a, b = col_a.lower(), col_b.lower()
    if a == b:
        return True
    # Extract stem before _id/_ref/_no/_code/_key
    stem_a = re.sub(r"_(id|ref|no|code|key|num)$", "", a)
    stem_b = re.sub(r"_(id|ref|no|code|key|num)$", "", b)
    if stem_a == stem_b and stem_a not in ("", "row", "line"):
        return True
    # Common foreign-key aliases (e.g. order_id <-> order_ref)
    if (stem_a in stem_b or stem_b in stem_a) and min(len(stem_a), len(stem_b)) >= 3:
        return True
    return False


def _evaluate_join_mode(
    con: duckdb.DuckDBPyConnection,
    left_table: str,
    left_col: str,
    right_table: str,
    right_col: str,
    expr_template: str,
) -> dict[str, Any]:
    ql = quote_ident(left_table)
    qr = quote_ident(right_table)
    lc = expr_template.format(col=quote_ident(left_col))
    rc = expr_template.format(col=quote_ident(right_col))

    stats = con.execute(
        f"""
        WITH l AS (
            SELECT {lc} AS k, COUNT(*) AS cnt
            FROM {ql}
            WHERE {quote_ident(left_col)} IS NOT NULL AND TRIM(CAST({quote_ident(left_col)} AS VARCHAR)) NOT IN {SENTINEL_EMPTY_SQL}
            GROUP BY 1
        ),
        r AS (
            SELECT {rc} AS k, COUNT(*) AS cnt
            FROM {qr}
            WHERE {quote_ident(right_col)} IS NOT NULL AND TRIM(CAST({quote_ident(right_col)} AS VARCHAR)) NOT IN {SENTINEL_EMPTY_SQL}
            GROUP BY 1
        ),
        joined AS (
            SELECT
                COALESCE(l.k, r.k) AS k,
                COALESCE(l.cnt, 0) AS l_cnt,
                COALESCE(r.cnt, 0) AS r_cnt
            FROM l FULL OUTER JOIN r ON l.k = r.k
        )
        SELECT
            (SELECT COUNT(*) FROM {ql}) AS left_total_rows,
            (SELECT COUNT(*) FROM {qr}) AS right_total_rows,
            SUM(CASE WHEN l_cnt > 0 THEN 1 ELSE 0 END) AS left_distinct_keys,
            SUM(CASE WHEN r_cnt > 0 THEN 1 ELSE 0 END) AS right_distinct_keys,
            SUM(CASE WHEN l_cnt > 0 AND r_cnt > 0 THEN 1 ELSE 0 END) AS matched_distinct_keys,
            SUM(CASE WHEN l_cnt > 0 AND r_cnt > 0 THEN l_cnt ELSE 0 END) AS left_matched_rows,
            SUM(CASE WHEN l_cnt > 0 AND r_cnt > 0 THEN r_cnt ELSE 0 END) AS right_matched_rows,
            SUM(CASE WHEN l_cnt > 0 AND r_cnt > 0 THEN l_cnt * r_cnt ELSE 0 END) AS inner_join_rows,
            SUM(CASE WHEN l_cnt > 0 AND r_cnt = 0 THEN l_cnt ELSE 0 END) AS left_orphan_rows,
            SUM(CASE WHEN l_cnt = 0 AND r_cnt > 0 THEN r_cnt ELSE 0 END) AS right_orphan_rows,
            MAX(CASE WHEN l_cnt > 0 AND r_cnt > 0 THEN l_cnt ELSE 0 END) AS max_left_mult,
            MAX(CASE WHEN l_cnt > 0 AND r_cnt > 0 THEN r_cnt ELSE 0 END) AS max_right_mult
        FROM joined
        """
    ).fetchone()

    (
        l_rows,
        r_rows,
        l_dist,
        r_dist,
        m_dist,
        l_m_rows,
        r_m_rows,
        inner_rows,
        l_orph,
        r_orph,
        max_l_mult,
        max_r_mult,
    ) = [int(v or 0) for v in stats]

    left_match_rate = round(l_m_rows / l_rows, 4) if l_rows > 0 else 0.0
    right_match_rate = round(r_m_rows / r_rows, 4) if r_rows > 0 else 0.0
    # Left-join row count = matched cross rows + unmatched left rows
    left_join_rows = inner_rows + l_orph
    fan_out_ratio_from_left = round(left_join_rows / l_rows, 4) if l_rows > 0 else 0.0
    fan_out_ratio_from_right = round((inner_rows + r_orph) / r_rows, 4) if r_rows > 0 else 0.0

    if max_l_mult <= 1 and max_r_mult <= 1:
        cardinality = "1:1"
    elif max_l_mult <= 1 and max_r_mult > 1:
        cardinality = "1:N"
    elif max_l_mult > 1 and max_r_mult <= 1:
        cardinality = "N:1"
    else:
        cardinality = "M:N"

    return {
        "left_total_rows": l_rows,
        "right_total_rows": r_rows,
        "left_distinct_keys": l_dist,
        "right_distinct_keys": r_dist,
        "matched_distinct_keys": m_dist,
        "left_match_rate": left_match_rate,
        "right_match_rate": right_match_rate,
        "cardinality": cardinality,
        "max_left_multiplicity": max_l_mult,
        "max_right_multiplicity": max_r_mult,
        "left_join_result_rows": left_join_rows,
        "fan_out_ratio_from_left": fan_out_ratio_from_left,
        "fan_out_ratio_from_right": fan_out_ratio_from_right,
        "left_orphan_rows": l_orph,
        "right_orphan_rows": r_orph,
    }


def _sample_orphans(
    con: duckdb.DuckDBPyConnection,
    src_table: str,
    src_col: str,
    other_table: str,
    other_col: str,
    expr_template: str,
    limit: int = 10,
) -> list[dict[str, Any]]:
    qs = quote_ident(src_table)
    qo = quote_ident(other_table)
    oc = expr_template.format(col=quote_ident(other_col))
    rows = con.execute(
        f"""
        WITH other_keys AS (
            SELECT DISTINCT {oc} AS k
            FROM {qo}
            WHERE {quote_ident(other_col)} IS NOT NULL AND TRIM(CAST({quote_ident(other_col)} AS VARCHAR)) NOT IN {SENTINEL_EMPTY_SQL}
        )
        SELECT s.{quote_ident(src_col)} AS raw_key, COUNT(*) AS row_count
        FROM {qs} s
        LEFT JOIN other_keys o ON {expr_template.format(col='s.' + quote_ident(src_col))} = o.k
        WHERE o.k IS NULL AND s.{quote_ident(src_col)} IS NOT NULL AND TRIM(CAST(s.{quote_ident(src_col)} AS VARCHAR)) NOT IN {SENTINEL_EMPTY_SQL}
        GROUP BY 1
        ORDER BY row_count DESC, 1
        LIMIT {int(limit)}
        """
    ).fetchall()
    return [{"key": to_json_safe(r[0]), "rows": int(r[1])} for r in rows]


def _detect_time_interval_overlaps(
    con: duckdb.DuckDBPyConnection, tables: list[str]
) -> list[dict[str, Any]]:
    """Detect tables containing (entity_key, start_date, end_date) intervals and check for overlaps."""
    findings: list[dict[str, Any]] = []
    for tbl in tables:
        schema = get_relation_schema(con, tbl)
        col_names = [c["name"] for c in schema]
        lower_map = {c.lower(): c for c in col_names}
        start_c = lower_map.get("start_date") or lower_map.get("effective_start") or lower_map.get("valid_from")
        end_c = lower_map.get("end_date") or lower_map.get("effective_end") or lower_map.get("valid_to")
        if not (start_c and end_c):
            continue

        # Identify entity grouping columns (e.g. account_id + optional product_line)
        group_cols = [
            c for c in col_names if c.lower() in ("account_id", "customer_id", "user_id", "tenant_id", "org_id")
        ]
        sub_cols = [c for c in col_names if c.lower() in ("product_line", "sku", "plan_id", "service_type")]
        if not group_cols:
            continue
        partition_cols = [group_cols[0]] + sub_cols[:1]
        id_col = next((c for c in col_names if c.lower().endswith("_id") and c != group_cols[0]), None)
        qt = quote_ident(tbl)
        key_exprs = [f"UPPER(TRIM(CAST({quote_ident(c)} AS VARCHAR)))" for c in partition_cols]
        pk_expr = quote_ident(id_col) if id_col else "CAST(rowid AS VARCHAR)"

        part_select = ", ".join(f"{e} AS k{i}" for i, e in enumerate(key_exprs))
        part_join = " AND ".join(f"a.k{i} = b.k{i}" for i in range(len(key_exprs)))

        overlaps = con.execute(
            f"""
            WITH norm AS (
                SELECT
                    {pk_expr} AS rec_id,
                    {part_select},
                    TRY_CAST({quote_ident(start_c)} AS DATE) AS s_dt,
                    TRY_CAST({quote_ident(end_c)} AS DATE) AS e_dt
                FROM {qt}
                WHERE TRY_CAST({quote_ident(start_c)} AS DATE) IS NOT NULL
                  AND TRY_CAST({quote_ident(end_c)} AS DATE) IS NOT NULL
            )
            SELECT
                a.k0,
                a.rec_id AS id_a,
                b.rec_id AS id_b,
                CAST(a.s_dt AS VARCHAR), CAST(a.e_dt AS VARCHAR),
                CAST(b.s_dt AS VARCHAR), CAST(b.e_dt AS VARCHAR),
                DATEDIFF('day', GREATEST(a.s_dt, b.s_dt), LEAST(a.e_dt, b.e_dt)) + 1 AS overlap_days
            FROM norm a
            JOIN norm b
              ON {part_join}
             AND a.rec_id < b.rec_id
             AND a.s_dt <= b.e_dt
             AND b.s_dt <= a.e_dt
            ORDER BY overlap_days DESC
            """
        ).fetchall()

        if overlaps:
            findings.append(
                {
                    "table": tbl,
                    "partition_columns": partition_cols,
                    "interval_columns": [start_c, end_c],
                    "overlap_pair_count": len(overlaps),
                    "samples": [
                        {
                            "entity": to_json_safe(r[0]),
                            "record_a": to_json_safe(r[1]),
                            "record_b": to_json_safe(r[2]),
                            "range_a": [r[3], r[4]],
                            "range_b": [r[5], r[6]],
                            "overlap_days": int(r[7]),
                        }
                        for r in overlaps[:10]
                    ],
                }
            )
    return findings


def _update_lineage_with_discoveries(project: ProjectPaths, relationships: list[dict[str, Any]]) -> None:
    if project.lineage_path.exists():
        lineage = json.loads(project.lineage_path.read_text(encoding="utf-8"))
    else:
        lineage = {"nodes": [], "edges": []}

    # Keep derivation edges, refresh discovered relationship edges
    edges = [e for e in lineage.get("edges", []) if e.get("kind") != "discovered_relation"]
    for rel in relationships:
        edges.append(
            {
                "id": f"rel:{rel['left_table']}.{rel['left_column']}->{rel['right_table']}.{rel['right_column']}",
                "source": rel["left_table"],
                "target": rel["right_table"],
                "kind": "discovered_relation",
                "join_key": f"{rel['left_column']} = {rel['right_column']}",
                "recommended_mode": rel["recommended_mode"],
                "cardinality": rel["recommended"]["cardinality"],
                "left_match_rate": rel["recommended"]["left_match_rate"],
                "right_match_rate": rel["recommended"]["right_match_rate"],
                "fan_out_ratio": rel["recommended"]["fan_out_ratio_from_left"],
                "requires_pre_aggregation": rel["requires_pre_aggregation"],
                "label": (
                    f"{rel['left_column']}↔{rel['right_column']} · {rel['recommended']['cardinality']} · "
                    f"匹配 {rel['recommended']['left_match_rate']*100:.0f}%/{rel['recommended']['right_match_rate']*100:.0f}%"
                ),
            }
        )

    lineage["edges"] = edges
    lineage["updated_at"] = utc_now_iso()
    project.lineage_path.write_text(json.dumps(lineage, ensure_ascii=False, indent=2), encoding="utf-8")


def discover_relationships(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    tables: list[str] | None = None,
    min_match_rate: float = 0.05,
) -> dict[str, Any]:
    """Discover cross-table candidate joins (exact + dirty-key cleaned) with cardinality, fan-out & orphans."""
    artifacts, scope = audit_target(project)
    with open_project_db(project, read_only=True) as con:
        all_rels = list_relations(con)
        all_names = [r["name"] for r in all_rels]
        target_tables = tables if tables else [r["name"] for r in all_rels if r["kind"] == "table"]
        if not target_tables:
            target_tables = all_names
        for t in target_tables:
            validate_ident(t, "table name")
            if t not in all_names:
                raise HarnessError(f"Relation '{t}' does not exist in workspace.duckdb.")

        schemas: dict[str, list[dict[str, str]]] = {t: get_relation_schema(con, t) for t in target_tables}
        key_cols: dict[str, list[tuple[str, int]]] = {}
        for t, cols in schemas.items():
            scored = [(c["name"], _column_key_score(c["name"], c["type"])) for c in cols]
            key_cols[t] = [(name, sc) for name, sc in scored if sc >= 2]

        discovered: list[dict[str, Any]] = []
        for t_left, t_right in combinations(target_tables, 2):
            for col_l, _ in key_cols[t_left]:
                for col_r, _ in key_cols[t_right]:
                    if not _semantic_pair_compatible(col_l, col_r):
                        continue

                    exact = _evaluate_join_mode(con, t_left, col_l, t_right, col_r, "CAST({col} AS VARCHAR)")
                    trimmed = _evaluate_join_mode(con, t_left, col_l, t_right, col_r, TRIM_UPPER_SQL)
                    stripped = _evaluate_join_mode(con, t_left, col_l, t_right, col_r, STRIP_PREFIX_SQL)

                    # Pick best collision strategy
                    modes = [
                        ("exact", "CAST({col} AS VARCHAR)", exact),
                        ("trim_upper", TRIM_UPPER_SQL, trimmed),
                        ("normalize_strip_prefix", STRIP_PREFIX_SQL, stripped),
                    ]
                    best_mode_name, best_expr, best_stats = max(
                        modes,
                        key=lambda item: (
                            round(item[2]["left_match_rate"] + item[2]["right_match_rate"], 4),
                            # Prefer simpler normalization on ties
                            2 if item[0] == "exact" else (1 if item[0] == "trim_upper" else 0),
                        ),
                    )

                    if max(best_stats["left_match_rate"], best_stats["right_match_rate"]) < min_match_rate:
                        continue

                    left_orphans = (
                        _sample_orphans(con, t_left, col_l, t_right, col_r, best_expr, limit=10)
                        if best_stats["left_orphan_rows"] > 0
                        else []
                    )
                    right_orphans = (
                        _sample_orphans(con, t_right, col_r, t_left, col_l, best_expr, limit=10)
                        if best_stats["right_orphan_rows"] > 0
                        else []
                    )

                    lift_left = round(best_stats["left_match_rate"] - exact["left_match_rate"], 4)
                    lift_right = round(best_stats["right_match_rate"] - exact["right_match_rate"], 4)
                    requires_pre_agg = best_stats["cardinality"] in ("1:N", "M:N") or (
                        best_stats["fan_out_ratio_from_left"] > 1.005
                    )

                    advice_parts: list[str] = []
                    if best_mode_name != "exact" and (lift_left > 0.005 or lift_right > 0.005):
                        advice_parts.append(
                            f"需采用 {best_mode_name} 脏键清洗关联（左/右匹配率从 "
                            f"{exact['left_match_rate']*100:.1f}%/{exact['right_match_rate']*100:.1f}% "
                            f"提升至 {best_stats['left_match_rate']*100:.1f}%/{best_stats['right_match_rate']*100:.1f}%）"
                        )
                    if requires_pre_agg:
                        advice_parts.append(
                            f"存在 {best_stats['cardinality']} 膨胀风险（从左表直接 Join 膨胀 "
                            f"{best_stats['fan_out_ratio_from_left']:.2f}x），必须先将右表按关联键预聚合降维后再 LEFT JOIN"
                        )
                    if best_stats["right_orphan_rows"] > 0 or best_stats["left_orphan_rows"] > 0:
                        advice_parts.append(
                            f"存在孤儿记录（左未匹配 {best_stats['left_orphan_rows']} 行 / 右未匹配 {best_stats['right_orphan_rows']} 行），需在口径确认门禁中明确主表基准"
                        )

                    discovered.append(
                        {
                            "left_table": t_left,
                            "left_column": col_l,
                            "right_table": t_right,
                            "right_column": col_r,
                            "exact": exact,
                            "trim_upper": trimmed,
                            "normalize_strip_prefix": stripped,
                            "recommended_mode": best_mode_name,
                            "recommended": best_stats,
                            "cleaning_match_lift": {"left": lift_left, "right": lift_right},
                            "requires_pre_aggregation": requires_pre_agg,
                            "left_orphan_samples": left_orphans,
                            "right_orphan_samples": right_orphans,
                            "recommendation": "；".join(advice_parts) if advice_parts else "可直接按精确键关联。",
                        }
                    )

        interval_overlaps = _detect_time_interval_overlaps(con, target_tables)

    discovered.sort(
        key=lambda x: -(x["recommended"]["left_match_rate"] + x["recommended"]["right_match_rate"])
    )
    # Document lineage belongs to an immutable model generation. Discovered
    # links are suggestions in the report, not model dependencies.
    if not project.document_id:
        _update_lineage_with_discoveries(project, discovered)

    artifacts.mkdir(parents=True, exist_ok=True)
    out_path = artifacts / "audit_discover_latest.json"
    result = {
        "status": "ok",
        **scope,
        "tables_audited": target_tables,
        "relationship_count": len(discovered),
        "relationships": discovered,
        "time_interval_overlaps": interval_overlaps,
        "artifact_path": str(out_path),
    }
    replace_json(out_path, result)
    emit_event(
        workspace,
        "audit_discovered",
        {**scope, "relationship_count": len(discovered)},
    )
    return result
