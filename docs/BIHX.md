# BIHX v3 文档约定

`.bihx` 是可编辑的 ZIP 看板，MIME 类型为 `application/vnd.biharness.dashboard+zip`。**项目管理会话与文件，文档管理数据、视图、卡片和建模日期。** 打开项目、浏览文件或启动普通会话不会创建项目级 DuckDB。打开看板不需要自备模型服务。

## 外部数据和分享

从看板预览菜单或「数据与视图」打开 **管理外部数据**。选择文件与表，指定看板内的表名。支持 DuckDB（含多 schema）、SQLite（`.db`、`.sqlite`、`.sqlite3`）表或视图，Excel（`.xlsx`、`.xlsm`）工作表，以及 CSV、TSV、Parquet、JSON、JSONL 和 NDJSON。原文件只读，数据物化在当前看板的私有缓存中，不自动跟随原文件变更。

例如 `orders` 来自 `sales.xlsx`，`mart_total` 是对 `orders` 的汇总。可以逐个源调整，或用「全部导入看板」一次设置所有源，再正常保存或另存为：

| 方式 | 包含什么 | 收件人能做什么 |
| --- | --- | --- |
| 仅引用 `reference`（默认） | 文件名、工作表名、表结构和 SQL；无该源的数据行、派生视图结果或相关查询结果 | 先看其他卡片，重连文件后恢复缺少数据的卡片 |
| 表快照 `snapshot` | 已引用的表及可用的派生表，以 Parquet 保存 | 离线交互、重新计算 SQL；不包含其他未选的工作表 |
| 完整原文件 `file` | 表快照和一份完整源文件，同一文件多张表只打包一次 | 离线交互；从压缩包取出原文件还可查看其中未引用的数据 |

- **完整原文件可能包含未使用的表、隐藏工作表和其他敏感信息。** 表快照也包含全部行和列。仅引用仍会保留作者写入的文字、静态行、HTML、图片、SQL 和筛选默认值；分享前请检查这些内容。
- 从多个源追加的表，仅当所有源都允许打包时才保存其表快照；跨源视图遵循相同原则，任一上游仅引用时不保存下游结果。改回「仅引用」后再次保存可移除内嵌数据，不删除原文件或本机可用快照。此前另存或分享的副本不会改变。
- 对动态 SQL、读取表的宏等无法可靠分析依赖的视图，只要看板仍有仅引用的数据，就不打包该视图及其下游结果。收件人重连后，需检查并显式重建这类视图。
- 管理页预估未压缩运行时、快照和完整原文件的总大小。默认达到 200 MB 时提醒，可在设置调整；解压后硬上限 4 GiB。最终大小取决于 ZIP 压缩、页面资源和查询结果等。
- 另一设备打开看板时不会按文件名自行访问磁盘。缺失源对应的卡片显示「待重连」，其他卡片照常工作。可以单独指定文件或选择目录按同名文件批量重连；重连会按原有表名、工作表及追加顺序重新读取。字段、类型、契约或查询检查失败时保留原快照，不发布半成品。
- HTML 脚本写入的数据集沿用所有来源的分享限制。收件人重连后，未打包的脚本结果需要重新生成。
- 手动「刷新」只更新本机草稿，不写回源文件或看板。首次保存指定路径；随后普通保存与另存为均沿用管理页选择。保存先写入临时 ZIP 并校验再替换目标；草稿版本变化、原文件被移动或被其他程序修改时返回冲突。

## 数据、卡片与本地状态

- 普通项目的草稿位于 `.bih/documents/<document_id>/`；独立看板在用户数据目录下有单独的草稿、会话和缓存。同一项目的不同看板可以有同名表和视图。项目根目录的 `workspace.duckdb` 不自动成为看板数据源。
- 文件预览不等于建表。正式引用时 `replace` 替换，`append` 按列名追加，刷新按原顺序重放，不重复追加。没有完整来源的老快照需先用完整数据替换再追加。
- 视图使用单条 DuckDB `SELECT` / `WITH` 定义，支持 `-- @grain:`、`-- @parent:`、`-- @conserve:`、`-- @description:` 等契约头。`strict` 校验失败时保留原模型。日期宏使用看板自己的 `data_date`。重建按依赖顺序进行，变更流通知变化的数据集；只改卡片样式不触发数据重查。
- `dashboard.json.widgets` 是扁平数组。节点 `id` 在文档内唯一，`parent_id` 省略时为根节点，指向 `card` 或 `layout` 容器时是子节点。同级顺序取数组顺序，子节点不必紧邻父节点。拒绝重号、缺失父节点、循环及超过 32 层的树。跨项目操作时用 `project_id + document_id + widget_id` 定位节点。选中父卡片包含其子树，选择子节点不向上冒泡。卡片/布局容器保留至少 8px 内边距作为引用命中区域，旧 BIHX 中更小的值会在读取时归一化。卡片版本和文档版本不能混用。
- 页首是唯一的固定根卡片（`hero_card: true`），与分区卡片（`section_card: true`）不同。打开旧看板时生成稳定 ID，不写回原件；ID 冲突时自动加后缀，请以 `document_read` 的实际 ID 为准。可通过 `widget_patch` 修改 `title`、`subtitle`、`org_badge`、`caliber_note`、`data_range` 和 `style`，文字自动与页面元数据同步。页首不能移动、复制、删除或添加子项。Studio 预览和原始看板均可长按主标题约半秒后引用该卡片。
- 图片在包内按内容摘要去重。HTML 通过隔离的 iframe 显示，是否信任在本机决定，不能通过 BIHX 文件传递授权。离线页面上的临时交互只修改内存，不会把更改写回原文件。

### 自定义 HTML 卡片

预设组件不能表达所需交互时，可使用 `type: "html"`，在 `html` 字段内写入 HTML、内联 CSS 和脚本。脚本在用户确认当前代码后运行，通过 `window.bih` 操作当前看板，不需要访问 Studio API：

| 用途 | 接口 |
| --- | --- |
| 读卡片、数据与结构 | `getBoard()`、`getNode(id)`、`getData(id?)`、`query(querySpec, filters?)`、`getModel()` |
| 共享筛选和看板内事件 | `getFilters()`、`setFilters(patch)`、`on(event, handler)`、`emit(event, detail)` |
| 编辑卡片 | `updateNode(id, patch, revision)`、`createNode(spec, revision)`、`editTree(action, id, options)` |
| 写数据与 SQL 视图 | `writeDataset(name, rows, revision)`、`upsertView(name, selectSQL, revision)` |

更新单卡使用 `getNode(id)` 的版本，树操作还会用到节点的 `subtree_revision`。新建卡片和写数据分别读取 `getBoard()` 和 `getModel()` 的版本。写入后重新读取版本，遇到冲突不要盲目重试。建议在用户明确操作后才写入。**主窗口中经你信任的脚本可读取并修改当前看板草稿**，仍须显式保存。离线 WASM 中的修改仅保留在当前页面的内存中。

## 独立窗口与实时同步

在看板预览右上角点「在独立窗口打开看板」↗，把窗口拖到副屏。主窗口自动收起预览，点「展开预览」可继续编辑。再次打开同一看板会聚焦已有窗口，不同看板可并排展示。

- **固定显示同一份草稿。** 窗口按 `project_id + document_id` 绑定，支持尚未保存的草稿。切换主窗口的项目、会话或看板不会切换副屏。展示窗口不创建会话，不改变 BIHX 格式，也不会保存 `.bihx` 文件。
- **同步编辑，独立筛选。** 主窗口、CLI 或 MCP 对这份草稿的卡片、布局和数据改动会同步到副屏。外部源文件变更后仍需刷新草稿。新窗口从看板默认筛选值开始，各窗口的临时筛选互不影响。
- **在主窗口编辑和授权。** 展示窗口里的受信任 HTML 卡片可以查询数据、调整本窗口筛选，不能通过 `window.bih` 修改卡片树、写入数据集或更新视图。若显示「HTML 卡片尚未获准运行」，请先在主窗口检查代码并授权，再重新打开展示窗口。

关闭展示窗口不影响主窗口。桌面版关闭最后一个主窗口时仍会检查未保存内容和后台任务，确认退出后所有展示窗口一起关闭。

## ZIP 内容

| 路径 | 内容 |
| --- | --- |
| `manifest.json` | `format: BIHX`、`version: 3`、`runtime: 1`、文档 ID、保存时间、数据集清单（名称、列、类型、`embedded`）及各内容文件的 SHA-256 摘要 |
| `dashboard.json` | 页面、日期、筛选、节点 ID 与父子关系、布局、查询、样式；不含本机项目 ID |
| `sources.json` | `sources` 数组：`source_id`、`filename`、`mode`、`tables` 和可选的 `embedded_path`。绑定项含看板 `table_name`、从 0 开始的追加顺序 `order`、可选 `source_schema` / `source_table` / `sheet_name` / `null_strings`。`html_dependencies` 记录脚本写入结果与来源表的关联。不携带源文件本机绝对路径 |
| `sources/<source_id>.<ext>` | 仅 `file` 模式，按源去重；SQLite 通过一致性备份包含已提交的 WAL 数据 |
| `datasets/<name>.parquet` | 仅 `embedded: true` 的表或视图快照 |
| `model.json`、`views/<name>.sql` | 建模日期、视图依赖和契约、冻结清单、所需宏、血缘，以及可编辑视图的原始 SQL |
| `assets/<sha256>.<ext>` | 图片，支持 PNG、JPEG、GIF、WebP、AVIF |
| `snapshot.json` | 筛选默认值、按节点 ID 索引的查询结果或缺失提示、主题和自定义组件定义 |
| `index.html`、`runtime/` | 相对路径入口、JS、CSS、DuckDB WASM、Worker 和 Parquet 解码器；不是独立的单文件 HTML |

压缩包不包含本机会话、模型凭据或看板私有 DuckDB。打开时从可用的 Parquet 快照构建运行库，不执行包内视图定义和宏。显式刷新或修改模型时才重算视图，使用本机启用且与包内定义匹配的宏。内容摘要用于检查文件损坏，不代表发行人签名。

兼容 BIHX v1/v2，显式保存写入 v3。旧包内已有的数据快照保留；v1 不虚构视图定义。旧 `page.json` 可以通过复制旧看板迁移，明确选定关系，原始文件与数据库保留。

## HTTP、CLI 和 MCP

`POST /api/projects/{pid}/documents` 接收 `title` 和可选的 `datasets`、`widgets`、`legacy`。独立打开使用 `POST /api/documents/open` 和 `{"path":"/path/to/report.bihx"}`。再传 `project_id` 即可使用项目相对路径或 `@挂载目录/file.bihx`。下表路径相对于 `/api/projects/{pid}/documents/{did}`，修改时传最新 `revision` 防止覆盖其他会话，版本冲突为 HTTP 409。

| 操作 | 请求或结果 |
| --- | --- |
| `GET /canvas/display` | 读取指定草稿的页面、版本、主题、组件、指标树和 `change_cursor`，不读取会话。文档不存在时返回 404 |
| `POST /query_all` | 传 `{"active_global_filters":{}}`，将空对象替换为本窗口实际应用的筛选值，按卡片 ID 返回查询结果 |
| `GET /changes/stream?after={change_cursor}` | 从快照游标订阅当前文档的 SSE 变更流。按 ID 更新卡片和布局，数据变更时重查受影响的卡片。收到 `reset` 或 `page` 事件时重新加载快照 |
| `GET /model` | `revision`、`relations`、`views`、`lineage`、`missing`、`frozen` 等 |
| `GET /external` | 数据源、连接及本机缓存状态、打包方式、预估大小、提醒阈值与文档版本 |
| `POST /external/inspect` | `{"path":"sales.duckdb"}`，返回可选表和建议的看板表名 |
| `POST /external/add` | `{"path":"sales.duckdb","tables":[{"source_schema":"main","source_table":"orders","table_name":"orders"}],"revision":"…"}` |
| `POST /external/pack` | `{"mode":"snapshot","source_ids":["src_…"],"revision":"…"}`，不传 `source_ids` 表示全部 |
| `POST /external/relink` | `{"source_id":"src_…","path":"new.csv","revision":"…"}` 或 `{"directory":"new_dir","revision":"…"}` |
| `POST /external/refresh` | `{"source_ids":["src_…"],"revision":"…"}`，不传 `source_ids` 表示全部 |
| `POST /ingest` | `{"source":"actual.csv","table_name":"orders","mode":"replace","revision":"…"}`，支持 `sheet_name`、`source_table`、`source_schema` |
| `POST /views` | `{"view_name":"mart_total","sql_text":"SELECT SUM(amount) AS total FROM orders","strict":true,"revision":"…"}` |
| `GET /widgets/{id}`、`PATCH /widgets/{id}` | 更新传 `{"revision":"组件版本","patch":{"title":"月度差异"}}` |
| `POST /refresh` | 按文档级别刷新源和模型 |
| `POST /save` | 文档 `revision`，首次保存传 `path`。正常保存不要传 `datasets`；兼容旧接口，显式传 `datasets` 可缩小范围，依然遵循数据源的打包方式。已允许打包的视图缺少上游时仅保留冻结结果 |

```sh
bih board create -p demo --title '订单汇总'
# 将 document_id 赋给 DOC
bih board external "$DOC" -p demo --inspect sales.duckdb
bih data ingest sales.duckdb -p demo --document-id "$DOC" --table orders --source-table orders
bih board external "$DOC" -p demo --pack snapshot
# 将最新 revision 赋给 REV
bih board save "$DOC" "$REV" -p demo --path totals.bihx
```

MCP 服务端默认关闭。启用后，通过 `document_create` / `document_open` 取得文档 ID。它们默认向该项目已打开的 Studio 主窗口请求预览，可用 `session_id` 指定会话，或传 `reveal=false` 静默操作。`preview_requested=true` 仅表示请求已发出。MCP 不会启动桌面应用，也不会新建或切换副屏窗口。

`document_external` 的 `action` 支持 `status`、`inspect`、`add`、`relink`、`relink_directory`、`refresh`、`pack`。`relink` 传只含一个 ID 的 `source_ids` 和 `path`，`relink_directory` 传目录 `path`。`document_model` 读取模型，`data_ingest`、`source_materialize`、`view_upsert`、`view_list` 均可指定 `project_id` 和 `document_id`。通过 `document_refresh` 刷新、`document_save` 显式保存。
