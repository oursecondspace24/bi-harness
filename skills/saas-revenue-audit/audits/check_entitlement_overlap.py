"""Deterministic skill audit: detect overlapping entitlement intervals and illegal dates.

Runs inside BI Harness skill runner with injected `con` (DuckDB read-only main + scratch rw),
`ARTIFACT_DIR` (Path), and `ARGS` (dict of CLI/tool arguments).
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path


def run(con, artifact_dir: Path, args: dict) -> dict:
    table = args.get("table", "raw_entitlements")
    account_col = args.get("account_col", "account_id")
    product_col = args.get("product_col", "product_line")
    start_col = args.get("start_col", "start_date")
    end_col = args.get("end_col", "end_date")
    id_col = args.get("id_col", "entitlement_id")
    as_of_str = args.get("as_of_date") or date.today().isoformat()

    # Check table exists
    tables = {r[0] for r in con.execute("SHOW TABLES").fetchall()}
    if table not in tables:
        return {"status": "error", "error": f"Table '{table}' not found in workspace.duckdb"}

    total_rows = con.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]

    # 1. Invalid intervals (end < start)
    invalid_q = f"""
        SELECT "{id_col}", UPPER(TRIM(CAST("{account_col}" AS VARCHAR))) AS acc,
               "{product_col}", "{start_col}", "{end_col}"
        FROM "{table}"
        WHERE TRY_CAST("{end_col}" AS DATE) < TRY_CAST("{start_col}" AS DATE)
    """
    invalid_rows = con.execute(invalid_q).fetchall()

    # 2. Future start dates beyond as_of_date
    future_q = f"""
        SELECT "{id_col}", UPPER(TRIM(CAST("{account_col}" AS VARCHAR))) AS acc,
               "{product_col}", "{start_col}", "{end_col}"
        FROM "{table}"
        WHERE TRY_CAST("{start_col}" AS DATE) > DATE '{as_of_str}'
    """
    future_rows = con.execute(future_q).fetchall()

    # 3. Overlapping intervals for same (normalized account_id, product_line)
    overlap_q = f"""
        WITH norm AS (
            SELECT
                "{id_col}" AS ent_id,
                UPPER(TRIM(CAST("{account_col}" AS VARCHAR))) AS acc,
                TRIM(CAST("{product_col}" AS VARCHAR)) AS prod,
                TRY_CAST("{start_col}" AS DATE) AS s_dt,
                TRY_CAST("{end_col}" AS DATE) AS e_dt
            FROM "{table}"
            WHERE TRY_CAST("{start_col}" AS DATE) IS NOT NULL
              AND TRY_CAST("{end_col}" AS DATE) IS NOT NULL
              AND TRY_CAST("{end_col}" AS DATE) >= TRY_CAST("{start_col}" AS DATE)
        )
        SELECT
            a.acc,
            a.prod,
            a.ent_id AS ent_a,
            b.ent_id AS ent_b,
            CAST(a.s_dt AS VARCHAR) AS a_start,
            CAST(a.e_dt AS VARCHAR) AS a_end,
            CAST(b.s_dt AS VARCHAR) AS b_start,
            CAST(b.e_dt AS VARCHAR) AS b_end,
            DATEDIFF('day', GREATEST(a.s_dt, b.s_dt), LEAST(a.e_dt, b.e_dt)) + 1 AS overlap_days
        FROM norm a
        JOIN norm b
          ON a.acc = b.acc
         AND a.prod = b.prod
         AND a.ent_id < b.ent_id
         AND a.s_dt <= b.e_dt
         AND b.s_dt <= a.e_dt
        ORDER BY overlap_days DESC, a.acc
    """
    overlaps = con.execute(overlap_q).fetchall()

    # Persist full overlap detail to scratch table + artifact json
    con.execute("CREATE OR REPLACE TABLE scratch.audit_entitlement_overlaps AS " + overlap_q)
    detail_path = artifact_dir / "entitlement_overlaps.json"
    detail_records = [
        {
            "account_id": r[0],
            "product_line": r[1],
            "entitlement_a": r[2],
            "entitlement_b": r[3],
            "a_range": [r[4], r[5]],
            "b_range": [r[6], r[7]],
            "overlap_days": int(r[8]),
        }
        for r in overlaps
    ]
    detail_path.write_text(json.dumps(detail_records, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "status": "ok",
        "audit": "saas-revenue-audit:check_entitlement_overlap",
        "table": table,
        "total_rows": total_rows,
        "as_of_date": as_of_str,
        "invalid_interval_count": len(invalid_rows),
        "invalid_samples": [r[0] for r in invalid_rows[:10]],
        "future_start_count": len(future_rows),
        "future_start_samples": [
            {"entitlement_id": r[0], "account_id": r[1], "start_date": str(r[3])}
            for r in future_rows[:10]
        ],
        "overlap_pair_count": len(overlaps),
        "overlap_samples": detail_records[:10],
        "scratch_table": "scratch.audit_entitlement_overlaps",
        "artifact_path": str(detail_path),
    }
