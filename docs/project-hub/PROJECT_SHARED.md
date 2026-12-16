---
alias: "BI Harness"
display_name: "BI Harness"
status: active
owners: []
updated_at: "2026-12-16T23:36:00+08:00"
policies: []
---

# BI Harness

## 1. 项目描述与目标

### 背景
本地分析项目需要在数据探查、口径确认、建模、看板维护和报告交付之间保留同一份可复核的上下文。

### 核心边界
项目维护 DuckDB 本地运行时、声明式看板协议、Studio 桌面和网页客户端、CLI、MCP 及 HTML 导出。业务指标由各分析项目的口径账本和确认记录定义，本项目不另立业务指标口径。不替代上游取数、授权或业务确认。

### 一句话定位
以项目和多会话为中心的独立原生 API 助手，附带可编辑和离线交付的 BI 看板。

## 2. 核心指标与业务口径

| 指标/术语名称 | 英文标识/别名 | 口径定义与计算逻辑 | 数据/接口来源 | 更新时间 |
|---|---|---|---|---|
| 看板组件版本 | revision | 单个组件规范的规范化 JSON 内容指纹，写入时用于识别冲突，不是业务数据版本。 | page.json、组件接口 | 2026-12-14 |
| 已应用筛选 | active_global_filters | 全局、分区、筛选条的当前生效值；未应用的输入不计入导出。 | Studio 查询和导出接口 | 2026-12-14 |
| 画布变更组 | group_id | 手动编辑按一次提交分组；同轮 Agent 的组件修改共用任务 ID，部分失败保留已成功步骤。 | 本地画布变更日志 | 2026-12-14 |

## 3. 使用方案与接入说明

- [开源仓库](https://github.com/oursecondspace24/bi-harness)，Apache-2.0。按根目录 `README.md` 构建，`.venv/bin/bih serve --port 8765` 启动 Web。模型使用独立 API；在「设置 → 模型与服务商」维护接口与模型。保留已保存的 API 地址，不读取外部客户端配置，也不调用外部 CLI Agent。MCP 客户端和服务端默认关闭，启用客户端后仍需逐项开启外部服务。
- 普通目录运行时为 `.bih/`，旧项目沿用原目录布局。会话日志 `sessions/<sid>/events.jsonl` 仅追加，SQLite 索引可重建。排队消息可以撤回；运行中停止保留已完成的结果，不自动回滚或重试。
- [多屏展示](../../README.md#多屏展示)：从预览栏打开独立展示窗口，固定订阅指定项目和看板的草稿变更，筛选条件各自独立。主窗口可切换项目或会话；打开 `.bihx` 文件进行独立编辑与副屏展示是两种操作。详见 [BIHX 接口](../BIHX.md#独立窗口与实时同步)。
- 旧 `page.json` 可复制为草稿。每份看板草稿单独保存页面、数据快照和组件变更日志。MCP 使用 `document_read`、`widget_get`、`widget_patch` 和 `document_save`，按文档 ID 和组件 ID 定向编辑，区分组件与文档 revision，不再依赖外部工单。
- [BIHX v3](../BIHX.md) 采用 ZIP 封装 HTML、CSS、JS、WASM、页面及所需资源。外部数据默认仅引用；可逐源选择所用表的完整快照或整个原文件。依赖未附带数据的结果不自动分享，发布前仍须检查手工内容。刷新只更改草稿，正式文件须显式保存。`examples/actual-vs-budget.bihx` 是本地合成示例，未发布到仓库。

## 4. 项目进度与里程碑

### 已完成阶段
- 两阶段分析流程、项目记忆、语义查询、数据集文档、Snapshot 和 WASM 导出；旧看板副本测试覆盖 5 份看板和 64 个组件。
- Studio 3.0.0：会话优先界面、多服务商模型中心、权限分级、规划与并行只读子任务、BI 技能、多看板本地编辑、组件增量更新和分组撤销。干净副本通过 80 项 Python 测试、26 项前端测试、前端构建与 Rust 检查。浏览器在禁用外网时通过双表看板筛选重算验证。

### Studio 3.1.0 迭代
- Studio 3.1.0 已完成项目/会话导航、统一自绘控件、API 服务商/模型/思考强度选择、设置页、路径索引、MCP 服务端默认关闭、BIHX v2、追加式会话日志及撤回处理。项目可含多个会话和 BIHX 文档，资源树默认收起。CLI/MCP 项目发现包含已知项目、最近文件夹和 standalone BIHX。
- macOS arm64 本地非发布构建包含独立后端，已用空用户目录验证 Python、DuckDB、BIHX 保存/打开/组件查询。更新签名仅做临时签名测试。GitHub 检查与桌面构建仅允许手动触发，当前未运行；未发布 Release 或标签。

### Studio 3.2.0 迭代

- BIHX v3 外部数据引用/快照/完整原文件打包、源表重连、SQLite WAL 一致性备份、HTML 脚本数据依赖和图片资产去重。默认不携带外部行，动态 SQL 或读表宏依赖无法确定时保守省略派生结果。
- 扁平卡片树 `parent_id`、稳定 ID、父子选择规则、原始看板视图、受信任 HTML 双层隔离、离线 WASM 临时修改、卡片 PNG/浏览器预览和模型视觉能力检查。
- 外部 Skill 短时本机 ZIP 下载文本、独立 MCP 页面和单服务缓存失效；macOS arm64 本地打包脚本写入 `./releases` 并安装到 `~/Applications`，不自动启动。

### Studio 3.2.1 迭代

- 统一为单一原生 API Harness；移除多 Agent 编排和独立 Claude API 模式，保留本地 API 地址导入、MCP 接入文本和可撤销 Skill 分享。
- 支持任意位置插入 `/plan`、`/grill-me`、`/goal`，长任务自动压缩上下文并持续运行；可配置默认引导或排队发送、快捷键临时切换和队列直接发送。
- BIHX 旧版 section 标题可按稳定卡片 ID 引用；修复外部原文件副本丢失时的状态检查，并限制关键 JSON 元数据读取大小。
- 复审修复：异常结束时将已接收但未应用的补充指令留在追加式会话记录并明确提示；定向卡片任务可读取运行中补充引用的安全路径；技能分享包过滤凭据文件；BIHX 导入校验 section 卡片标记并确保根组件仍被容器包裹；卡片/布局内边距最低为 8px，保留引用命中区域。

### Studio 3.2.2 至 3.2.7

- 服务商与模型设置统一管理。输入区显示上下文用量、容量来源和自动压缩阈值；任务记录可查看服务商返回的思考摘要、终端命令、执行状态与问答。澄清、计划和审批共用输入区。
- 支持直接打开 BIHX 文件、恢复原件失联的本地草稿、引用看板页首卡片。MCP 可用 `document_open` 或 `document_create` 请求已连接的主窗口预览，`preview_requested` 只表示请求已发出。

### Studio 3.2.8

- 新增独立看板展示窗口。同一项目与文档复用窗口，不同看板可并排展示。展示窗口从 `GET /api/projects/{pid}/documents/{did}/canvas/display` 获取快照和游标，再通过文档变更流增量更新，不切换会话，不新增 BIHX 文件格式版本。
- 展示窗口可直接关闭。最后一个主窗口退出时仍会检查未保存内容和后台任务，确认退出后关闭全部展示窗口。

### Studio 3.2.9

- 正文开头、中间和末尾均可用 `/gap` 等已启用技能。同条消息按名称去重加载，任务运行期间带技能的消息独立排队。输入区可直接选择思考强度，模型默认值按服务商和模型保存，会话选择优先。
- 输入区上方显示实际步骤、轮次、完成数和耗时。执行记录保留脱敏的 SQL、命令、Python 代码或路径以及结果，思考摘要取决于服务商返回的可见文本。
- 授权和问答仍在输入区完成。事件流延迟时按任务和序号补取记录，侧栏标记待授权会话，窄窗口下自动收起遮挡的普通预览。授权等待 5 分钟超时后，当前操作不执行，结束本轮并暂停队列。重新发起后才可继续。

### Studio 0.2.10（安全加固与交互稳定化）

- **本地服务与桌面安全**：本地 HTTP 强制 `Host`/`Origin`/`Sec-Fetch-Site` 与写接口 `application/json` 校验，阻断跨站 `text/plain` CSRF 与 DNS Rebinding；阻止向不同 `base_url` 转发已保存 API Key，支持无密钥本地模型接口（Ollama/vLLM/LM Studio）；预览/导出改用短时单次票据与 `sandbox` CSP，不再把 `?token=` 暴露给 HTML 页面；子进程清洗敏感环境变量；Tauri 启用严格 CSP、拆分主窗口与副屏窗口 capabilities，并对 `open_external_url` 做协议白名单校验。
- **BIHX / 导出 / 沙箱 / 审批修复**：HTML/WASM 导出严格排除 BIHX v3 仅引用表并返回 `omitted_datasets`；修复含缺失视图的 `.bihx` `/overview` 崩溃与 `run_python` matplotlib 保存崩溃；封堵 `delete_path("@extra/.")`、`-- @conserve:` SQL 注入、`set_insight`/`catalog`/`context`/MCP 路径遍历与实际解压字节 ZIP 炸弹；拆分审批桶（`data_exec`/`python_exec`/`shell_exec`），`terminal_run`/`fs_delete`/`skill_install`/`external_pack` 与目录外操作禁止本会话自动放行，切回 `strict` 时清除服务端已授权类别。
- **高频前端与桌面体验**：修复流式强制滚底、`@` 普通句子误拦截、断连 1s 无限重试、选模型弹窗不关闭、`/btw` 暗色对比度与 `sanitize.ts` 吞链接文本；修复 `MemoryWorkspace` 跨项目串写、原始看板无可见退出入口与吃审批、独立副屏遇 `notice` 白屏、`WidgetInspector` 防抖丢改动、IME 回车误触发以及 Tauri 关闭/退出未就绪或卡死死锁。
- **原生 Rust 后端全量重构与打包切换**：在 `rust/` 下以 7 个无环 Crate（`bih-core`、`bih-db`、`bih-page`、`bih-domains`、`bih-agent`、`bih-mcp`、`bih-server`）全量重写原 Python 后端，静态链接 DuckDB 2.0.1 与 SQLite，完整对齐 HTTP/SSE 路由、`DocumentScope`、52 个原生 JSON-RPC 2.0 stdio MCP 工具、BIHX v3 打包及 4 档思考强度（`low`/`medium`/`high`/`xhigh`）；`packaging/build.py` 移除 PyInstaller 切换为 `cargo build --release --bin bih-server`（arm64 单二进制 58.10 MiB、冷启动 402 ms、DMG 43.89 MiB）；`py run` / `run-python` / `skill_run` 保留按需宿主 `python3` 消毒子进程桥接。
- **验证记录（0.2.10）**：Rust 后端 Release 测试 17/17、Vitest 189/189、Tauri 12/12 + 12/12、Python 过渡 pytest 304 通过（6 跳过）、`packaging/smoke.py` 在挂载 DMG 与已安装 `~/Applications/BI Harness Studio.app` 双轮 PASS、已安装版 `bih-server mcp` stdio 52 工具实测 PASS。

### 验证与下一步
- 2026-12-15，3.2.0：隔离 HOME、启用真实 Chrome 的 Python 回归 188 通过，前端 68 项通过；TypeScript、生产构建、Rust 检查通过。macOS arm64 DMG 写入 `./releases`，镜像与安装副本均通过后端冒烟测试，已本地安装、未启动桌面应用。PNG 原生保存对话框和 WKWebView 仍需手动验证。
- 2026-12-16，3.2.1：最终回归 203 通过、3 跳过；前端 82 项通过；TypeScript、生产构建和 Rust 编译通过。macOS arm64 DMG 经镜像验证，DMG 与安装副本的后端冒烟检查均通过，已安装到 `~/Applications/BI Harness Studio.app`，未启动桌面应用。产物：`releases/BI-Harness-Studio_3.2.1_arm64.dmg`。
- 3.2.8（`1607bca`）：Python 与浏览器 288 项、前端 162 项、Rust 8 项通过。Chrome 双窗口覆盖未保存草稿、窗口复用、宽窄布局和同名卡片跨文档隔离。macOS arm64 的 DMG 与安装副本均通过后端冒烟检查，包括 MCP 改标题后展示快照和变更流的一致性。
- 3.2.9 的 Python 与浏览器测试 299 项、前端 180 项、Rust 8 项通过。Chrome 使用合成数据和模拟网关，在授权推送故意延迟的情况下验证正文末尾选择技能、强度参数、窄屏授权、切换会话恢复和 SQL 只执行一次。
- 待实机验证：物理双屏拖动与全屏、Finder 文件关联、多个主窗口和展示窗口同时打开时的退出确认，以及 Intel macOS / Windows / Linux 安装与回归。正式更新需要配置生产签名，另做安装到升级的全链路测试。

## 5. 当前卡点与跨项目依赖

<!-- 暂无已登记的上游依赖或跨项目阻塞。 -->

## 6. 口径变更与共识记录

| 日期 | 变更内容 | 决策人/来源 | 影响项目 | 生效时间 |
|---|---|---|---|---|
| 2026-12-14 | 单组件引用只调整目标实例；涉及共享逻辑须另行确认。Studio 导出以已应用筛选为准，命令行未传覆盖值时保留默认值。 | Studio 2.0 设计与实现 | BI Harness | 2026-12-14 |
| 2026-12-14 | 采用原生 API，不再兼容外部工单；看板只显式保存，会话撤回与看板撤销分离。 | Studio 3.0 设计与实现 | BI Harness | 2026-12-14 |
| 2026-12-15 | BIHX v2、项目/会话导航和设置页完成；CLI/MCP 可发现 standalone BIHX；组件 SQL 依赖驱动增量刷新，文档审计隔离快照与 artifacts。 | Studio 3.1 设计与实现 | BI Harness | 2026-12-15 |
| 2026-12-15 | BIHX v3 外部源默认仅引用，按需打包；卡片用稳定 ID 与树结构选择、引用和定向更新；外部集成可停用。 | Studio 3.2 设计与实现 | BI Harness | 2026-12-15 |
