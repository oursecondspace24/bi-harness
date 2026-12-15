# BI Harness Studio 3.2.1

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
- **文件**：在「设置 → 项目与目录」更改默认目录，或为当前项目添加其他可读写目录。右侧资源栏默认收起。输入 `@` 可引用主目录、附加目录中的文件或文件夹。路径引用不会自动附上全部内容；助手可按需调用工具读取。看板卡片通过卡片自身的引用操作添加。
- **布局**：「设置 → 外观与布局」支持跟随系统、浅色、深色、强调色、界面与代码字号、密度、分栏宽度及重置。看板与导出的报告使用自身主题。
- **模型**：「设置 → 模型与服务商」整合默认 API、服务商、模型刷新和批量测速。会话底部可直接切换模型和思考强度；设置中可为每个服务商模型配置上下文窗口容量。上下文占用和 token 数是估算值，窗口容量未配置时按模型名称估算。测速会发送固定短提示并产生真实 API 请求。API 地址与凭证保存在本机配置中。

**本地运行不等于模型离线。** 对话、必要的项目上下文和工具结果会发给选定的服务商。手动 API 配置保存在本机 JSON 文件中，不是系统钥匙串。请勿将配置、会话日志或业务数据提交到公开仓库。

### 命令与技能

输入 `/` 查看当前可用命令。以下是常用入口：

| 命令 | 用途 |
| --- | --- |
| `/grill-me`、`/plan`、`/goal` | 逐题澄清需求、确认计划后执行、跟踪目标与验证结果 |
| `/btw`、`/compact` | 旁路提问，不写入主会话；压缩上下文，保留原始日志 |
| `/models`、`/tasks`、`/skills` | 配置模型、查看任务、列出可用技能 |
| `/dashboard`、`/gap`、`/profile`、`/trend` | 生成看板、分析差异、检查数据质量、查看趋势 |
| `/breakdown`、`/reconcile`、`/funnel`、`/retention` | 贡献拆解、对账、漏斗、留存 |

「设置 → 技能」支持从本地目录、HTTPS ZIP、`SKILL.md` 直链或 Git 仓库安装。先预览来源、版本和附带脚本，再确认安装。技能默认全局生效，也可限定当前项目。可逐项停用，也可关闭「启用外部技能」，暂时只保留内置技能。只安装可信来源的技能。

Agent loop 每轮向模型发送一次请求；一次模型响应可以包含多个工具调用，工具结果会进入下一轮上下文。长任务可持续运行至模型完成或用户停止；系统会在上下文接近阈值时自动压缩较早的对话，并保留追加式会话日志和已完成的操作。运行时间与 API 调用量取决于任务内容。

### 会话、撤回与权限

同一项目可有多个并行会话，每个会话内串行执行。会话日志 `sessions/<session_id>/events.jsonl` 只追加事件，SQLite 用作索引。普通项目的运行数据在 `.bih/` 下；旧版 `chat_history.json` 可读入默认会话，原文件保留。

- **撤回**只适用于尚未开始的排队消息。系统追加撤回事件，不把该指令送入模型上下文。排队支持路径和组件引用，暂不支持图片。
- **停止**会保留已完成的操作，后续排队项暂停，可撤回后重发。停止不会回滚文件、数据库和外部调用。看板改动可按变更组撤销，项目代码建议另用 Git 管理。
- 权限优先级为**临时会话 → 项目 → 全局**。「默认权限」对写入、执行和外部工具请求确认；「自动审批」放行常规写入，删除和执行等仍需确认；「完全访问」允许以当前系统用户权限跨目录读写并执行命令。技能安装仍需确认。终端和 Python 不是操作系统级隔离环境。

## 创建和分享 BIHX 看板

一个项目可以包含多份 `.bihx`，每个看板独立管理数据集、视图、组件和建模日期。会话可绑定或切换看板；独立打开 `.bihx` 时使用单独的本地草稿和会话。

1. 从「预览操作 → 管理外部数据」选择文件和表，支持 DuckDB、SQLite、Excel、CSV、JSON、Parquet 等。文件预览不会建表；添加引用后，表才进入当前看板的私有数据缓存。不同看板可以使用同名表。
2. 例如，将两份文件导入为 `actual` 和 `budget`，然后发送：

   ```text
   /gap 按月份、区域分别汇总 actual 和 budget 的金额。以预算为基准，展示实际金额、
   差额、差异率和未匹配项。预算为零时不计算差异率。先生成看板草稿。
   ```

3. 分享前在「管理外部数据」逐个或批量决定打包范围：**仅引用**（默认，不附源表或相关派生结果）、**表快照**（附已引用表的全部行列）或**完整原文件**（另附整个源文件，可能包含未使用的表和隐藏工作表）。收件人可在同一入口重连缺失数据。文字、图片和手工写入的静态内容不会因为设为「仅引用」而被移除。
4. 核对数据与口径后显式保存（`Ctrl/⌘ + S`）或另存为（`Ctrl/⌘ + Shift + S`）。手动刷新仅重读本机绑定、重算视图、更新草稿，不写回源文件。若只需展示，可以改导出静态 HTML；交互式 HTML 可用 WASM 导出。导出或分享前请另行检查其中的数据。

[BIHX v3](docs/BIHX.md) 是 ZIP 格式，包含看板定义、HTML/CSS/JS/WASM 运行时、所需图片和用户选择打包的数据，不打包会话或本机来源绑定。v1/v2 文件可继续打开，下次显式保存写为 v3。旧项目的 `page.json` 可复制为草稿，保留原页面与数据库。

### 编辑、引用与原始看板

- 点击「编辑布局」或按 `Ctrl/⌘ + E` 后选择卡片，使用工具栏「@ 引用」发到对话中，不需要右键。父卡的移动、复制和删除作用于整棵子树；选子卡不会选中父卡。内边距为零时也可通过「卡片层级」选中。
- 选中卡片后可从更多菜单「导出 PNG」或将截图「附到对话」。在看板预览工具栏点「原始看板」隐藏应用和编辑控件，按 `Esc` 返回。
- 可嵌入自定义 HTML。只有手动信任当前代码后脚本才会运行；改动代码后须重新确认。脚本可读写当前看板草稿，只允许运行你信任的内容。离线报告中的脚本改动不会写回原文件。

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

MCP 客户端、服务端和新添加的外部服务默认关闭。在「设置 → MCP」中可分别启用。服务端启用后，可复制页面生成的 MCP 接入文本给其他 Agent；也可选择已启用的技能，生成仅限本机访问、10 分钟后过期的安装文本。配置只包含本机可执行文件与数据目录路径，不包含模型密钥。外部客户端可通过 `document_model`、`widget_get`、`widget_patch`、`document_refresh` 和 `document_save` 操作看板。

Studio、CLI 与 MCP 需指向同一份项目数据。`BIH_WORKSPACE` 指向运行资源根目录，`BIH_DATA_DIR` 指向项目数据目录，`BIH_HOME` 指向用户配置目录。

## 测试、打包与更新

先按上文构建前端，再运行：

```sh
(cd bi-shell && npm test)
python -m pytest -q
cargo check --manifest-path src-tauri/Cargo.toml --locked
```

安装 Chrome 后可加 `BIH_TEST_BROWSER=1` 运行 Python 测试，以验证离线筛选、HTML 卡片和 Agent 看板截图。桌面构建需 Rust 和 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。macOS 本地打包并安装：

```sh
python -m pip install -e '.[desktop]'
(cd bi-shell && npm ci)
python packaging/macos.py
```

脚本每次构建生成 `./releases/BI-Harness-Studio_<版本>_<架构>.dmg`，验证签名和镜像、运行后端冒烟测试，再安装到 `~/Applications/BI Harness Studio.app`。它不会启动应用，也不会上传产物；本地 ad hoc 签名不用于正式发布。

[CI 检查](.github/workflows/ci.yml) 和 [桌面构建](.github/workflows/release.yml) 仅支持手动触发 `workflow_dispatch`，推送代码不会运行。构建矩阵配置了 macOS arm64 / Intel、Windows x64、Linux x64，默认只上传构建产物。选择 `signed_draft` 并在 `release` 环境配置更新公钥、签名私钥及密码后，工作流才会生成 `latest.json` 和发布草稿，仍需人工审核发布。

桌面版可在「设置 → 关于」手动检查更新。源码默认未配置正式公钥，不能直接安装更新；首次启用需安装带正确公钥的构建。派生项目还需修改 `src-tauri/tauri.conf.json` 中的更新地址。更新签名不等于 Apple 公证或 Windows 代码签名。

## 许可

[Apache License 2.0](LICENSE)
