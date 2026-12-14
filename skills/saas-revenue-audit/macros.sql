-- Domain SQL macros provided by `saas-revenue-audit` skill.

CREATE OR REPLACE MACRO saas_clean_order_id(raw_id) AS (
    CASE
        WHEN raw_id IS NULL OR TRIM(CAST(raw_id AS VARCHAR)) = '' THEN NULL
        WHEN UPPER(TRIM(CAST(raw_id AS VARCHAR))) LIKE 'ORD-%' THEN UPPER(TRIM(CAST(raw_id AS VARCHAR)))
        ELSE 'ORD-' || REGEXP_REPLACE(UPPER(TRIM(CAST(raw_id AS VARCHAR))), '^ORD[-_ ]*', '')
    END
);

CREATE OR REPLACE MACRO saas_clean_account_id(raw_id) AS (
    CASE
        WHEN raw_id IS NULL OR TRIM(CAST(raw_id AS VARCHAR)) = '' THEN NULL
        ELSE UPPER(TRIM(CAST(raw_id AS VARCHAR)))
    END
);

CREATE OR REPLACE MACRO saas_is_test_account(account_id, account_name) AS (
    COALESCE(UPPER(TRIM(CAST(account_id AS VARCHAR))) SIMILAR TO '(TEST|QA|DEMO).*', FALSE)
    OR COALESCE(LOWER(CAST(account_name AS VARCHAR)) LIKE '%测试%', FALSE)
    OR COALESCE(LOWER(CAST(account_name AS VARCHAR)) LIKE '%内部%', FALSE)
    OR COALESCE(LOWER(CAST(account_name AS VARCHAR)) LIKE '%demo%', FALSE)
);

CREATE OR REPLACE MACRO saas_is_paid_order(order_amount, order_status) AS (
    COALESCE(order_amount, 0) > 0
    AND COALESCE(LOWER(TRIM(CAST(order_status AS VARCHAR))), '') NOT IN ('cancelled', 'void', 'trial', 'refunded')
);
