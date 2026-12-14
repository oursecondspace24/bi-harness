# BI Harness Studio 3

一个以项目和会话为中心的本地助手，也可以绘制和编辑可携带数据的 BI 看板。桌面端基于 Tauri，网页端使用相同的 React 界面和 Python 后端。模型通过 Anthropic Messages 或 OpenAI Chat Completions API 调用，不启动 Codex 或 Claude Code CLI，也不转发它们的斜杠指令。

不配置模型也可以编辑看板、查询本地 DuckDB、查看项目文件和导出报告。**本地运行不等于模型离线**：使用对话时，提示、相关项目上下文和工具结果会发送给选定的 API 服务商。

## 从源码启动

使用 Python 3.11+、Node.js 22 和 npm。在仓库根目录运行（以下为 macOS / Linux）：

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -e '.[dev]'
(cd bi-shell && npm ci && npm run build)
bih serve --port 8765
```

访问 [本地 Studio](http://127.0.0.1:8765)。请只在受信任的本机运行，勿把开发服务器暴露到网络。Windows 可在 PowerShell 使用 `.venv\Scripts\Activate.ps1` 激活环境，再分别进入 `bi-shell` 运行前端命令。

1. 打开一个本地项目目录或新建项目。左侧管理会话、文件和看板。普通开发或文档任务无需导入数据。
2. 在设置中选择 **Claude Code 本地 API**（读取本机 `~/.claude/settings.json` 中的 API 预设，不使用 CLI 登录态），或填写兼容接口。可添加多个服务商，刷新 `/v1/models`、搜索与收藏模型，并在会话中选择。手动批量测速会产生真实请求，使用固定短提示，不读取项目内容；没有 token 用量时不推算吞吐量。
3. 如需分析，可先导入 CSV、Excel 或 Parquet，也可让模型在确认后导入。对话中输入 `/` 查看可用命令。示例：

   ```text
   /gap 比较 actual 和 budget 两张表。按月份、区域分别汇总金额，以 budget 为基准，
   展示实际金额、差额、差异率和未匹配项；基准为 0 时不要计算差异率。先生成看板草稿。
   ```

   模型通过 `dashboard_draft` 提交结构化组件，由 Studio 打开草稿。先核对口径和所选数据，再显式保存为 `.bihx`。

## 会话与工具

| 命令 | 用途 |
| --- | --- |
| `/grill-me`、`/plan`、`/goal` | 逐题澄清；先只读规划再确认执行；按目标跟踪进度和验证 |
| `/swarm` | 确认分工和模型后并行执行只读子任务，主会话汇总并负责修改。默认同时运行 3 个，最多拆分 8 个，可配置 |
| `/btw`、`/compact` | 旁路快问，不写主会话；生成上下文摘要，不删除原始日志 |
| `/models`、`/tasks`、`/skills` | 管理接口、查看任务及已安装技能 |
| `/dashboard`、`/gap`、`/profile`、`/trend` | 看板、差异分析、数据体检、趋势 |
| `/breakdown`、`/reconcile`、`/funnel`、`/retention` | 贡献拆解、对账、漏斗、留存 |

- 一个项目可有多个会话。不同会话可同时运行，同一会话串行处理。**撤回仅适用于尚未开始的排队消息**，会追加撤回事件，不进入模型上下文。停止进行中的任务会保留已完成操作，后续排队项暂停，不自动回滚文件、数据库或外部调用。看板可用变更组撤销；项目代码建议自行用 Git 管理。
- 普通目录的运行数据放在 `.bih/`，旧项目仍用原目录布局。每个会话的 `sessions/<session_id>/events.jsonl` 只追加事件，SQLite 用于索引。旧 `chat_history.json` 可读入默认会话，原文件不覆盖。日志和模型设置属于本机数据，不应提交到仓库。
- 可选规划模型 → 执行模型编排，失败时最多两次纠正。多模型会产生额外 API 调用，授权前请核对服务商和发送内容。
- 权限优先级为临时会话、项目、全局。默认 **Request** 要求确认写入、执行和外部工具；**Auto** 可自动执行常规写入，删除、执行等仍需确认；**Full** 可直接使用当前系统用户可用的本地工具，包括终端，不等于提权。只对可信项目使用。终端和 Python 不是操作系统级隔离环境。

## 看板与增量更新

`.bihx` 是可编辑的 ZIP 文档。一个项目可有多个文档，也可以直接打开单个文件；独立打开使用单独的本地会话。项目草稿和已保存文件分离，刷新只更新草稿，保存才写回文件。使用 `Ctrl/⌘ + S` 保存，`Ctrl/⌘ + Shift + S` 另存。旧 `page.json` 可复制为草稿。需要只读交付时，也可选择单文件 HTML 快照或 WASM 导出。

**`.bihx` 包含所选数据集的全部行和列**，包括未在图表中出现的字段。请先按交付范围准备数据集。只分享展示结果时优先使用快照 HTML。格式、刷新和冲突处理见 [BIHX v1](docs/BIHX.md)。

组件使用 `document_id + widget_id` 定位。UI、CLI 和 MCP 共用组件修改与版本检查，样式修改不重复执行数据查询。示例：

```sh
bih board list -p demo
bih board open report.bihx -p demo
bih widget get -p demo --document-id "$DOC" --id "$WIDGET"
bih widget patch -p demo --document-id "$DOC" --id "$WIDGET" --revision "$WIDGET_REV" --patch '{"title":"实际与预算"}'
bih board list -p demo  # 修改后重新获取文档版本，不是组件版本
bih board save "$DOC" "$DOC_REV" -p demo --path report-v2.bihx
```

### 可选 MCP

MCP Client 和 MCP Server **分别默认关闭**。Client 在设置中启用后可配置、发现并调用受信任的 stdio 工具。Server 需先在设置中启用，再在外部客户端配置 `bih mcp`（默认 stdio）。启用后应将客户端视为受信任的本地工具操作者，不要将其当作只读预览。

- `document_list` / `document_create` / `document_read`：定位草稿并获取文档版本。
- `widget_get` → `widget_patch`：传项目 ID、文档 ID、组件 ID、组件 `revision` 和 `patch`。不再依赖旧版工单。
- `document_refresh` 仅刷新有本地绑定的快照；`document_save` 需要当前文档 `revision`。遇到冲突请重读，勿盲目重试。

Studio、CLI 和 MCP 需要使用同一份项目数据。`BIH_WORKSPACE` 指向包含 `skills/`、`prompts/` 和构建资源的根目录，`BIH_DATA_DIR` 指向项目数据目录，`BIH_HOME` 默认为 `~/.bi-harness`。桌面打包版会将可写数据置于应用数据目录，不写安装包。手动 API 配置保存在本机 JSON 文件，不是系统钥匙串。

## 测试、打包与更新

先构建前端（导出和文件测试使用其中的资源），再运行：

```sh
(cd bi-shell && npm test)
python -m pytest -q
cargo check --manifest-path src-tauri/Cargo.toml --locked
```

桌面端还需安装 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/) 和 Rust。以本机 macOS 非发布构建为例：

```sh
python -m pip install -e '.[desktop]'
python packaging/build.py
(cd src-tauri && ../bi-shell/node_modules/.bin/tauri build --config desktop.json --bundles app --no-sign)
APP='src-tauri/target/release/bundle/macos/BI Harness Studio.app/Contents'
python packaging/smoke.py "$APP/MacOS/bih-server" "$APP/Resources/runtime"
```

[检查](.github/workflows/ci.yml) 和 [桌面构建](.github/workflows/release.yml) 都只有 `workflow_dispatch`，不会在推送时自动执行。构建矩阵覆盖 macOS arm64 / Intel、Windows x64 和 Linux x64；默认仅构建产物，不发布。只有选择 `signed_draft` 并为 `release` 环境提供 `UPDATER_PUBLIC_KEY`、`TAURI_SIGNING_PRIVATE_KEY` 和相应密码，才会合成 `latest.json` 并创建草稿。草稿需人工审核发布。更新签名不等同于 Apple 公证或 Windows 代码签名。

桌面版支持手动检查、确认安装和重启；源码默认公钥为空，未配置正式签名时不安装更新。首次启用更新需先安装带正确公钥的构建。派生项目需替换 `src-tauri/tauri.conf.json` 中的更新地址。

## 许可

[Apache License 2.0](LICENSE)。
