# BI Harness 工作台预览版 0.4.0

这个独立桌面入口用 PrismRover Platform 管理模型、对话、排队、权限、文件、桌面窗口与后台主机。BI 仓库维护产品清单、助手技能、数据工具和看板引擎。原 Studio 0.2.10 的项目、模型密钥和历史会话均保留。预览版采用独立的安装标识 com.oursecondspace.bihworkbench。两个版本不会同步配置或自动迁移数据。

## 使用

打开本地数据目录，点击「数据与查询」或按 Ctrl/Cmd + Shift + D。选择工作表和目标表名，导入为当前工作区的私有快照。导入不会修改源文件，重名表会被拒绝。查询结果按 40 行分页。打开已有 BIHX 和手工执行只读 SQL 无需模型。

在预览版设置里配置支持工具调用的 API 模型，选择数据分析师或数据质量审计师。分析师可建模和编辑看板，审计师仅能读取。示例数据可以放在 orders.csv 中。

```csv
region,amount
East,4
West,9
East,3
```

导入为 orders 表，发送「按 region 汇总 amount，创建 report.bihx」。核对并审批工具请求。点开生成的看板并选中图表，再发送「把选中图表的标题改为分区收入」。保存后可重新打开，两个分区的合计分别为 7 和 9。

读取授权可能把表结构和查询结果发送给模型。创建 BIHX 需要逐次确认，其中会嵌入所选表的数据快照，分享前请检查数据范围。长期只读授权可在设置的「技能与 MCP」页撤销。审核权限、SQL 校验和文件边界在执行端检查。

## 专业工作流

1. 在「数据与查询」选择「新建看板」。可以创建空白文件，或勾选需要嵌入的表。复杂看板默认进入专业编辑器。已有简单图表也可点击「专业编辑」。工作台按文件记住视图选择。如需更大的画布，可用工作台标签栏的展开按钮。
2. 「数据建模」支持选择数据源，重连、刷新或打包引用，编辑 SQL 视图、查看依赖与血缘。数据源路径须位于当前工作区。先将订单按地区汇总存为 by_region，再基于该视图创建 overall，可以在「SQL」验证合计。模型可用 bi__model 和 bi__board_query 核对数据，通过 bi__view 建立或更新视图。
3. 「编辑布局」支持移动和嵌套卡片。「组件」可新增图表、表格、富文本、HTML 或容器。属性面板用于配置查询和展示。引用卡片后再发送修改需求。引用 HTML 子卡片时只传递定位信息，直接写入需要改选完整组件。
4. 「探查」支持来源预览、素材和探查卡片。「记忆」管理指标口径、笔记和共享审批。「组件库」管理主题、模板、模块和自定义组件。「设置」编辑全局筛选、分区控件、指标树和导航，复杂定义使用 JSON。「技能」将内置分析流程的调用要求加入草稿，检查后再发送。
5. 「独立展示」打开只读窗口，窗口间独立筛选，共享同一份看板更新。关闭编辑视图也会结束其展示。「导出」生成静态快照或内联、CDN 两种 WASM 报告，目标为工作区内未占用的 HTML 文件。交互式导出会嵌入数据。内联模式通过本地 HTTP 打开即可离线交互。
6. 写入要核对文档和版本，用户显式保存才会更新原文件。发生外部冲突后，可另存到新的文件名。放弃草稿会重新载入整份磁盘文档，覆盖未保存的视图和组件，磁盘冲突时拒绝放弃。

## 旧项目

打开原项目目录。在「数据与查询 → Studio 历史会话」分页阅读当前目录或 .bih 下的会话，按需引用指定文字到草稿。单条消息最多显示 12000 个字符，超过 64 MiB 的旧日志需在原 Studio 阅读。不会导入密钥、自动重放命令或接续旧进程。已有 BIHX 可直接打开。旧版 page.json 可通过「新建看板」复制布局和组件，需要先将依赖的数据导入并勾选。原始文件与旧版数据目录保持不变。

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

[查看 0.4.0 验收记录与验证范围](ACCEPTANCE.md)

从平台构建保留的目录运行。浏览器测试在临时用户目录运行，需将 PLAYWRIGHT_PATH 设为已经安装 Chromium 的 Playwright 模块路径。可额外传入 PrismRover 的 proverd 路径以同时验证两个主机。完整格式测试需要 openpyxl 和 duckdb。

```sh
sdk=/tmp/bih-preview/sdk
bin=/tmp/bih-preview/verify/usr/bin
python3 platform/test_service.py "$bin/bih-workbench" --formats
node platform/browser.mjs "$sdk" "$bin/bi-harness-workbench-host"
(cd rust && cargo test --workspace --locked --features bih-server/workbench)
```

默认回归使用固定响应覆盖审批、排队上下文冻结、外部文件冲突和另存。以下命令使用独立的本地 Ollama 服务与真实模型，工作目录和会话均为一次性测试数据。测试脚本只对指定的订单测试工具逐次授权。两个模式均运行多层视图、画布编辑、撤销重做、属性、技能、导出和独立展示测试。

```sh
# 单独终端运行
OLLAMA_HOST=127.0.0.1:18376 OLLAMA_CONTEXT_LENGTH=16384 ollama serve
# 在测试终端执行
OLLAMA_HOST=127.0.0.1:18376 ollama pull qwen3:4b-instruct
BI_LIVE_MODEL=1 node platform/browser.mjs "$sdk" "$bin/bi-harness-workbench-host"
```

平台以 1.1.0 的源码提交和摘要锁定。私有编辑器单独编译为 HTML，通过受限消息通道连接 Rust 服务，展示窗口只能请求查看和查询。构建时校验编辑器资源，运行时由主机和服务核对来源路径、工具权限与版本条件。预览版未开启自动分发或跨设备访问。不要同时用两个产品写入同一文件。
