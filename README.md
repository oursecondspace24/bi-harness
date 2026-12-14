# BI Harness Studio

本地商业分析与数据科学 Agent 确定性运行时 + 冻结 BI 渲染壳（Frozen BI Shell）。

[Studio 2.0 使用说明、MCP 接入、审查结果和验证记录](docs/STUDIO_2.md)

## 核心特性
- **画布与 Agent 协作**：组件拖拽、属性编辑、`@` 定向修改、数据增量重算、画布历史撤销与代码草稿保护。
- **两阶段硬门禁状态机**：Phase 1 盲探验数 / 关系碰撞 / 交叉对账 → 人工确认门禁（`decisions.json`）→ Phase 2 分层视图建模与看板交付。
- **确定性数据体检与对账引擎**：`data ingest` 自动单表体检、`audit discover` 原始+脏键标准化碰撞与基数/膨胀率/孤儿样本分析、`audit reconcile` 跨表切片对账与归因。
- **视图 SQL 契约自动审计**：解析 `-- @grain` / `-- @parent` / `-- @conserve`，自动加载 `shared/macros.sql` 及 Skill 宏并提取血缘 DAG。
- **声明式语义查询与非可加指标下推**：前端 `active_global_filters` 下推至 DuckDB 实时重算去重企业数、ARPU、续费率等非可加指标。
- **双模 Agent 驱动**：统一核心服务同时暴露 CLI (`bih`)、MCP Server (`bih mcp`) 与 FastAPI/SSE Studio GUI（内置可选 OpenAI 兼容对话/定点修改面板 + 外部 Agent Scoped Patch 工单协作）。
- **双模式离线导出**：支持 100% 离线零依赖 `snapshot` 单文件 HTML 与列裁剪 Parquet + DuckDB-WASM 重算 `wasm` 模式（通过 HTTP 打开可重算，直接打开本地文件回退快照），内置 PII 敏感列与体积熔断守卫。
- **数据集文档（Data Doc）建模与单文件 HTML 导出**：通过 `bih doc` CLI / MCP / Studio GUI 管理结构化 8 章节数据表文档（`projects/<pid>/docs/<table_name>.json`），支持 Pydantic 契约校验、UGI/Token 脱敏守卫、三栏式 SVG 血缘自动排版、多 Tab SQL 复制与零依赖单文件 HTML 导出（详见 [docs/CHANGELOG_data_doc.md](docs/CHANGELOG_data_doc.md)）。

## 快速开始

```bash
# 1. 安装 Python 依赖
.venv/bin/pip install -e ".[dev]"

# 2. 生成端到端 B2B SaaS 脏数据验证集
.venv/bin/python examples/saas_dirty_dataset/generate.py

# 3. 构建冻结前端渲染壳
cd bi-shell && npm install && npm run build && cd ..

# 4. 启动本地 Studio GUI
.venv/bin/bih serve --port 8765
```
