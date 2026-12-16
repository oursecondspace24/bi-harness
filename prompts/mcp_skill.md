## 连接 BI Harness

安装技能不会自动接入 MCP。先检查当前 Agent 是否能调用 BI Harness 的 `project_list`。若工具不可用或服务端已关闭，暂停数据操作，请用户在 BI Harness「设置 → MCP」开启 **BI Harness MCP 服务端**、保存更改，把「复制接入配置」得到的配置加入本机 Agent 并重新连接。无需开启外部 MCP 客户端。按当前 Agent 实际显示的工具前缀调用。

## 选择项目和看板

1. 调用 `project_list` 核对项目和 `project_id`。若项目、数据范围或业务口径不明确，先在对话中向用户确认。
2. 打开已有 `.bihx` 时，调用 `document_open`，传入 `project_id` 和项目内或已挂载的 `path`。不要解压、另起 HTTP 服务或用浏览器打开。失败时说明原因，不要改建空白看板。`preview_requested` 只表示已请求显示；Studio 未运行时请用户手动打开。
3. 使用已有草稿时，用 `document_list` 选定目标。确需新建时，用 `document_create` 传入 `project_id` 和 `title` 创建草稿；普通文件先建空草稿，不把文件名当作 `datasets`。新建和打开默认都会向该项目已连接的 Studio 窗口请求预览，可用 `session_id` 指定会话；用户要求后台处理时传 `reveal=false`。
4. 后续文档操作都传入同一个 `project_id` 和返回的 `document_id`。先用 `document_read` 查看页面、`document_model` 查看关系、字段和文档 `revision`。

## 分析与制作

- 对用户选定的本地数据文件，用 `data_ingest` 逐个导入同一草稿，指定 `source` 和不冲突的 `table_name`。按需用 `view_upsert` 建立汇总视图。每次写入模型时传入最新文档 `revision`，完成后重新核对模型。
- 按需用 `audit_discover`、`audit_reconcile` 核对关联和差异。只报告已验证的结果；仅有字段结构时不要推断数值，不输出原始敏感明细。
- 制作看板时先用 `schema_block` 查询目标 `block_type`。新增组件用 `widget_upsert`，传入新的 `widget_id` 和完整 `spec`。修改已有组件先用 `widget_get` 读取实际 ID 对应的组件，再用 `widget_patch` 提交该组件的 `revision` 和 `patch`。发生冲突时重新读取、核对，不强行覆盖。
- 用 `document_read` 复核草稿。仅在用户明确要求保存时，用最新的**文档** `revision` 调用 `document_save`，首次保存还需确认 `path`。不要把组件版本当作文档版本。
