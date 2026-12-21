# BI Harness 工作台 0.6.0 验收

2026-12-21 在 Linux x86_64 上构建和验证。平台基线为 [PrismRover 82d7ce7](https://github.com/CRACKRAMMER/PrismRover/commit/82d7ce7e2c3526a0e71b53d48accd0f567eee260)。按 [platform.lock.json](platform.lock.json) 从 Git 重新生成 Platform 1.3.0 归档，SHA-256 与安装包使用的本地归档一致。参考[使用与复测步骤](README.md)和[上版对照记录](ACCEPTANCE-0.5.md)。

## 运行边界

- 工作台自带 PrismRover 核心。安装标识、主机进程、模型配置、登录、授权、项目和数据库独立。并行启动两个产品并验证各自身份和凭据。工作台关闭远程接入，PrismRover APK 无 BI 切换入口。
- 新会话、模型调用、排队、工具执行、审批及历史都由平台管理。BI 仓库维护数据服务、DuckDB、BIHX、编辑器、技能和 MCP。工作台通过私有标准输入输出调用业务服务。Studio 的 MCP 服务端仍在旧入口。
- 旧 Studio 独立运行。旧任务由旧进程处理，不接管或重放。新会话可以手动复制已完成的文字对话。旧配置、密钥、待执行任务和授权不迁移。请避免同时写同一个 BIHX。
- 本机操作仅为分析师启用。完全访问会使用当前系统用户权限，命令可访问工作区外或联网。专业工具的审批与写入版本检查独立执行。目录和命令权限详见[操作说明](README.md)。

## 安装包和交互检查

原生检查使用从最终 AppImage 解包的 AppRun、Tauri WebKitGTK、虚拟 KWin Wayland 和隔离的数据目录。测试模块仅在验收进程中加载，控制 WebView 内的按钮和输入框。模型请求由本机固定响应驱动，实际主机、权限、Shell、Python、SQL、文档读写和导出均使用随包程序。

| 场景 | 结果 |
| --- | --- |
| 窗口生命周期 | 两种托盘可见性和无面板场景均通过。 |
| 创建看板 | orders.csv 三行数据合计 16。逐次允许 bi.schema、bi.query、bi.create，选中图表后批准 bi.patch，标题变更为分区收入。 |
| 专业编辑 | 创建 by_region 和 overall 两层 SQL 视图，最终结果 16。更名经营周报，撤销、重做、保存，生成 report.html。原生窗口启动独立展示，Chromium 回归另查展示数据。 |
| 可视化设置 | 确认排除测试账号的项目口径，添加地区筛选和销售收入指标树，应用并保存。浏览器另测日期、导航、主题及重新载入口径。 |
| 自动审批 | 单次允许 printf native_approved 后得到指定文本。访问上级目录文件时显示实际路径，确认拒绝后工具返回 permission denied。 |
| 完全访问 | 菜单显示用户权限、目录和网络提示。切换后执行 Python 的 print(8+8)，返回 16，无待审批项。 |
| 历史导入 | 在完全访问会话中导入 Studio 已完成的一问一答，新会话显示已导入对话，权限为自动。原日志摘要不变。导入前后模型请求数均为 12，发送后第 13 个请求包含原问题及回答。 |
| 业务服务 | 分别检查 deb 和 AppImage 内的服务。通过 Excel、DuckDB、快照、SQL、旧日志状态与版本、技能、草稿恢复、冲突保护、重新打开和 HTML/WASM 导出测试。 |
| 浏览器回归 | 使用 Chromium 和打包主机验证并行产品隔离、斜线指令草稿、排队上下文、审批、外部变更另存及专业编辑。另验证拒绝外部读取时未发送文件内容，以及导入后仅在手动发送时携带旧对话。 |

本次未对 0.6.0 运行真实 BI 模型。PrismRover 的真实 Codex Android 测试单独记录在其仓库。未执行 Windows、macOS、实体手机或 BI 移动版测试。没有发布标签或自动更新。

## SHA-256

```
ce2326b289cb828769d9feaee1126571f87c2ba943ebfe1f421547f4bff14a7a  BI-Harness-0.6.0-linux-x86_64.deb
bd1adf6fc298e9f0b452f16c79abb591694ee1f308fc6421e93fdb471b837002  BI-Harness-0.6.0-linux-x86_64.AppImage
```
