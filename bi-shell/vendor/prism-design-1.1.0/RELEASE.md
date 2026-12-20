# PrismDesign 1.1.0

## 核心组件

- 保留 1.0.0 的核心入口。改进键盘焦点、表单、弹层、窄屏布局和虚拟滚动。复合触发器可单独指定回焦目标。
- 日志查看、文件管理和轻量代码草稿提供组合示例，支持从文档搜索直达。
- 项目升级时将已使用的 PrismDesign 包锁定到相同版本，按需引入样式。全量样式和默认模板不加载专业引擎。

## 9 个可选包

包名前缀为 `@crackrammer/prism-design-`。组件和各包的 `styles.css` 由使用方单独导入。

| 包 | 组件 | 使用边界 |
| --- | --- | --- |
| markdown | Markdown | 源码、预览和分栏，宿主管理文件 |
| rich-text | RichTextEditor | 编辑 HTML 片段，复杂页面保留源码 |
| pdf-viewer | PDFViewer | 自托管同版 Worker，查看和检索，不包含 OCR |
| image-editor | ImageEditor | 裁剪、翻转、旋转和栅格导出，建议另存副本 |
| spreadsheet | Spreadsheet | CSV、TSV、多工作表 XLSX 基础编辑，不执行宏或重算公式 |
| grid | DataGrid、TreeGrid | 共用虚拟表格和单元格编辑，应用负责持久化 |
| code-editor | CodeEditor | 语言按需加载，宿主管理保存与文档身份 |
| terminal | Terminal | 终端显示和输入，应用负责 PTY、权限和连接 |
| media | AudioPlayer、VideoPlayer | 独立音视频节点，可接外部控制器。未捆绑 LumaPlayer 内核 |

## 升级与回退

验证 React 19、样式入口、Worker 资源路径、读写权限与冲突恢复。文件覆盖前保留原件，先以副本验证往返。音视频格式、全屏、画中画以设备能力为准。应用接管外部播放时也负责销毁内核。

如需回退，关闭扩展入口并恢复原有视图，恢复升级前的依赖清单和锁文件，执行冻结安装后重建。单独保留未保存草稿和用户导出文件。归档包含包清单、校验表、许可和第三方说明。
