# BI Harness Studio — Shared Knowledge Index (`shared/INDEX.md`)

> 此文件为只读全局知识索引，仅能通过 `context propose` 提交草案并经人工审批合入后自动更新。

## 1. Common SQL Macros (`shared/macros.sql`)
- `safe_div(num, den)`: 安全除法，分母为 0 或 NULL 时返回 NULL。
- `safe_rate_pct(num, den)`: 安全百分比比率（0–100 刻度），保留 2 位小数。
- `norm_key(val)`: 去除前后空格并转大写，用于脏关联键标准化。
- `norm_key_digits(val)`: 提取编码核心数字与主体，剥离常见业务前缀（如 `ORD-`、`ACC-`、`PAY_`）。

## 2. Glossary (`shared/glossary/`)
- *(暂无审批合入条目 — 发现标准业务术语口径后请用 `context propose --type glossary` 提交)*

## 3. Entities (`shared/entities/`)
- *(暂无审批合入条目)*

## 4. Relations (`shared/relations/`)
- *(暂无审批合入条目)*

## 5. Known Data Traps (`shared/traps/`)
- *(暂无审批合入条目)*

## 6. Verified Findings (`shared/findings/`)
- *(暂无审批合入条目)*
