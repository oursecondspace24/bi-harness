# BI Harness 工作台预览版 0.3.0

这个独立桌面入口用 PrismRover Platform 管理模型、对话、排队、权限、文件、桌面窗口与后台主机。BI 仓库维护产品清单、助手技能、数据工具和看板引擎。原 Studio 0.2.10 的项目、模型密钥和历史会话均保留。预览版采用独立的安装标识 com.oursecondspace.bihworkbench。两个版本不会同步配置或自动迁移数据。

## 使用

打开本地数据目录，点击「数据与查询」或按 Ctrl/Cmd + Shift + D。选择工作表和目标表名，导入为当前工作区的私有快照。导入不会修改源文件，重名表会被拒绝。查询结果按 40 行分页。打开已有 BIHX 和手工执行只读 SQL 无需模型。

在预览版设置里配置支持工具调用的 API 模型，选择数据分析师或数据质量审计师。前者可以创建看板和修改选中图表的标题，后者仅能读取。示例数据可以放在 orders.csv 中。

```csv
region,amount
East,4
West,9
East,3
```

导入为 orders 表，发送「按 region 汇总 amount，创建 report.bihx」。核对并审批工具请求。点开生成的看板并选中图表，再发送「把选中图表的标题改为分区收入」。保存后可重新打开，两个分区的合计分别为 7 和 9。

读取授权可能把表结构和查询结果发送给模型。创建 BIHX 需要逐次确认，其中会嵌入所选表的数据快照，分享前请检查数据范围。长期只读授权可在设置的「技能与 MCP」页撤销。审核权限、SQL 校验和文件边界在执行端检查。

## 从锁定的平台构建

使用 Python 3.11+、Node.js 22.12+、npm、Git、Go 1.27.4、Rust、C++ 工具链及 Tauri 2 桌面开发依赖。Linux 还需要 patchelf、bsdtar 与 AppImage 工具链。首次构建需能获取平台锁文件指向的仓库和各语言的锁定依赖。无需在本地并排检出 PrismRover。

```sh
python3 platform/build.py --verify-only
python3 platform/build.py --work-dir /tmp/bih-preview
(cd releases && sha256sum -c SHA256SUMS-linux.txt)
```

--work-dir 指向尚不存在的目录，可省略以使用临时工作区。也可用 --archive 指定符合 platform.lock.json 摘要的 SDK。构建脚本用 npm ci 重建 bi-shell 依赖，请避免同时启动依赖这些文件的构建。首次从固定提交生成归档后缓存到用户缓存目录。若要升级，先验证新的平台提交和 SDK 摘要，再一起更新锁文件。回退时还原锁文件和对应版本的安装包。不得关闭摘要检查。

脚本从 bi-shell 生成离线导出资源，用 workbench 功能构建 bih-server 包的独立入口 bih-workbench。主机按需通过私有 stdio 调用该服务，服务自身不启动 HTTP 监听、代理模型或接管会话。产品关闭 Git、终端、远程、CLI Agent 和桌面自动化。工作空间中的配置不能更换服务。Linux 打包后再次检查 deb 与 AppImage 内部的服务摘要，再输出到 releases。

## 回归

从平台构建保留的目录运行。浏览器测试在临时用户目录运行，需将 PLAYWRIGHT_PATH 设为已经安装 Chromium 的 Playwright 模块路径。可额外传入 PrismRover 的 proverd 路径以同时验证两个主机。完整格式测试需要 openpyxl 和 duckdb。

```sh
sdk=/tmp/bih-preview/sdk
bin=/tmp/bih-preview/verify/usr/bin
python3 platform/test_service.py "$bin/bih-workbench" --formats
node platform/browser.mjs "$sdk" "$bin/bi-harness-workbench-host"
(cd rust && cargo test --workspace --locked)
```

浏览器用本地可重复的模型响应驱动生产前端、主机、审批、真实 DuckDB 和 BIHX，覆盖切换标签后排队消息仍绑定原图表、并发编辑冲突与另存恢复。模型质量和真实账号接入须另测。SQL、CSV、Excel 和 DuckDB 回归在本机 Linux 执行。Windows、macOS 工具链与签名后摘要尚未验证。

当前只提供受限的看板创建、选中、查询和标题修改，支持保存、另存、恢复草稿。复杂建模、专业看板编排和历史项目仍请使用 Studio。预览版没有自动更新或跨设备能力。不要同时用两个产品写入同一文件。
