-- Shared reusable DuckDB SQL macros for BI Harness Studio.
-- Automatically loaded before executing `view upsert`.

CREATE OR REPLACE MACRO safe_div(num, den) AS (
    CASE WHEN den IS NULL OR den = 0 THEN NULL ELSE CAST(num AS DOUBLE) / CAST(den AS DOUBLE) END
);

CREATE OR REPLACE MACRO safe_rate_pct(num, den) AS (
    ROUND(100.0 * safe_div(num, den), 2)
);

CREATE OR REPLACE MACRO norm_key(val) AS (
    UPPER(TRIM(CAST(val AS VARCHAR)))
);

CREATE OR REPLACE MACRO norm_key_digits(val) AS (
    REGEXP_REPLACE(UPPER(TRIM(CAST(val AS VARCHAR))), '^(ORD|PAY|ACC|ENT)[-_ ]*', '')
);
