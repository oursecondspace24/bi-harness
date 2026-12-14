"""Data ingestion (CSV/TSV/Parquet/JSON/Excel/SQL) and automated Single-Table Profiling."""

from __future__ import annotations

import csv
import json
import tempfile
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import duckdb
from openpyxl import load_workbook

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.events import emit_event
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import (
    get_relation_schema,
    open_project_db,
    quote_ident,
    to_json_safe,
    validate_ident,
)

NUMERIC_TYPES = ("INT", "BIGINT", "SMALLINT", "TINYINT", "HUGEINT", "DOUBLE", "FLOAT", "DECIMAL", "NUMERIC")
DATE_TYPES = ("DATE", "TIMESTAMP")
KEY_HINTS = ("id", "_no", "_code", "_key", "_ref", "uuid")

# Built-in TDA / Hive / CSV empty-value sentinels:
# - "" (empty string)
# - '""' (two literal double-quote characters exported by TDA/Hive)
# - \N and \\N (Hive/Presto/Spark NULL markers)
DEFAULT_NULL_STRINGS: tuple[str, ...] = ("", '""', r"\N", r"\\N")


def parse_null_strings_option(raw: str | None) -> list[str] | None:
    """Parse CLI `--null-strings` value. Returns None for default, [] for 'none', or list of tokens."""
    if raw is None:
        return None
    if raw.strip().lower() == "none":
        return []
    seen: list[str] = []
    for tok in raw.split(","):
        if tok not in seen:
            seen.append(tok)
    return seen


def _sql_str_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _count_csv_sentinels(
    con: duckdb.DuckDBPyConnection,
    escaped_path: str,
    sentinels: list[str],
) -> dict[str, int]:
    """Count per-column sentinel empty strings in raw CSV/TSV before NULL coercion."""
    if not sentinels:
        return {}
    raw_src = (
        f"read_csv_auto('{escaped_path}', header=true, all_varchar=true, "
        f"allow_quoted_nulls=false, nullstr=['__BIH_NEVER_MATCH_SENTINEL__'])"
    )
    desc = con.execute(f"DESCRIBE SELECT * FROM {raw_src}").fetchall()
    col_names = [str(r[0]) for r in desc]
    if not col_names:
        return {}

    in_list = ", ".join(_sql_str_literal(s) for s in sentinels)
    aggs = [
        f"SUM(CASE WHEN {quote_ident(c)} IS NULL OR TRIM({quote_ident(c)}) IN ({in_list}) THEN 1 ELSE 0 END)"
        for c in col_names
    ]
    row = con.execute(f"SELECT {', '.join(aggs)} FROM {raw_src}").fetchone()
    return {col_names[i]: int(row[i] or 0) for i in range(len(col_names))}


def _clean_post_null_sentinels_and_retype(
    con: duckdb.DuckDBPyConnection,
    table_name: str,
    post_nulls: list[str],
) -> None:
    """Nullify quote-containing sentinels (like literal '\"\"') that DuckDB's CSV nullstr rejects, then safely retype."""
    if not post_nulls:
        return
    qt = quote_ident(table_name)
    schema = get_relation_schema(con, table_name)
    in_list = ", ".join(_sql_str_literal(s) for s in post_nulls)

    changed_cols: dict[str, str] = {}
    for col in schema:
        cname = col["name"]
        ctype = col["type"].upper()
        if not ("VARCHAR" in ctype or "CHAR" in ctype or "TEXT" in ctype):
            continue
        qc = quote_ident(cname)
        cnt = int(
            con.execute(
                f"SELECT COUNT(*) FROM {qt} WHERE {qc} IS NOT NULL AND TRIM({qc}) IN ({in_list})"
            ).fetchone()[0]
            or 0
        )
        if cnt == 0:
            continue
        con.execute(f"UPDATE {qt} SET {qc} = NULL WHERE {qc} IS NOT NULL AND TRIM({qc}) IN ({in_list})")

        # Safely promote VARCHAR column back to DATE / BIGINT / DOUBLE if sentinels were the only reason it stayed VARCHAR
        stats = con.execute(
            f"""
            SELECT
                COUNT({qc}) AS non_null_cnt,
                SUM(CASE WHEN REGEXP_MATCHES(TRIM({qc}), '^\\d{{4}}-\\d{{2}}-\\d{{2}}$')
                          AND TRY_CAST(TRIM({qc}) AS DATE) IS NOT NULL THEN 1 ELSE 0 END) AS date_ok,
                SUM(CASE WHEN REGEXP_MATCHES(TRIM({qc}), '^-?(0|[1-9]\\d*)$')
                          AND TRY_CAST(TRIM({qc}) AS BIGINT) IS NOT NULL THEN 1 ELSE 0 END) AS int_ok,
                SUM(CASE WHEN REGEXP_MATCHES(TRIM({qc}), '^-?(0|[1-9]\\d*)(\\.\\d+)?$')
                          AND TRY_CAST(TRIM({qc}) AS DOUBLE) IS NOT NULL THEN 1 ELSE 0 END) AS dbl_ok
            FROM {qt}
            WHERE {qc} IS NOT NULL
            """
        ).fetchone()
        non_null_cnt, date_ok, int_ok, dbl_ok = [int(v or 0) for v in stats]
        if non_null_cnt > 0:
            if date_ok == non_null_cnt:
                changed_cols[cname] = f"TRY_CAST(TRIM({qc}) AS DATE) AS {qc}"
            elif int_ok == non_null_cnt:
                changed_cols[cname] = f"TRY_CAST(TRIM({qc}) AS BIGINT) AS {qc}"
            elif dbl_ok == non_null_cnt:
                changed_cols[cname] = f"TRY_CAST(TRIM({qc}) AS DOUBLE) AS {qc}"

    if changed_cols:
        select_exprs = [
            changed_cols.get(col["name"], quote_ident(col["name"]))
            for col in schema
        ]
        con.execute(f"CREATE OR REPLACE TABLE {qt} AS SELECT {', '.join(select_exprs)} FROM {qt}")


def _is_numeric_type(dtype: str) -> bool:
    u = dtype.upper()
    return any(u.startswith(t) for t in NUMERIC_TYPES)


def _is_date_type(dtype: str) -> bool:
    u = dtype.upper()
    return any(u.startswith(t) for t in DATE_TYPES)


def _xlsx_to_temp_csv(xlsx_path: Path, sheet_name: str | None = None) -> Path:
    wb = load_workbook(xlsx_path, read_only=True, data_only=True)
    try:
        ws = wb[sheet_name] if sheet_name else wb.active
        if ws is None:
            raise HarnessError(f"Excel file '{xlsx_path}' has no active worksheet.")
        tmp = tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False, newline="", encoding="utf-8")
        writer = csv.writer(tmp)
        row_count = 0
        for row in ws.iter_rows(values_only=True):
            if row_count == 0 and all(c is None for c in row):
                continue
            writer.writerow(["" if c is None else c for c in row])
            row_count += 1
        tmp.close()
        if row_count == 0:
            raise HarnessError(f"Excel worksheet in '{xlsx_path}' is empty.")
        return Path(tmp.name)
    finally:
        wb.close()


def profile_table(
    con: duckdb.DuckDBPyConnection,
    table_name: str,
    *,
    sentinel_counts: dict[str, int] | None = None,
    null_strings: list[str] | None = None,
) -> dict[str, Any]:
    """Run comprehensive single-table health profiling for Phase 1 exploration."""
    validate_ident(table_name, "table name")
    qt = quote_ident(table_name)
    schema = get_relation_schema(con, table_name)
    total_rows = int(con.execute(f"SELECT COUNT(*) FROM {qt}").fetchone()[0])

    active_sentinels = list(DEFAULT_NULL_STRINGS) if null_strings is None else list(null_strings)
    check_sentinels = active_sentinels if active_sentinels else list(DEFAULT_NULL_STRINGS)
    sentinel_in_sql = ", ".join(_sql_str_literal(s) for s in check_sentinels)

    columns_profile: list[dict[str, Any]] = []
    candidate_pks: list[dict[str, Any]] = []
    time_checks: list[dict[str, Any]] = []
    noise_findings: list[dict[str, Any]] = []

    today = date.today()
    total_sentinel_empty = 0

    for col in schema:
        cname = col["name"]
        ctype = col["type"]
        qc = quote_ident(cname)

        null_cnt, distinct_cnt = con.execute(
            f"SELECT COUNT(*) - COUNT({qc}), COUNT(DISTINCT {qc}) FROM {qt}"
        ).fetchone()
        null_cnt = int(null_cnt)
        distinct_cnt = int(distinct_cnt)
        null_rate = round(null_cnt / total_rows, 4) if total_rows > 0 else 0.0
        unique_ratio = round(distinct_cnt / total_rows, 4) if total_rows > 0 else 0.0

        remaining_sentinel_cnt = 0
        if "VARCHAR" in ctype.upper() or "CHAR" in ctype.upper() or "TEXT" in ctype.upper():
            remaining_sentinel_cnt = int(
                con.execute(
                    f"SELECT SUM(CASE WHEN {qc} IS NOT NULL AND TRIM({qc}) IN ({sentinel_in_sql}) THEN 1 ELSE 0 END) FROM {qt}"
                ).fetchone()[0]
                or 0
            )
        if sentinel_counts is not None and cname in sentinel_counts:
            sent_cnt = max(int(sentinel_counts[cname]), remaining_sentinel_cnt)
        else:
            sent_cnt = remaining_sentinel_cnt
        total_sentinel_empty += sent_cnt

        col_info: dict[str, Any] = {
            "name": cname,
            "type": ctype,
            "null_count": null_cnt,
            "null_rate": null_rate,
            "sentinel_empty_count": sent_cnt,
            "distinct_count": distinct_cnt,
            "unique_ratio": unique_ratio,
        }
        if remaining_sentinel_cnt > 0:
            noise_findings.append(
                {
                    "kind": "sentinel_empty_strings",
                    "column": cname,
                    "count": remaining_sentinel_cnt,
                    "ratio": round(remaining_sentinel_cnt / total_rows, 4) if total_rows else 0.0,
                    "note": f"列 {cname} 存在 {remaining_sentinel_cnt} 条未转 NULL 的空值哨兵（如 \"\" / \\N / 空串），直接统计会导致 null_rate 假健康。",
                }
            )
        elif sent_cnt > 0:
            noise_findings.append(
                {
                    "kind": "null_sentinels_normalized",
                    "column": cname,
                    "count": sent_cnt,
                    "ratio": round(sent_cnt / total_rows, 4) if total_rows else 0.0,
                    "note": f"列 {cname} 入库时已识别并清洗 {sent_cnt} 条 TDA/Hive 空值哨兵为 SQL NULL（null_rate={null_rate*100:.1f}%）。",
                }
            )

        # Numeric stats + zero / negative anomaly signals
        if _is_numeric_type(ctype):
            n_stats = con.execute(
                f"""
                SELECT
                    MIN({qc}), MAX({qc}), ROUND(SUM(CAST({qc} AS DOUBLE)), 4),
                    SUM(CASE WHEN {qc} = 0 THEN 1 ELSE 0 END),
                    SUM(CASE WHEN {qc} < 0 THEN 1 ELSE 0 END)
                FROM {qt}
                """
            ).fetchone()
            zero_cnt = int(n_stats[3] or 0)
            neg_cnt = int(n_stats[4] or 0)
            col_info["numeric"] = {
                "min": to_json_safe(n_stats[0]),
                "max": to_json_safe(n_stats[1]),
                "sum": to_json_safe(n_stats[2]),
                "zero_count": zero_cnt,
                "negative_count": neg_cnt,
            }
            if zero_cnt > 0:
                noise_findings.append(
                    {
                        "kind": "zero_values",
                        "column": cname,
                        "count": zero_cnt,
                        "ratio": round(zero_cnt / total_rows, 4) if total_rows else 0.0,
                        "note": f"列 {cname} 存在 {zero_cnt} 条 0 值记录（疑似免费/试用单或默认值）。",
                    }
                )
            if neg_cnt > 0:
                noise_findings.append(
                    {
                        "kind": "negative_values",
                        "column": cname,
                        "count": neg_cnt,
                        "ratio": round(neg_cnt / total_rows, 4) if total_rows else 0.0,
                        "note": f"列 {cname} 存在 {neg_cnt} 条负值记录（疑似退单冲红或逆向调整）。",
                    }
                )

        # String / VARCHAR checks: enum distribution, whitespace, casing inconsistency, test accounts
        elif "VARCHAR" in ctype.upper() or "CHAR" in ctype.upper() or "TEXT" in ctype.upper():
            ws_cnt, norm_distinct, test_cnt, empty_str_cnt = con.execute(
                f"""
                SELECT
                    SUM(CASE WHEN {qc} IS NOT NULL AND {qc} <> TRIM({qc}) THEN 1 ELSE 0 END),
                    COUNT(DISTINCT UPPER(TRIM({qc}))),
                    SUM(CASE WHEN LOWER(COALESCE({qc}, '')) LIKE '%test%'
                               OR LOWER(COALESCE({qc}, '')) LIKE '%demo%'
                               OR COALESCE({qc}, '') LIKE '%测试%'
                               OR COALESCE({qc}, '') LIKE '%内部%'
                               OR UPPER(TRIM(COALESCE({qc}, ''))) LIKE 'QA-%'
                        THEN 1 ELSE 0 END),
                    SUM(CASE WHEN {qc} IS NOT NULL AND TRIM({qc}) = '' THEN 1 ELSE 0 END)
                FROM {qt}
                """
            ).fetchone()
            ws_cnt = int(ws_cnt or 0)
            norm_distinct = int(norm_distinct or 0)
            test_cnt = int(test_cnt or 0)
            empty_str_cnt = int(empty_str_cnt or 0)

            col_info["string"] = {
                "whitespace_dirty_count": ws_cnt,
                "empty_string_count": empty_str_cnt,
                "normalized_distinct_count": norm_distinct,
                "test_noise_count": test_cnt,
            }

            if ws_cnt > 0:
                noise_findings.append(
                    {
                        "kind": "dirty_whitespace",
                        "column": cname,
                        "count": ws_cnt,
                        "note": f"列 {cname} 有 {ws_cnt} 条记录包含前后空格，直接关联易失配。",
                    }
                )
            if distinct_cnt > norm_distinct and norm_distinct > 0:
                noise_findings.append(
                    {
                        "kind": "case_or_trim_duplicates",
                        "column": cname,
                        "raw_distinct": distinct_cnt,
                        "normalized_distinct": norm_distinct,
                        "note": f"列 {cname} 存在大小写或空格不统一（原基数 {distinct_cnt} → 标准化后 {norm_distinct}）。",
                    }
                )
            if test_cnt > 0:
                samples = [
                    to_json_safe(r[0])
                    for r in con.execute(
                        f"""
                        SELECT DISTINCT {qc} FROM {qt}
                        WHERE LOWER(COALESCE({qc}, '')) LIKE '%test%'
                           OR LOWER(COALESCE({qc}, '')) LIKE '%demo%'
                           OR COALESCE({qc}, '') LIKE '%测试%'
                           OR COALESCE({qc}, '') LIKE '%内部%'
                           OR UPPER(TRIM(COALESCE({qc}, ''))) LIKE 'QA-%'
                        LIMIT 10
                        """
                    ).fetchall()
                ]
                noise_findings.append(
                    {
                        "kind": "test_or_internal_noise",
                        "column": cname,
                        "count": test_cnt,
                        "samples": samples,
                        "note": f"列 {cname} 检测到 {test_cnt} 条疑似测试/内部演示记录。",
                    }
                )

            if 0 < distinct_cnt <= 20:
                top_vals = con.execute(
                    f"SELECT {qc}, COUNT(*) AS c FROM {qt} GROUP BY 1 ORDER BY c DESC LIMIT 10"
                ).fetchall()
                col_info["top_values"] = [{"value": to_json_safe(r[0]), "count": int(r[1])} for r in top_vals]

        # Date / Timestamp range, missing calendar days, future dates
        is_date_col = _is_date_type(ctype) or (
            ("date" in cname.lower() or cname.lower().endswith("_at"))
            and "VARCHAR" in ctype.upper()
        )
        if is_date_col:
            d_stats = con.execute(
                f"""
                WITH parsed AS (
                    SELECT TRY_CAST({qc} AS DATE) AS dt FROM {qt}
                )
                SELECT
                    MIN(dt), MAX(dt), COUNT(DISTINCT dt),
                    SUM(CASE WHEN dt > DATE '{today.isoformat()}' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN dt IS NULL THEN 1 ELSE 0 END)
                FROM parsed
                """
            ).fetchone()
            min_dt, max_dt, distinct_days, future_cnt, unparsed_cnt = d_stats
            if min_dt is not None and max_dt is not None:
                span_days = (max_dt - min_dt).days + 1
                gap_dates: list[str] = []
                # Only compute full daily gap calendar for ranges up to 5 years
                if 2 <= span_days <= 1850 and int(distinct_days) < span_days:
                    present_rows = con.execute(
                        f"SELECT DISTINCT TRY_CAST({qc} AS DATE) FROM {qt} WHERE TRY_CAST({qc} AS DATE) IS NOT NULL"
                    ).fetchall()
                    present = {r[0] for r in present_rows}
                    cur = min_dt
                    while cur <= max_dt:
                        if cur not in present:
                            gap_dates.append(cur.isoformat())
                        cur += timedelta(days=1)

                tc = {
                    "column": cname,
                    "min_date": min_dt.isoformat(),
                    "max_date": max_dt.isoformat(),
                    "span_days": span_days,
                    "distinct_days": int(distinct_days),
                    "missing_day_count": len(gap_dates),
                    "missing_days_sample": gap_dates[:15],
                    "future_date_count": int(future_cnt or 0),
                    "unparsed_or_null_count": int(unparsed_cnt or 0),
                }
                time_checks.append(tc)
                if len(gap_dates) > 0:
                    noise_findings.append(
                        {
                            "kind": "date_partition_gap",
                            "column": cname,
                            "count": len(gap_dates),
                            "samples": gap_dates[:10],
                            "note": f"时间列 {cname} 在 {min_dt}~{max_dt} 间存在 {len(gap_dates)} 天断档（如 {gap_dates[:3]}）。",
                        }
                    )
                if int(future_cnt or 0) > 0:
                    noise_findings.append(
                        {
                            "kind": "future_dates",
                            "column": cname,
                            "count": int(future_cnt),
                            "note": f"时间列 {cname} 存在 {int(future_cnt)} 条晚于今日 ({today.isoformat()}) 的未来日期记录。",
                        }
                    )

        # Candidate primary key check
        lower_name = cname.lower()
        looks_like_key = any(lower_name == h or lower_name.endswith(h) for h in KEY_HINTS)
        if looks_like_key or (total_rows > 0 and unique_ratio >= 0.90):
            dup_rows_cnt = total_rows - distinct_cnt - null_cnt
            dup_samples: list[dict[str, Any]] = []
            if dup_rows_cnt > 0:
                rows_d = con.execute(
                    f"""
                    SELECT {qc}, COUNT(*) AS cnt
                    FROM {qt}
                    WHERE {qc} IS NOT NULL
                    GROUP BY 1
                    HAVING COUNT(*) > 1
                    ORDER BY cnt DESC, 1
                    LIMIT 10
                    """
                ).fetchall()
                dup_samples = [{"key": to_json_safe(r[0]), "occurrences": int(r[1])} for r in rows_d]
            candidate_pks.append(
                {
                    "column": cname,
                    "is_unique": dup_rows_cnt == 0 and null_cnt == 0,
                    "distinct_count": distinct_cnt,
                    "null_count": null_cnt,
                    "duplicate_excess_rows": max(0, dup_rows_cnt),
                    "duplicate_key_samples": dup_samples,
                }
            )

        columns_profile.append(col_info)

    # Sort candidate PKs so likely true PK comes first (higher unique ratio & named like *_id)
    candidate_pks.sort(
        key=lambda x: (
            not x["column"].lower().endswith("_id"),
            -x["distinct_count"],
        )
    )

    return {
        "table": table_name,
        "row_count": total_rows,
        "column_count": len(schema),
        "null_strings_applied": active_sentinels,
        "total_sentinel_empty_count": total_sentinel_empty,
        "columns": columns_profile,
        "candidate_primary_keys": candidate_pks[:5],
        "time_continuity": time_checks,
        "noise_findings": noise_findings,
    }


def _update_lineage_for_table(project: ProjectPaths, table_name: str, source: str, row_count: int) -> None:
    if project.lineage_path.exists():
        lineage = json.loads(project.lineage_path.read_text(encoding="utf-8"))
    else:
        lineage = {"nodes": [], "edges": []}

    nodes = [n for n in lineage.get("nodes", []) if n.get("id") != table_name]
    nodes.append(
        {
            "id": table_name,
            "label": table_name,
            "kind": "raw_table",
            "source": source,
            "row_count": row_count,
            "updated_at": utc_now_iso(),
        }
    )
    lineage["nodes"] = nodes
    lineage["updated_at"] = utc_now_iso()
    project.lineage_path.write_text(json.dumps(lineage, ensure_ascii=False, indent=2), encoding="utf-8")


def ingest_data(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    source: str,
    table_name: str,
    sheet_name: str | None = None,
    null_strings: list[str] | None = None,
) -> dict[str, Any]:
    """Ingest CSV/TSV/Parquet/JSON/Excel or SQL file into workspace.duckdb and profile it."""
    if project.document_id:
        from bi_harness.page import models
        return models.ingest(workspace, project, source, table_name, sheet_name, null_strings=null_strings)
    validate_ident(table_name, "table name")
    effective_nulls = list(DEFAULT_NULL_STRINGS) if null_strings is None else list(null_strings)
    csv_safe_nulls = [s for s in effective_nulls if '"' not in s]
    post_clean_nulls = [s for s in effective_nulls if '"' in s]

    src_path = Path(source).expanduser()
    if not src_path.is_absolute():
        # Resolve relative to cwd first, then workspace root
        if src_path.exists():
            src_path = src_path.resolve()
        elif (workspace.root / src_path).exists():
            src_path = (workspace.root / src_path).resolve()
        else:
            raise NotFoundError(f"Source file '{source}' not found.")
    elif not src_path.exists():
        raise NotFoundError(f"Source file '{source}' not found.")

    suffix = src_path.suffix.lower()
    temp_csv: Path | None = None
    qt = quote_ident(table_name)
    sentinel_counts: dict[str, int] | None = None

    def _ingest_csv_file(con: duckdb.DuckDBPyConnection, csv_path: Path) -> dict[str, int]:
        escaped = str(csv_path).replace("'", "''")
        count_targets = effective_nulls if effective_nulls else list(DEFAULT_NULL_STRINGS)
        counts = _count_csv_sentinels(con, escaped, count_targets)
        if csv_safe_nulls:
            null_arr = "[" + ", ".join(_sql_str_literal(s) for s in csv_safe_nulls) + "]"
            con.execute(
                f"CREATE OR REPLACE TABLE {qt} AS "
                f"SELECT * FROM read_csv_auto('{escaped}', header=true, allow_quoted_nulls=true, nullstr={null_arr})"
            )
        else:
            con.execute(
                f"CREATE OR REPLACE TABLE {qt} AS "
                f"SELECT * FROM read_csv_auto('{escaped}', header=true, allow_quoted_nulls=false, nullstr=['__BIH_NEVER_MATCH_SENTINEL__'])"
            )
        if post_clean_nulls:
            _clean_post_null_sentinels_and_retype(con, table_name, post_clean_nulls)
        return counts

    try:
        with open_project_db(project, read_only=False) as con:
            if suffix in (".csv", ".tsv"):
                sentinel_counts = _ingest_csv_file(con, src_path)
            elif suffix == ".parquet":
                escaped = str(src_path).replace("'", "''")
                con.execute(f"CREATE OR REPLACE TABLE {qt} AS SELECT * FROM read_parquet('{escaped}')")
                if effective_nulls:
                    _clean_post_null_sentinels_and_retype(con, table_name, effective_nulls)
            elif suffix in (".json", ".jsonl", ".ndjson"):
                escaped = str(src_path).replace("'", "''")
                con.execute(f"CREATE OR REPLACE TABLE {qt} AS SELECT * FROM read_json_auto('{escaped}')")
                if effective_nulls:
                    _clean_post_null_sentinels_and_retype(con, table_name, effective_nulls)
            elif suffix in (".xlsx", ".xlsm"):
                temp_csv = _xlsx_to_temp_csv(src_path, sheet_name=sheet_name)
                sentinel_counts = _ingest_csv_file(con, temp_csv)
            elif suffix == ".sql":
                sql_text = src_path.read_text(encoding="utf-8").strip().rstrip(";")
                con.execute(f"CREATE OR REPLACE TABLE {qt} AS ({sql_text})")
            else:
                raise HarnessError(
                    f"Unsupported source extension '{suffix}'. Supported: .csv, .tsv, .parquet, .json, .jsonl, .xlsx, .sql"
                )

            profile = profile_table(
                con,
                table_name,
                sentinel_counts=sentinel_counts,
                null_strings=effective_nulls,
            )
    finally:
        if temp_csv and temp_csv.exists():
            temp_csv.unlink(missing_ok=True)

    _update_lineage_for_table(project, table_name, str(src_path), profile["row_count"])
    if not project.model_stage:
        emit_event(
            workspace,
            "data_ingested",
            {"project_id": project.project_id, "table": table_name, "row_count": profile["row_count"]},
        )
    return {
        "status": "ok",
        "project_id": project.project_id,
        "source": str(src_path),
        "profile": profile,
    }
