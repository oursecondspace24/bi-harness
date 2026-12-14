# BIHX v1 文档约定

`.bihx` 是 ZIP 格式的看板文档，MIME 类型为 `application/vnd.biharness.dashboard+zip`。在 Studio 打开可编辑副本，无需联网调用模型；独立打开的文件不依赖原始数据库。

| 路径 | 内容 |
| --- | --- |
| `manifest.json` | `format: BIHX`、`version: 1`、`runtime: 1`、文档 ID、保存时间、数据表和字段清单、文件 SHA-256 摘要 |
| `dashboard.json` | 页面、筛选、组件数组及各自的 ID、布局、查询和样式；不写入本机项目 ID |
| `datasets/<name>.parquet` | 所选表或视图物化后的全量快照，不做列裁剪 |
| `snapshot.json` | 默认筛选值和组件查询结果，以及所引用的自定义主题和组件定义 |
| `index.html`、`runtime/` | 预览入口、JS、CSS、DuckDB WASM、Worker 和本地 Parquet 解码器 |

包中没有会话日志、模型配置或本地刷新绑定。内容摘要用于发现文件损坏，不是发行人签名；只打开可信来源的文件。`index.html` 使用相对路径加载资源，不是独立的单文件报告；不要直接双击解压后的 HTML 代替 Studio。

## 生命周期

1. **创建**：从项目选择数据集后建立本地快照。`dashboard_draft` 可以省略组件 ID，由程序生成；同一文档内 ID 唯一。同一项目内的草稿独立保存页面、数据和变更历史。
2. **编辑**：以 `widget_id` 索引组件，组件指纹是 `widget_patch` 的版本。查询依赖与展示样式分开；增量事件按文档和游标消费，样式修改不触发整页重查。组件版本与 `document_save` 使用的文档版本不可混用。
3. **刷新**：仅为绑定原项目表的草稿手动执行。从同一事务读取所选表，比较快照摘要，检查字段与类型，成功后切换快照。数据源缺失或字段不兼容时保留旧快照。独立打开的文件没有原项目绑定。
4. **保存**：首次选择目标路径，已有文件可显式保存或另存。先生成临时 ZIP 校验后替换文件。如果草稿版本或磁盘文件已变更，则报告冲突，保留当前草稿。遇到冲突先另存和比较，避免丢失他人改动。
5. **分享**：包内含所选数据集的明细、查询及默认结果。若部分字段不能交付，应预先制作裁剪或脱敏视图并选择该视图，不要只隐藏图表上的列。

## 本地 API 示例

项目 API 前缀为 `/api/projects/{project_id}`。`POST /documents` 接收 `title`、`datasets` 和可选的 `widgets`。以 `/documents/{document_id}` 为前缀，`GET /overview` 获取页面与版本，`GET /widgets/{id}` 获取一个组件，`PATCH /widgets/{id}` 接收：

```json
{"revision": "组件当前版本", "patch": {"title": "月度差异"}}
```

`POST /refresh` 更新已绑定的草稿。`POST /save` 传入 `revision`（文档当前版本）与首次保存的 `path`。独立打开使用 `POST /api/documents/open`，请求体为 `{"path":"/path/to/report.bihx"}`；如需在某个项目内打开，另传 `project_id`。版本冲突返回 HTTP 409。
