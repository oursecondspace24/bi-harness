"""Deterministic skill audit: three-way SaaS reconciliation (orders vs payments vs entitlements)."""

from __future__ import annotations

import json
from pathlib import Path


def run(con, artifact_dir: Path, args: dict) -> dict:
    orders_tbl = args.get("orders_table", "raw_orders")
    payments_tbl = args.get("payments_table", "raw_payments")
    entitlements_tbl = args.get("entitlements_table", "raw_entitlements")
    accounts_tbl = args.get("accounts_table", "raw_accounts")

    tables = {r[0] for r in con.execute("SHOW TABLES").fetchall()}
    missing = [t for t in [orders_tbl, payments_tbl, entitlements_tbl] if t not in tables]
    if missing:
        return {"status": "error", "error": f"Missing required tables: {missing}"}

    # Summarize raw_orders noise breakdown
    order_stats = con.execute(
        f"""
        SELECT
            COUNT(*) AS total_rows,
            COUNT(DISTINCT UPPER(TRIM(CAST(order_id AS VARCHAR)))) AS distinct_order_ids,
            COUNT(*) - COUNT(DISTINCT UPPER(TRIM(CAST(order_id AS VARCHAR)))) AS duplicate_rows,
            SUM(CASE WHEN order_amount < 0 THEN 1 ELSE 0 END) AS refund_rows,
            ROUND(SUM(CASE WHEN order_amount < 0 THEN order_amount ELSE 0 END), 2) AS refund_amount,
            SUM(CASE WHEN order_amount = 0 THEN 1 ELSE 0 END) AS zero_trial_rows,
            ROUND(SUM(CASE WHEN order_amount > 0 THEN order_amount ELSE 0 END), 2) AS gross_order_amount,
            ROUND(SUM(order_amount), 2) AS net_order_amount
        FROM "{orders_tbl}"
        """
    ).fetchone()

    # Deduplicated orders vs normalized payments vs entitlements
    three_way = con.execute(
        f"""
        WITH dedup_orders AS (
            SELECT
                UPPER(TRIM(CAST(order_id AS VARCHAR))) AS norm_order_id,
                UPPER(TRIM(CAST(account_id AS VARCHAR))) AS norm_account_id,
                order_amount,
                ROW_NUMBER() OVER (
                    PARTITION BY UPPER(TRIM(CAST(order_id AS VARCHAR)))
                    ORDER BY updated_at DESC NULLS LAST
                ) AS rn
            FROM "{orders_tbl}"
        ),
        ord AS (
            SELECT norm_order_id, norm_account_id, order_amount
            FROM dedup_orders WHERE rn = 1
        ),
        pay AS (
            SELECT
                CASE
                    WHEN UPPER(TRIM(CAST(order_ref AS VARCHAR))) LIKE 'ORD-%'
                        THEN UPPER(TRIM(CAST(order_ref AS VARCHAR)))
                    ELSE 'ORD-' || REGEXP_REPLACE(UPPER(TRIM(CAST(order_ref AS VARCHAR))), '^ORD[-_ ]*', '')
                END AS norm_order_id,
                COUNT(*) AS payment_txns,
                ROUND(SUM(paid_amount), 2) AS total_paid
            FROM "{payments_tbl}"
            GROUP BY 1
        ),
        ent AS (
            SELECT
                CASE
                    WHEN UPPER(TRIM(CAST(order_id AS VARCHAR))) LIKE 'ORD-%'
                        THEN UPPER(TRIM(CAST(order_id AS VARCHAR)))
                    ELSE 'ORD-' || REGEXP_REPLACE(UPPER(TRIM(CAST(order_id AS VARCHAR))), '^ORD[-_ ]*', '')
                END AS norm_order_id,
                ROUND(SUM(entitlement_amount), 2) AS total_entitlement
            FROM "{entitlements_tbl}"
            GROUP BY 1
        )
        SELECT
            ROUND(SUM(COALESCE(o.order_amount, 0)), 2) AS dedup_orders_net,
            ROUND(SUM(COALESCE(p.total_paid, 0)), 2) AS payments_total,
            ROUND(SUM(COALESCE(e.total_entitlement, 0)), 2) AS entitlements_total,
            SUM(CASE WHEN o.norm_order_id IS NULL AND p.norm_order_id IS NOT NULL THEN 1 ELSE 0 END) AS payment_orphan_orders,
            SUM(CASE WHEN o.norm_order_id IS NOT NULL AND p.payment_txns > 1 THEN 1 ELSE 0 END) AS multi_installment_orders,
            ROUND(SUM(COALESCE(o.order_amount, 0)) - SUM(COALESCE(p.total_paid, 0)), 2) AS order_minus_payment_diff,
            ROUND(SUM(COALESCE(o.order_amount, 0)) - SUM(COALESCE(e.total_entitlement, 0)), 2) AS order_minus_entitlement_diff
        FROM ord o
        FULL OUTER JOIN pay p ON o.norm_order_id = p.norm_order_id
        FULL OUTER JOIN ent e ON COALESCE(o.norm_order_id, p.norm_order_id) = e.norm_order_id
        """
    ).fetchone()

    test_account_count = 0
    if accounts_tbl in tables:
        test_account_count = con.execute(
            f"""
            SELECT COUNT(*) FROM "{accounts_tbl}"
            WHERE UPPER(TRIM(CAST(account_id AS VARCHAR))) SIMILAR TO '(TEST|QA|DEMO).*'
               OR LOWER(CAST(account_name AS VARCHAR)) LIKE '%测试%'
               OR LOWER(CAST(account_name AS VARCHAR)) LIKE '%内部%'
            """
        ).fetchone()[0]

    result = {
        "status": "ok",
        "audit": "saas-revenue-audit:check_refund_reconcile",
        "orders_profile": {
            "total_rows": int(order_stats[0]),
            "distinct_order_ids": int(order_stats[1]),
            "duplicate_rows": int(order_stats[2]),
            "refund_rows": int(order_stats[3]),
            "refund_amount": float(order_stats[4] or 0),
            "zero_trial_rows": int(order_stats[5]),
            "gross_order_amount_raw": float(order_stats[6] or 0),
            "net_order_amount_raw": float(order_stats[7] or 0),
        },
        "three_way_reconciliation": {
            "dedup_orders_net": float(three_way[0] or 0),
            "payments_total": float(three_way[1] or 0),
            "entitlements_total": float(three_way[2] or 0),
            "payment_orphan_orders": int(three_way[3] or 0),
            "multi_installment_orders": int(three_way[4] or 0),
            "order_minus_payment_diff": float(three_way[5] or 0),
            "order_minus_entitlement_diff": float(three_way[6] or 0),
        },
        "test_account_count": int(test_account_count),
    }

    out = artifact_dir / "saas_three_way_reconcile.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    result["artifact_path"] = str(out)
    return result
