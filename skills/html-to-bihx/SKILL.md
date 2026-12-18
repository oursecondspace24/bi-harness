# HTML 看板拆解为 BIHX 卡片 / 子卡片树

将单文件 HTML 看板（或 `.bihx` 中包裹整页的巨型 `type: "html"` 卡片）按照**原始视觉排版与模块层级**拆解为规范、可右键引用、可独立编辑与动态筛选的 BIHX 卡片/子卡片树。

## 核心原则

1. **禁止整页塞进单张 `type: "html"` 卡片**：原始 HTML 中的每个顶层视图、业务分区、KPI 组、图表、表格和口径说明，都必须成为 BIHX 树中独立的卡片或子卡片节点，使每张卡片与子卡片均可独立右键引用、截图、拖拽、检查与局部修改。
2. **混合优先（原生结构化组件为主 + 轻量 HTML 子卡兜底）**：
   - 优先转换为 BIHX 原生数据组件，数据直连 DuckDB 结构化表/视图并联动顶部 `global_filters`。
   - 仅当原生组件无法表达特定交互或视觉（如多级点击下钻、自定义转化链条卡、自定义胶囊进度条、复合分群卡片）时，使用**轻量纯 HTML/CSS/SVG** 的 `type: "html"` 子卡。
   - **严禁在多张 `type: "html"` 子卡中重复内联 ECharts / Chart.js 等 MB 级库**：所有常规与复杂 ECharts 图表统一交由 BIHX 原生图表组件或 `echarts_custom`（复用 Studio 内置 ECharts 实例，静态 JSON + `$palette.N` 语义色板，禁止硬编码颜色和 JS 函数字符串）。
3. **100% 复刻原始布局骨架与数字口径**：忠实还原原 HTML 的视图切换、分区顺序、栅格列宽与口径定义，拆分后必须对核心指标做逐项核数。

---

## 执行流程（5 步）

### Step 1：盘点原 HTML 布局树与数据源

先读取原 HTML（或用工具检查现有 `.bihx` 中的 `dashboard.json` / 数据集），梳理并列出完整清单：

1. **顶层视图与导航**：是否存在顶栏 Tab 切换（如「流量分析 / 存量盘点 / 年度明细」）或锚点分区（①②③…）。
2. **分区与栅格结构**：记录每个分区的行排列与列占比（如通栏 `12`、双栏 `6 + 6`、非对称 `5 + 7` 或 `4 + 8`、三列 `4 + 4 + 4`）。
3. **全局筛选与卡内局部切换**：
   - 顶栏全局筛选（日期范围、快捷周期、业务线/渠道/模式/支付方式等）。
   - 卡片内局部切换（如三级/四级、GMV/订单、首购/复购、自填规模/实际成员、行业下钻等）。
   - 口径说明弹窗或脚注。
4. **数据载体形态**：定位内联 JSON、分片表（如 `deal_snapshot`）、静态 JS 数组或外部 CSV/Parquet/SQL 文件，核对基准数字（如原页默认周期的 GMV、订单数、去重企业数、转化率、续费率等）。

若需求中未明确输出路径、是否保留备份或局部切换的取舍，先调用 `ask_user_choice` 简短确认，不凭空猜测。

### Step 2：数据解包与 DuckDB 结构化建模

- **杜绝把数 MB 原始 JSON 字符串打包塞进单个分片表让前端 JS 硬算**。
- 将原 HTML 内联 JSON / 分片快照 / 明细文件拆解为语义清晰的 DuckDB 结构化基础表或视图（例如订单明细表、续费表、日级注册/Cohort 表、行业/规模画像表、存量盘点表等），通过 `data_ingest` / `view_upsert` 写入当前看板文档。
- 保留可下推筛选的公共维度列（如 `pay_date`、`dept_l3`、`sales_mode`、`payment_mode`），使 `{{filters}}`、`{{dim_filters}}`、`{{date_start}}`、`{{date_end}}` 在在线 DuckDB 与离线 DuckDB-WASM 中行为完全一致。
- 拆分并验数完成后，可移除已无引用的巨型原始 JSON 分片表，显著减小 `.bihx` 体积并加速打开。

### Step 3：按原始布局映射为 BIHX 卡片 / 子卡片树

先调用 `schema_block` 核对目标组件字段规范，按以下映射表构建树结构：

| 原 HTML 元素 | BIHX 目标组件 | 布局与关键配置 |
| --- | --- | --- |
| 页首标题 / 副标题 / 口径角标 | `__bih_hero`（固定 `hero_card: true`） | 仅维护页级 `title`、`subtitle`、`org_badge`、`data_date`、`data_range`、`caliber_note`，勿再叠第二层页首卡 |
| 顶栏全局筛选条 | `global_filters` | `date_range`（含常用 `presets` 如本月/近30日/今年/全量）+ `select` / `multi_select`，绑定 `filter_bindings` |
| 顶栏多主视图切换 | 顶层 `type: "card"` + `layout: "tabs"` | 每个主视图为一张子 `card`（`layout: "stack"` 或 `"grid"`，`show_title: false`） |
| 业务分区（①②③…） | 嵌套 `type: "card"` + `layout: "grid"` | 设置 `span: 12`、清晰 `title` 与 `caliber_badge`；切忌用未命名 root 包裹触发冗余的 `00 核心概览` |
| 并排子卡片（`g-2` / `g-5-7`） | 父 `card` 下的子组件 | 按 12 列栅格设 `span: 6`+`6` 或 `5`+`7`，通栏设 `span: 12` |
| 顶部 KPI 指标组 | `kpi_strip` | `columns: 4` / `3`，配置 `items`（`format`、`featured`、`secondary_field`、`footnote`） |
| 趋势图 / 双轴图 | `trend_dual_axis` | `left_series` / `right_series`（字段名用 `field`、`name`、`chart_type`） |
| 构成占比 / 堆叠柱 / 面积图 | `stacked_breakdown` | `chart_mode: "bar" \| "percent_bar" \| "area"`，`series_field`+`y_field` 或 `value_fields` |
| 排行 / 水平条形对比 | `horizontal_bar` | 支持自带 `tabs` + `tab_field` 一卡切换多指标 |
| 转化漏斗 | `funnel_conversion` | `stage_field`、`value_field` |
| 分布直方图（如首购耗时） | `distribution_hist` | `bucket_field`、`count_field`、`percentiles` |
| 四象限 / 价值气泡矩阵 | `segment_matrix` | `label_field`、`x_field`、`y_field`、`size_field`、`category_field` |
| 二维交叉热力图 | `cohort_heatmap` | `row_field`、`col_field`、`value_field` |
| 明细表 / 交叉矩阵表 | `data_table` / `tree_matrix_table` | 配置 `columns`（`field`、`label`、`format`、`align`）与 `download_filename` |
| 卡片内双视角切换（三级/四级、GMV/订单等） | 嵌套 `type: "card"` + `layout: "tabs"` | 各视角作为独立子卡挂载在同张父卡下，保留完整切换且各自可被右键引用 |
| 定制交互（二级点击下钻、转化链条卡、自定义胶囊进度条、分层行动卡） | 轻量 `type: "html"` 子卡 | 仅用纯 HTML/CSS/SVG + 极简内联脚本；通过 `window.bih.getData()` / `window.bih.query()` / `window.bih.getFilters()` / `window.bih.on('data' \| 'filters', ...)` 驱动，调用 `window.bih.setHeight(...)` 自适应高度 |
| 指标口径说明弹窗 / 方法论注释 | `type: "card"` + `layout: "fold"` + `insight_markdown` | `default_open: false`，收敛全部口径红线与数据源说明，避免喧宾夺主 |

### Step 4：严格遵守组件契约与跨卡联动

- 所有节点必须具备稳定语义化 `id`（如 `sec_overview`、`w_kpi_core`、`w_trend_gmv`）与准确 `parent_id`，无悬空引用或环。
- 所有含 `sql_query` 的组件：
  - 仅允许只读 `SELECT` / `WITH`。
  - 涉及 `global_filters` 时正确使用 `filter_bindings` 与 `{{filters}}` / `{{dim_filters}}` / `{{date_start}}` / `{{date_end}}`。
  - 对于按全局快照口径统计且不受订单支付日/支付方式筛选影响的存量卡，显式设置 `ignore_filters: ["*"]` 并在 `subtitle` / `caliber_badge` 注明口径范围。
- 轻量 `type: "html"` 子卡不得引用外链 CDN（沙箱 CSP 为 `default-src 'none'`），且须用文本转义避免 XSS，同时响应 `window.bih.on('filters', ...)`。

### Step 5：全量查询验数与自检

构建看板草稿后，必须完成以下校验才算交付：

1. **零查询报错**：执行整板 `query_all`（分别用**默认全局筛选**与**切换筛选条件**各验证一次），确认每一张数据子卡均返回有效数据、零 SQL 报错、零空字段。
2. **口径核数**：将默认筛选条件下的核心指标（总额、订单数、去重企业数、转化率、续费率、存量总数等）与原 HTML 基准逐项比对，偏差为 0 或给出明确口径说明。
3. **卡片树与右键引用校验**：通过 `document_read` / `widget_get` 确认父子层级完整、无异常 `00` 包裹层，每张分区卡与子卡均可独立定位和引用。
4. **显式保存原则**：默认生成草稿供用户预览确认；仅当用户明确要求覆盖/另存 `.bihx` 时，先按需备份原文件，再显式调用 `document_save` 落盘。
