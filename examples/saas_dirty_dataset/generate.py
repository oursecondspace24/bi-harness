"""Deterministic dirty B2B SaaS multi-table dataset generator (seed=42).

Generates 4 realistic raw tables with verifiable data quality issues:
1. raw_accounts.csv     — Customer master (test accounts, whitespace/case dirty keys, missing industries)
2. raw_orders.csv       — Subscription orders (duplicate retries, negative credit notes, 0-amount trials, 3-day date gap)
3. raw_payments.xlsx    — Payment settlements (1:N installments, missing ORD- prefix/dirty case/spaces, orphan payments, partial shortfall)
4. raw_entitlements.csv — Entitlement periods (overlapping active windows per account+product, future starts, amount variance)
"""

from __future__ import annotations

import csv
import json
import random
from datetime import date, datetime, timedelta
from pathlib import Path

from openpyxl import Workbook


def generate_dataset(output_dir: Path, seed: int = 42) -> dict:
    rng = random.Random(seed)
    output_dir.mkdir(parents=True, exist_ok=True)

    # Date window: 2026-01-01 to 2026-06-30 (181 days), with intentional 3-day partition gap: 2026-04-12..2026-04-14
    start_day = date(2026, 1, 1)
    end_day = date(2026, 6, 30)
    gap_days = {date(2026, 4, 12), date(2026, 4, 13), date(2026, 4, 14)}
    valid_days = [
        start_day + timedelta(days=i)
        for i in range((end_day - start_day).days + 1)
        if (start_day + timedelta(days=i)) not in gap_days
    ]

    tiers = ["Enterprise", "Growth", "Starter"]
    industries = ["互联网科技", "金融服务", "智能制造", "医疗健康", "零售消费", "政企服务"]
    channels = ["直销", "渠道代理", "官网自助", "生态合作"]
    products = ["团队空间", "企业云盘", "AI协作套件"]

    # 1. Accounts (180 rows: 174 real + 6 test accounts)
    accounts: list[dict] = []
    real_account_ids: list[str] = []
    test_account_ids: list[str] = []

    for i in range(1, 175):
        canonical_id = f"ACC-{i:04d}"
        real_account_ids.append(canonical_id)
        # Plant whitespace / lowercase dirty keys on ~12% of accounts
        dirty_id = canonical_id
        if i % 9 == 0:
            dirty_id = f"  {canonical_id.lower()} "
        elif i % 13 == 0:
            dirty_id = f"{canonical_id} "

        tier = rng.choices(tiers, weights=[0.22, 0.43, 0.35])[0]
        industry = "" if i % 17 == 0 else rng.choice(industries)
        region = rng.choice(["华北", "华东", "华南", "西南"])
        created = start_day - timedelta(days=rng.randint(10, 420))
        accounts.append(
            {
                "account_id": dirty_id,
                "account_name": f"星河科技_{i:03d}有限公司" if i % 2 == 0 else f"华智数据_{i:03d}集团",
                "plan_tier": tier,
                "industry": industry,
                "region": region,
                "created_date": created.isoformat(),
                "contact_email": f"ops{i}@corp{i}.example.com",  # Intentional PII column for export guard tests
            }
        )

    test_defs = [
        ("TEST-0001", "内部测试账号_A"),
        ("TEST-0002", "QA回归测试企业"),
        ("QA-0003", "研发内部演示企业"),
        ("DEMO-0004", "Demo 客户体验空间"),
        ("ACC-9901", "销售内部测试组织"),
        ("ACC-9902", "产研测试账号"),
    ]
    for tid, tname in test_defs:
        test_account_ids.append(tid)
        accounts.append(
            {
                "account_id": tid,
                "account_name": tname,
                "plan_tier": "Enterprise",
                "industry": "内部测试",
                "region": "华北",
                "created_date": "2025-12-01",
                "contact_email": f"{tid.lower()}@internal.example.com",
            }
        )

    # 2. Orders (~1,200 rows including 18 retries/duplicates, 35 refunds, 20 zero trials, 12 test orders)
    orders: list[dict] = []
    canonical_orders: list[dict] = []
    tier_price_map = {"Enterprise": (18000, 48000), "Growth": (6000, 16000), "Starter": (1800, 4800)}
    account_tier_lookup = {a["account_id"].strip().upper(): a["plan_tier"] for a in accounts}

    order_seq = 100001
    # 1,115 positive paid orders
    for _ in range(1115):
        acc = rng.choice(real_account_ids)
        tier = account_tier_lookup[acc]
        lo, hi = tier_price_map[tier]
        amount = round(rng.uniform(lo, hi) / 100.0) * 100.0
        o_day = rng.choice(valid_days)
        prod = rng.choices(products, weights=[0.52, 0.30, 0.18])[0]
        chan = rng.choices(channels, weights=[0.42, 0.25, 0.23, 0.10])[0]
        order_id = f"ORD-{order_seq}"
        order_seq += 1
        rec = {
            "order_id": order_id,
            "account_id": acc if rng.random() > 0.08 else f" {acc.lower()} ",
            "order_date": o_day.isoformat(),
            "product_line": prod,
            "channel": chan,
            "order_type": "new" if rng.random() < 0.45 else "renewal",
            "order_status": "paid",
            "order_amount": amount,
            "updated_at": datetime(o_day.year, o_day.month, o_day.day, rng.randint(9, 19), rng.randint(0, 59)).isoformat(),
        }
        orders.append(rec)
        canonical_orders.append({**rec, "_canonical_acc": acc, "_is_test": False})

    # 12 test account orders
    for _ in range(12):
        acc = rng.choice(test_account_ids)
        o_day = rng.choice(valid_days)
        order_id = f"ORD-{order_seq}"
        order_seq += 1
        rec = {
            "order_id": order_id,
            "account_id": acc,
            "order_date": o_day.isoformat(),
            "product_line": "团队空间",
            "channel": "直销",
            "order_type": "new",
            "order_status": "paid",
            "order_amount": 9900.0,
            "updated_at": datetime(o_day.year, o_day.month, o_day.day, 10, 0).isoformat(),
        }
        orders.append(rec)
        canonical_orders.append({**rec, "_canonical_acc": acc, "_is_test": True})

    # 20 zero-amount trial orders
    for _ in range(20):
        acc = rng.choice(real_account_ids)
        o_day = rng.choice(valid_days)
        order_id = f"ORD-{order_seq}"
        order_seq += 1
        rec = {
            "order_id": order_id,
            "account_id": acc,
            "order_date": o_day.isoformat(),
            "product_line": rng.choice(products),
            "channel": "官网自助",
            "order_type": "trial",
            "order_status": "trial",
            "order_amount": 0.0,
            "updated_at": datetime(o_day.year, o_day.month, o_day.day, 11, 30).isoformat(),
        }
        orders.append(rec)
        canonical_orders.append({**rec, "_canonical_acc": acc, "_is_test": False})

    # 35 negative refund / credit-note orders
    for _ in range(35):
        src = rng.choice(canonical_orders[:900])
        r_day = min(end_day, date.fromisoformat(src["order_date"]) + timedelta(days=rng.randint(2, 20)))
        if r_day in gap_days:
            r_day = date(2026, 4, 15)
        order_id = f"ORD-{order_seq}"
        order_seq += 1
        refund_amt = -round(src["order_amount"] * rng.uniform(0.3, 1.0) / 100.0) * 100.0
        rec = {
            "order_id": order_id,
            "account_id": src["_canonical_acc"],
            "order_date": r_day.isoformat(),
            "product_line": src["product_line"],
            "channel": src["channel"],
            "order_type": "refund",
            "order_status": "refunded",
            "order_amount": refund_amt,
            "updated_at": datetime(r_day.year, r_day.month, r_day.day, 15, 15).isoformat(),
        }
        orders.append(rec)
        canonical_orders.append({**rec, "_canonical_acc": src["_canonical_acc"], "_is_test": False})

    # 18 duplicate retry order rows (same order_id, older updated_at)
    dup_samples = rng.sample(orders[:800], 18)
    for orig in dup_samples:
        dup = dict(orig)
        orig_dt = datetime.fromisoformat(orig["updated_at"])
        dup["updated_at"] = (orig_dt - timedelta(minutes=15)).isoformat()
        orders.append(dup)

    # 3. Payments (.xlsx) — 1:N installments (~24% orders split into 2-3 payments), dirty order_ref keys, 24 orphan payments
    payments: list[dict] = []
    pay_seq = 500001
    for idx, o in enumerate(canonical_orders):
        amt = o["order_amount"]
        if amt == 0:
            continue
        o_day = date.fromisoformat(o["order_date"])
        # Corrupt ~45% of order_ref keys to require cleaning (strip ORD-, lowercase, whitespace)
        raw_ref = o["order_id"]
        mod = idx % 10
        if mod in (0, 1, 2):
            raw_ref = o["order_id"].replace("ORD-", "")  # stripped prefix
        elif mod == 3:
            raw_ref = f"  {o['order_id'].lower()} "
        elif mod == 4:
            raw_ref = f"ord_{o['order_id'].replace('ORD-', '')}"

        # Leave ~3% positive orders partially unpaid to create real reconciliation shortfall
        effective_amt = amt
        if amt > 0 and idx % 33 == 0:
            effective_amt = round(amt * 0.85, 2)

        if amt > 0 and idx % 4 == 0:
            # 1:N installment split (2 or 3 settlements)
            parts = 3 if idx % 12 == 0 else 2
            remaining = effective_amt
            for p_i in range(parts):
                p_amt = round(effective_amt / parts, 2) if p_i < parts - 1 else round(remaining, 2)
                remaining -= p_amt
                p_day = min(end_day, o_day + timedelta(days=p_i * 7 + rng.randint(0, 2)))
                payments.append(
                    {
                        "payment_id": f"PAY-{pay_seq}",
                        "order_ref": raw_ref,
                        "pay_date": p_day.isoformat(),
                        "pay_method": rng.choice(["对公转账", "支付宝企业", "银联在线"]),
                        "paid_amount": p_amt,
                        "settlement_status": "settled",
                    }
                )
                pay_seq += 1
        else:
            p_day = min(end_day, o_day + timedelta(days=rng.randint(0, 3)))
            payments.append(
                {
                    "payment_id": f"PAY-{pay_seq}",
                    "order_ref": raw_ref,
                    "pay_date": p_day.isoformat(),
                    "pay_method": rng.choice(["对公转账", "支付宝企业", "银联在线"]),
                    "paid_amount": effective_amt,
                    "settlement_status": "settled" if effective_amt > 0 else "refund_settled",
                }
            )
            pay_seq += 1

    # 24 orphan payment records (no corresponding order_id in raw_orders)
    for k in range(24):
        p_day = rng.choice(valid_days)
        payments.append(
            {
                "payment_id": f"PAY-{pay_seq}",
                "order_ref": f"LEGACY-{80000 + k}",
                "pay_date": p_day.isoformat(),
                "pay_method": "历史对公补录",
                "paid_amount": round(rng.uniform(3000, 15000) / 100.0) * 100.0,
                "settlement_status": "settled",
            }
        )
        pay_seq += 1

    # 4. Entitlements (.csv) — active periods, 15 planted overlaps, 4 future start dates
    entitlements: list[dict] = []
    ent_seq = 900001
    last_end_by_acc_prod: dict[tuple[str, str], date] = {}
    planted_overlaps = 0

    for idx, o in enumerate(canonical_orders):
        if o["order_amount"] <= 0:
            continue
        acc = o["_canonical_acc"]
        prod = o["product_line"]
        o_day = date.fromisoformat(o["order_date"])
        duration = rng.choice([30, 60, 90])

        key = (acc, prod)
        prev_end = last_end_by_acc_prod.get(key)
        if prev_end and prev_end >= o_day:
            if planted_overlaps < 15:
                # Intentional overlap!
                s_dt = max(o_day, prev_end - timedelta(days=rng.randint(5, 20)))
                planted_overlaps += 1
            else:
                # Non-overlapping sequential renewal kept before today (2026-11-23)
                s_dt = min(prev_end + timedelta(days=1), date(2026, 10, 15))
                if s_dt <= prev_end:
                    # Pick an alternate product slot to avoid unintended overlap
                    alt_prod = next((p for p in products if p != prod), prod)
                    prod = alt_prod
                    s_dt = o_day
        else:
            s_dt = o_day
        e_dt = s_dt + timedelta(days=duration - 1)
        last_end_by_acc_prod[(acc, prod)] = max(last_end_by_acc_prod.get((acc, prod)) or e_dt, e_dt)

        # Small discount/coupon variance on ~5% entitlements
        ent_amt = o["order_amount"]
        if idx % 20 == 0:
            ent_amt = round(ent_amt * 0.95, 2)

        entitlements.append(
            {
                "entitlement_id": f"ENT-{ent_seq}",
                "order_id": o["order_id"],
                "account_id": acc,
                "product_line": prod,
                "start_date": s_dt.isoformat(),
                "end_date": e_dt.isoformat(),
                "entitlement_amount": ent_amt,
                "seats": rng.choice([20, 50, 100, 200, 500]),
            }
        )
        ent_seq += 1

    # Guarantee at least 15 explicit overlaps if random distribution yielded fewer
    extra_idx = 0
    while planted_overlaps < 15 and extra_idx < len(entitlements):
        base = entitlements[extra_idx]
        extra_idx += 7
        s_dt = date.fromisoformat(base["start_date"]) + timedelta(days=15)
        e_dt = date.fromisoformat(base["end_date"]) + timedelta(days=30)
        entitlements.append(
            {
                "entitlement_id": f"ENT-{ent_seq}",
                "order_id": base["order_id"],
                "account_id": base["account_id"],
                "product_line": base["product_line"],
                "start_date": s_dt.isoformat(),
                "end_date": e_dt.isoformat(),
                "entitlement_amount": 0.0,
                "seats": base["seats"],
            }
        )
        ent_seq += 1
        planted_overlaps += 1

    # 4 anomalous future-start entitlements (starting in 2027)
    for f_i in range(4):
        src = canonical_orders[f_i * 11]
        entitlements.append(
            {
                "entitlement_id": f"ENT-{ent_seq}",
                "order_id": src["order_id"],
                "account_id": src["_canonical_acc"],
                "product_line": src["product_line"],
                "start_date": f"2027-0{f_i + 1}-01",
                "end_date": f"2027-12-31",
                "entitlement_amount": 12000.0,
                "seats": 100,
            }
        )
        ent_seq += 1

    # Write CSV files
    def write_csv(path: Path, rows: list[dict]) -> None:
        with path.open("w", newline="", encoding="utf-8") as f:
            writer = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            writer.writeheader()
            writer.writerows(rows)

    write_csv(output_dir / "raw_accounts.csv", accounts)
    write_csv(output_dir / "raw_orders.csv", orders)
    write_csv(output_dir / "raw_entitlements.csv", entitlements)

    # Write raw_payments.xlsx
    wb = Workbook()
    ws = wb.active
    ws.title = "payments"
    pay_cols = list(payments[0].keys())
    ws.append(pay_cols)
    for r in payments:
        ws.append([r[c] for c in pay_cols])
    wb.save(output_dir / "raw_payments.xlsx")

    manifest = {
        "seed": seed,
        "files": {
            "raw_accounts": "raw_accounts.csv",
            "raw_orders": "raw_orders.csv",
            "raw_payments": "raw_payments.xlsx",
            "raw_entitlements": "raw_entitlements.csv",
        },
        "row_counts": {
            "raw_accounts": len(accounts),
            "raw_orders": len(orders),
            "raw_payments": len(payments),
            "raw_entitlements": len(entitlements),
        },
        "planted_issues": {
            "test_accounts": len(test_account_ids),
            "duplicate_order_rows": 18,
            "negative_refund_orders": 35,
            "zero_trial_orders": 20,
            "order_date_gap": ["2026-04-12", "2026-04-13", "2026-04-14"],
            "orphan_payments": 24,
            "planted_entitlement_overlaps_min": planted_overlaps,
            "future_entitlements": 4,
            "pii_columns": ["raw_accounts.contact_email"],
        },
    }
    (output_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


if __name__ == "__main__":
    out = Path(__file__).resolve().parent / "data"
    info = generate_dataset(out)
    print(json.dumps(info, ensure_ascii=False, indent=2))
