# BIHX v2 文档约定

`.bihx` 是可编辑的 ZIP 看板，MIME 类型为 `application/vnd.biharness.dashboard+zip`。**项目管理会话与文件，文档管理数据、视图、组件和建模日期。** 无需自备 DuckDB 数据库或模型服务。只打开项目、浏览文件或开启普通会话不会创建看板数据库。

## 数据归属

- 新建草稿时，BI Harness 自动分配文档 ID、私有 DuckDB 缓存和变更历史。同一项目的不同看板可以有同名表和视图，彼此不覆盖。普通项目的本机草稿位于 `.bih/documents/<document_id>/`；独立打开的文件在用户数据目录下有独立草稿、会话与缓存。项目根目录有 `workspace.duckdb` **不代表**它是旧版 BI Harness 项目。
- 文件预览不等于建表。正式导入选择 CSV、Excel 工作表、Parquet 或 JSON；数据进入当前草稿。`replace` 替换，`append` 按列名追加。基础表、视图结果都物化到本机快照中；用视图编辑器保存单条 DuckDB `SELECT` / `WITH` 定义，不直接改缓存。
- 视图支持 `-- @grain:`、`-- @parent:`、`-- @conserve:`、`-- @description:` 等契约头，`strict` 模式下契约不通过会保留原模型。日期宏使用看板自己的 `data_date`。建模按依赖顺序重算受影响的视图；缺失上游、循环依赖及查询失败会阻止发布。
- 手动刷新按本机文件绑定重新读取基础表，再重算视图并检查字段与类型。多个源按原顺序重放，不重复追加。将新数据追加到没有原始来源绑定的快照时，不会把追加文件误当作整个数据源。可用完整文件替换同名表来重建绑定。刷新不会自动保存 BIHX 文件。
- 切换快照时，已打开的查询可继续读旧版本，新查询使用新版本；变更流仅通知发生变化的数据集。组件由 `document_id + widget_id` 定位。只改样式不触发数据重查，组件版本与文档版本不能混用。

## 选择保存范围

例如看板组件引用 `mart_totals`，它从 `orders` 聚合而来：

| 保存时选择 | 收件人可以做什么 |
| --- | --- |
| `orders` 和 `mart_totals` | 离线查看明细与汇总，编辑视图 SQL 并重新计算 |
| 仅 `mart_totals` | 用冻结的汇总结果继续绘图。包内没有 `orders` 明细，也没有该视图的 SQL |
| 仅 `orders` | 组件直接引用了未选择的 `mart_totals`，拒绝保存，原文件不变 |

每个选中的数据集都包含**所有行和列**，包括图表上隐藏的字段。视图缺少直接依赖时，保留该视图结果而不携带其 SQL、未选择的上游表或关联血缘。依赖冻结结果的下游视图仍可基于该结果编辑。选择保存范围不会删除作者本机草稿中的表。交付前请检查所选数据、文字、SQL 和默认结果；如只需展示，请使用静态 HTML 快照。

## 压缩包内容

| 路径 | 内容 |
| --- | --- |
| `manifest.json` | `format: BIHX`、`version: 2`、`runtime: 1`、文档 ID、保存时间、数据表、字段清单和文件 SHA-256 摘要 |
| `dashboard.json` | 页面、数据日期、筛选、组件 ID、布局、查询和样式；不写入本机项目 ID |
| `datasets/<name>.parquet` | 选中的完整表或视图结果快照 |
| `model.json` | 日期、可编辑视图的依赖及契约、冻结清单、所需宏定义、所选数据之间的血缘 |
| `views/<name>.sql` | 可编辑视图的原始 SQL（保留契约头与日期宏） |
| `snapshot.json` | 默认筛选值、组件查询结果、所引用的自定义主题和组件定义 |
| `index.html`、`runtime/` | 预览入口、JS、CSS、DuckDB WASM、Worker 和本地 Parquet 解码器 |

压缩包不包含会话、模型凭据、DuckDB 缓存和本地来源绑定。**打开和导出不会执行包内视图定义或宏**，而从 Parquet 快照构建临时运行库。显式刷新或修改建模时才重新计算视图；只使用本机启用且与包内定义匹配的宏。不满足条件时保留快照。内容摘要用于发现损坏，不是发行人签名；只打开可信来源的文档。`index.html` 使用相对路径加载资源，不能当成单文件 HTML 直接交付。

- 首次保存选择目标路径，后续可显式保存或另存。先生成并校验临时 ZIP，再替换目标文件；草稿版本变化、外部修改或原文件被移走时返回冲突。解压后大小上限为 4 GiB。
- BIHX v1 文件可继续打开。v1 中物化的数据集按快照表导入，不虚构视图定义；下次显式保存写入 v2。旧版 `page.json` 可通过“复制旧看板”迁移，明确选择要复制的关系，保留原始文件和数据库。未选上游的视图仅保留快照。

## HTTP / CLI / MCP

`POST /api/projects/{pid}/documents` 接收 `title` 和可选的 `datasets`、`widgets`、`legacy`，不选数据即可创建空白草稿。`POST /api/documents/open` 接收 `{"path":"/path/to/report.bihx"}`；另传 `project_id` 可使用项目相对路径或 `@挂载目录/file.bihx`。下表中的路径都相对于 `/api/projects/{pid}/documents/{did}`：

| 操作 | 请求 |
| --- | --- |
| `GET /model` | 返回 `revision`、`relations`、`views`、`lineage`、`selected_datasets`、`frozen` 等 |
| `POST /ingest` | `{"source":"actual.csv","table_name":"orders","mode":"replace","revision":"…"}`；Excel 可传 `sheet_name` |
| `POST /views` | `{"view_name":"mart_totals","sql_text":"SELECT SUM(amount) AS total FROM orders","strict":true,"revision":"…"}` |
| `GET /widgets/{id}`、`PATCH /widgets/{id}` | 更新时传 `{"revision":"组件版本","patch":{"title":"月度差异"}}` |
| `POST /refresh` | 可传文档 `revision`，只更新草稿 |
| `POST /save` | 传文档 `revision`、首次保存的 `path` 和可选的 `datasets`。省略选择时沿用上次范围；冲突为 HTTP 409 |

```sh
bih board create -p demo --title '订单汇总'
# 将上一步返回的 document_id 赋给 DOC，数据源相对项目根目录。
bih data ingest actual.csv -p demo --document-id "$DOC" --table orders
bih view upsert mart_totals -p demo --document-id "$DOC" --sql-file totals.sql
bih board model "$DOC" -p demo
# 将最新 revision 赋给 REV；下例只交付汇总结果。
bih board save "$DOC" "$REV" -p demo --path totals.bihx --dataset mart_totals
```

MCP 默认为关闭。手动开启后，通过 `document_create` / `document_open` 取得文档 ID，`document_model` 读取模型，`data_ingest`、`source_materialize`、`view_upsert`、`view_list` 等操作均可指定 `project_id` 和 `document_id`。使用 `document_refresh` 刷新，`document_save` 显式保存。传入最新版本以避免覆盖其他会话的修改。
