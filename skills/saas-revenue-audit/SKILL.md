# Skill: `saas-revenue-audit` — B2B SaaS 订阅三账核对与经营指标规范

## 适用场景
当分析对象包含 B2B SaaS 订阅订单（`orders`）、实付结算流水（`payments`）、权益生效期（`entitlements`）及企业主数据（`accounts`）时启用本 Skill。

## 必查 6 大业务坑点（Phase 1 稽核清单）
1. **脏关联键失配**：支付系统或财务流水经常丢失订单前缀（如 `ORD-20260001` 变为 `20260001`）、混杂大小写或首尾空格。必须使用 `saas_clean_order_id()` 与 `saas_clean_account_id()` 标准化后碰撞。
2. **一单多笔实付导致的 `1:N` 膨胀**：企业分期付款、尾款补缴会让 `orders JOIN payments` 行膨胀（常见 1.1x–1.5x），直接对订单金额 `SUM` 会严重虚高！必须先将 `payments` 按标准订单号预聚合到订单粒度后再左关联。
3. **同步重试导致的重复订单主键**：检查 `order_id` 是否存在完全重复或金额覆盖的重复行，建模前需按 `updated_at` / 状态优先级去重并在 `@conserve` 中记录剔除量。
4. **退单冲红与 0 元试用单混算**：
   - `order_amount < 0` 或 `order_type = 'refund'` 为退单冲红；计算 **毛 GMV** vs **净 GMV** 必须明确口径。
   - `order_amount = 0`（试用/赠予单）不得计入「付费企业数」和「客单价 ARPU」分母。
5. **测试账号污染**：企业 ID 以 `TEST`、`QA`、`DEMO` 开头或企业名含 `测试`/`内部` 时，默认建议剔除并在 Phase 1 门禁向分析师确认。
6. **权益区间重叠与未来生效期**：同一 `(account_id, product_line)` 在相邻周期续费或人工补单时可能出现 `[start_date, end_date]` 重叠，直接按天摊销 MRR 会重复确认收入；务必运行 `skill run saas-revenue-audit:check_entitlement_overlap`。

## 注入 SQL 宏（`macros.sql`）
- `saas_clean_order_id(raw_id)`: 统一去空格、大写、补齐 `ORD-` 前缀。
- `saas_clean_account_id(raw_id)`: 统一去空格、大写。
- `saas_is_test_account(account_id, account_name)`: 布尔值，判断是否为测试/内部演示账号。
- `saas_is_paid_order(order_amount, order_status)`: 布尔值，判断是否为正向已付费订单（不含 0 元试用与退单）。

## 标准非可加经营指标公式（Phase 2 语义查询层执行）
- **毛 GMV**：`SUM(CASE WHEN gross_amount > 0 THEN gross_amount ELSE 0 END)`
- **净收入（Net Revenue）**：`SUM(net_amount)`（毛额 - 退单冲红）
- **付费企业数（非可加）**：`COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END)`
- **客单价 ARPU（非可加）**：`SUM(net_amount) / NULLIF(COUNT(DISTINCT CASE WHEN is_paid_order THEN account_id END), 0)`
- **实付回款率（非可加）**：`SUM(paid_amount) / NULLIF(SUM(net_amount), 0)`
