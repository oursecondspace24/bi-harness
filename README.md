# BI Harness Studio 3.1

一个以对话为主的本地项目助手。打开文件夹就能开始工作；需要分析数据时，再创建可编辑、可分享的 BI 看板。桌面版使用 Tauri，浏览器版共用 React 界面和 Python 后端。

助手直接调用 **Anthropic Messages** 或 **OpenAI Chat Completions** 兼容 API，不启动 Codex 或 Claude Code CLI，也不转发它们的斜杠命令。不配置模型仍可浏览文件、编辑看板和导出报告。

## 从源码启动

准备 Python 3.11+、Node.js 22 和 npm。在仓库根目录运行（macOS / Linux）：

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[dev]'
(cd bi-shell && npm ci && npm run build)
bih serve --port 8765
```

打开 [本地 Studio](http://127.0.0.1:8765)。Windows 可在 PowerShell 用 `.venv\Scripts\Activate.ps1` 激活环境，再进入 `bi-shell` 运行前端命令。开发服务器仅供可信的本机环境使用。

## 从对话开始

- **项目**：启动后直接进入聊天界面，优先打开上次可用项目，否则使用默认项目目录（初始为系统文档目录下的 `BI Harness` 文件夹）。左侧可新建项目、打开现有目录、搜索会话、置顶或归档。新聊天可选择项目，已有会话固定在所属项目内。
- **文件**：在「设置 → 项目与目录」更改默认目录，或为当前项目添加其他可读写目录。右侧资源栏默认收起。输入 `@` 可引用主目录、附加目录中的文件或文件夹，也可指定当前看板组件。路径引用不会自动附上全部内容；助手可按需调用工具读取。
- **布局**：「设置 → 外观与布局」支持跟随系统、浅色、深色、强调色、界面与代码字号、密度、分栏宽度及重置。看板与导出的报告使用自身主题。
- **模型**：「设置 → 模型与服务商」可使用 Claude Code 本地 API 预设，或手动添加兼容接口。支持刷新模型、搜索、收藏和批量测速。测速使用固定短提示，会产生真实 API 请求。会话中可分别选择主模型、执行模型和子任务模型；思考强度按模型能力显示，兼容接口识别不准时可手动指定支持的档位。

**本地运行不等于模型离线。** 对话、必要的项目上下文和工具结果会发给选定的服务商。手动 API 配置保存在本机 JSON 文件中，不是系统钥匙串。请勿将配置、会话日志或业务数据提交到公开仓库。

### 命令与技能

输入 `/` 查看当前可用命令。以下是常用入口：

| 命令 | 用途 |
| --- | --- |
| `/grill-me`、`/plan`、`/goal` | 逐题澄清需求、确认计划后执行、跟踪目标与验证结果 |
| `/swarm` | 确认分工和模型后并行处理只读子任务，主会话汇总并负责修改。默认并发 3、任务上限 8，可在「多 Agent」中调整 |
| `/btw`、`/compact` | 旁路提问，不写入主会话；压缩上下文，保留原始日志 |
| `/models`、`/tasks`、`/skills` | 配置模型、查看任务、列出可用技能 |
| `/dashboard`、`/gap`、`/profile`、`/trend` | 生成看板、分析差异、检查数据质量、查看趋势 |
| `/breakdown`、`/reconcile`、`/funnel`、`/retention` | 贡献拆解、对账、漏斗、留存 |

「设置 → 技能」支持从本地目录、HTTPS ZIP、`SKILL.md` 直链或 Git 仓库安装。先预览来源、版本和附带脚本，再确认安装。默认全局生效，也可限定当前项目；支持启停、更新和移除由应用安装的技能。只安装可信来源的技能。

### 会话、撤回与权限

同一项目可有多个并行会话，每个会话内串行执行。会话日志 `sessions/<session_id>/events.jsonl` 只追加事件，SQLite 用作索引。普通项目的运行数据在 `.bih/` 下；旧版 `chat_history.json` 可读入默认会话，原文件保留。

- **撤回**只适用于尚未开始的排队消息。系统追加撤回事件，不把该指令送入模型上下文。排队支持路径和组件引用，暂不支持图片。
- **停止**会保留已完成的操作，后续排队项暂停，可撤回后重发。停止不会回滚文件、数据库和外部调用。看板改动可按变更组撤销，项目代码建议另用 Git 管理。
- 权限优先级为**临时会话 → 项目 → 全局**。「默认权限」对写入、执行和外部工具请求确认；「自动审批」放行常规写入，删除和执行等仍需确认；「完全访问」允许以当前系统用户权限跨目录读写并执行命令。技能安装仍需确认。终端和 Python 不是操作系统级隔离环境。

## 创建和分享 BIHX 看板

一个项目可以包含多份 `.bihx`，每个看板独立管理数据集、视图、组件和建模日期。会话可绑定或切换看板；独立打开 `.bihx` 时使用单独的本地草稿和会话。

1. 在项目中预览 CSV、Excel、Parquet 或 JSON。预览不会建表。选择「导入看板」后，数据进入当前草稿，没有看板时按需创建。可在不同看板中使用同名表。
2. 例如，将两份文件导入为 `actual` 和 `budget`，然后发送：

   ```text
   /gap 按月份、区域分别汇总 actual 和 budget 的金额。以预算为基准，展示实际金额、
   差额、差异率和未匹配项。预算为零时不计算差异率。先生成看板草稿。
   ```

3. 核对数据与口径。手动刷新会按本机绑定重读来源、重算视图，**只更新草稿**。使用 `Ctrl/⌘ + S` 显式保存，`Ctrl/⌘ + Shift + S` 另存为。
4. 首次保存或另存时选择数据集。组件直接引用的表或视图必须选中。若选中汇总视图但省略其上游明细，文件只保留该视图的冻结结果，不包含明细或该视图的 SQL。

**每个选中的数据集都会打包全部行和列**，包括图表上未展示的字段。只需展示结果时，优先导出静态 HTML 快照；需要交互筛选时可导出 WASM 报告。

[BIHX v2](docs/BIHX.md) 是 ZIP 格式，包含看板定义、Parquet 数据、可移植的视图定义与依赖、默认结果及 HTML/CSS/JS/WASM 运行时，不打包会话或本机来源绑定。v1 文件可继续打开，下次显式保存写为 v2。旧项目的 `page.json` 可复制为草稿，保留原页面与数据库。

### CLI 与可选 MCP

组件通过 `document_id + widget_id` 定位。界面、CLI 与 MCP 共用版本检查；只改标题或样式不必重查整份看板。以下以已有项目 `demo` 为例，将变量替换为上一步读取的 ID 和版本：

```sh
bih board list -p demo
bih widget get -p demo --document-id "$DOC" --id "$WIDGET"
bih widget patch -p demo --document-id "$DOC" --id "$WIDGET" --revision "$WIDGET_REV" --patch '{"title":"实际与预算"}'
bih board model "$DOC" -p demo
bih board save "$DOC" "$DOC_REV" -p demo --path report.bihx
```

**组件版本与文档版本不同**。修改后先读取最新文档版本再保存。发生冲突时重新读取并核对，或另存为新文件。

MCP 客户端和服务端**分别默认关闭**。在「设置 → MCP」中按需启用：客户端可配置并发现受信任的 stdio 工具；服务端还需由外部客户端启动 `bih mcp`（默认 stdio）。外部客户端可通过 `document_model`、`widget_get`、`widget_patch`、`document_refresh` 和 `document_save` 操作看板，并非只读预览。

Studio、CLI 与 MCP 需指向同一份项目数据。`BIH_WORKSPACE` 指向运行资源根目录，`BIH_DATA_DIR` 指向项目数据目录，`BIH_HOME` 指向用户配置目录。

## 测试、打包与更新

先按上文构建前端，再运行：

```sh
(cd bi-shell && npm test)
python -m pytest -q
cargo check --manifest-path src-tauri/Cargo.toml --locked
```

安装 Chrome 后可选运行 `BIH_TEST_BROWSER=1 python -m pytest -q tests/test_export_dropdown.py`，检查内嵌 WASM 报告中的筛选交互。桌面构建需 Rust 和 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。以 macOS 本地非发布构建为例：

```sh
python -m pip install -e '.[desktop]'
python packaging/build.py
(cd src-tauri && ../bi-shell/node_modules/.bin/tauri build --config desktop.json --bundles app --no-sign)
APP='src-tauri/target/release/bundle/macos/BI Harness Studio.app/Contents'
python packaging/smoke.py "$APP/MacOS/bih-server" "$APP/Resources/runtime"
```

[CI 检查](.github/workflows/ci.yml) 和 [桌面构建](.github/workflows/release.yml) 仅支持手动触发 `workflow_dispatch`，推送代码不会运行。构建矩阵配置了 macOS arm64 / Intel、Windows x64、Linux x64，默认只上传构建产物。选择 `signed_draft` 并在 `release` 环境配置更新公钥、签名私钥及密码后，工作流才会生成 `latest.json` 和发布草稿，仍需人工审核发布。

桌面版可在「设置 → 关于」手动检查更新。源码默认未配置正式公钥，不能直接安装更新；首次启用需安装带正确公钥的构建。派生项目还需修改 `src-tauri/tauri.conf.json` 中的更新地址。更新签名不等于 Apple 公证或 Windows 代码签名。

## 许可

[Apache License 2.0](LICENSE)
