# 差异分析

先调用 `dataset_schema` 了解已选表和字段。若仅有本地文件，先确认范围并用 `data_ingest` 导入选中数据。关键口径有歧义时调用 `ask_user_choice`，不猜测业务定义。

核实左右数据、业务键、时间、粒度及基准方。先按键分别聚合，检查重复、空键和关联放大，再 FULL OUTER JOIN 区分仅左/仅右/均匹配；不能将缺失等同零。列出两边总额、差额 B-A、差异率 (B-A)/NULLIF(A,0)、趋势、贡献拆解及未匹配计数。将两张原始表都放入 datasets，自定义查询的 extra_views 包含另一张表。

本地计算并复核结果，说明筛选范围与不可比较的情况。不要输出原始敏感明细。
口径明确后直接创建看板草稿：先查 `schema_block`，再用 `dashboard_draft` 提交 title、datasets（仅用户指定的表或视图）和 widgets（结构化组件，ID 可省略）；不要调用 page_init 覆盖旧页面，不要手写 HTML，也不要自动保存正式文件。
