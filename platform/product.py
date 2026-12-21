"""Compile the professional tool allowlist. Only declared fields cross the pipe."""

from pathlib import Path


def profile():
    root = Path(__file__).resolve().parent
    tools = []

    def method(
        name,
        description,
        permission,
        required="",
        optional="",
        risk="read",
        ui=True,
        agent=False,
    ):
        fields = {}
        for key in (required + " " + optional).split():
            if key == "legacy":
                spec = {"type": "boolean"}
            elif key in ("offset", "limit"):
                spec = {"type": "integer", "minimum": 0, "maximum": 1000000}
            elif key in ("filters", "request", "spec", "patch", "settings"):
                spec = {"type": "object"}
            elif key == "datasets":
                spec = {"type": "array", "items": {"type": "string"}, "maxItems": 128}
            else:
                spec = {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 8192 if key == "sql" else 256,
                }
            fields[key] = spec
        schema = {
            "type": "object",
            "properties": fields,
            "required": required.split(),
            "additionalProperties": False,
        }
        tools.append(
            {
                "id": "bi." + name,
                "description": description,
                "service": "bi.engine",
                "method": name,
                "permission": "bi." + permission,
                "parameters": schema,
                "ui": ui,
                "agent": agent,
                "write": risk != "read",
                "risk": risk,
                "approvalFields": (
                    ["path", "table"]
                    if name == "create"
                    else ["path"] if name == "report" else []
                ),
                "timeoutSec": 55,
            }
        )

    method("sources", "列出当前数据目录中的文件", "data.read")
    method("inspect", "列出文件中的工作表", "data.read", "path")
    method(
        "import",
        "导入本地数据为独立快照",
        "data.import",
        "path table",
        "source_table source_schema sheet_name",
        risk="write",
    )
    method("schema", "读取已导入的表结构", "data.read", agent=True)
    method(
        "query",
        "对已导入表运行单条只读 SQL，按 offset 分页，每页最多 100 行。结果会发送给模型。",
        "sql.execute",
        "sql",
        "limit offset",
        agent=True,
    )
    method("open", "查看看板及其草稿", "data.read", "path", "filters")
    method(
        "discard",
        "放弃当前看板草稿",
        "document.modify",
        "path documentId revision",
        risk="write",
    )
    method(
        "save",
        "保存当前看板及嵌入的数据",
        "document.save",
        "path documentId revision",
        "saveAs",
        risk="write",
    )
    method(
        "selected",
        "读取选中图表及当前筛选条件下的数据，结果会发送给模型。",
        "data.read",
        ui=False,
        agent=True,
    )
    method(
        "create",
        "创建新 .bihx 文件。按 label 列分组求 value 列之和，嵌入 table 的完整快照。",
        "export.sensitive",
        "path table label value title",
        risk="high",
        ui=False,
        agent=True,
    )
    method(
        "patch",
        "仅更改已选图表标题，保留为草稿。",
        "dashboard.modify",
        "title",
        risk="write",
        ui=False,
        agent=True,
    )
    method(
        "history",
        "浏览当前项目中的 Studio 会话",
        "data.read",
        optional="session offset",
    )
    method("boards", "获取项目模板与可恢复看板", "data.read")
    method("studio", "专业编辑器操作", "studio.edit", "request", risk="write")
    method(
        "new",
        "创建空白 BIHX，嵌入选中表",
        "document.save",
        "path title datasets",
        "legacy template",
        risk="write",
    )

    def expert(name, desc, fields="", write=False):
        method(
            name,
            desc,
            "dashboard.modify" if write else "data.read",
            fields,
            risk="write" if write else "read",
            ui=False,
            agent=True,
        )

    expert("model", "查看当前看板模型、字段、SQL 视图和依赖血缘")
    expert("inspect_board", "查看当前看板所有组件、布局、筛选和查询定义")
    expert("board_query", "对当前看板的本地数据和视图运行只读 SQL", "sql")
    expert(
        "view", "为当前看板建立或更新命名 SQL 视图，自动重建下游视图", "name sql", True
    )
    expert(
        "edit",
        "仅修改用户选中图表的属性、布局、查询或 HTML。patch 为属性对象",
        "patch",
        True,
    )
    expert("insert", "插入新组件，spec 是完整的 BIHX 组件定义", "spec", True)
    expert(
        "tree",
        "修改选中组件的树形结构，spec 包含 action、parent_id、index",
        "spec",
        True,
    )
    expert(
        "configure", "设置看板主题、筛选、指标树、章节控件或元数据", "settings", True
    )
    expert("skill", "读取指定内置 BI 技能，name 为技能短名", "name")
    expert("widget_schema", "获取指定组件的 JSON 结构和最简示例", "name")
    expert("catalog", "读取当前看板和项目的主题、模板、模块及组件")
    expert(
        "library",
        "保存项目库项目，name 为 theme、template、module 或 component",
        "name spec",
        True,
    )
    expert("memory", "读取本项目的笔记和已确认口径")
    expert("note", "将用户确认的简短笔记追加到项目记忆", "title content", True)
    method(
        "report",
        "将当前看板按所选筛选条件导出静态 HTML，path 为新的 .html 文件名",
        "export.sensitive",
        "path",
        risk="high",
        ui=False,
        agent=True,
    )
    agents = []
    for key, label, prompt in [
        ("analyst", "数据分析师", "根据用户需求分析数据并创建看板。"),
        ("audit", "数据质量审计师", "仅执行只读的数据质量分析和核对。"),
    ]:
        agents.append(
            {
                "id": "bi." + key,
                "name": label,
                "instructions": prompt,
                "readOnly": key == "audit",
                "localActions": key == "analyst",
                "skills": [str(root / "workbench-skill.md")],
                "contexts": ["bi.selection"],
                "tools": [
                    t["id"]
                    for t in tools
                    if t["agent"] and (key == "analyst" or not t["write"])
                ],
            }
        )
    return {
        "productId": "bi-harness-workbench",
        "name": "BI Harness",
        "version": "0.7.0",
        "identifier": "com.oursecondspace.bihworkbench",
        "description": "Local data analysis and interactive dashboards",
        "category": "Business",
        "channel": "preview",
        "defaultWorkspace": "bi.data",
        "workspaceKinds": ["bi.data"],
        "defaultAgent": "api",
        "defaultRole": "bi.analyst",
        "platform": "1.4.0",
        "viewAssets": {
            "business": {
                "professional.html": str(
                    root.parent / "bi-shell/dist/professional/professional.html"
                )
            }
        },
        "icons": str(root.parent / "src-tauri/icons"),
        "features": {
            "git": False,
            "worktree": False,
            "terminal": False,
            "remoteAccess": False,
            "codingAgents": True,
            "automation": False,
        },
        "extensions": ["core.browser", "bi"],
        "modules": {"business": str(root / "extension")},
        "contexts": ["bi.selection"],
        "agents": agents,
        "toolLabels": {
            "bi.schema": "读取表结构",
            "bi.query": "查询数据",
            "bi.selected": "读取选中组件",
            "bi.create": "创建看板",
            "bi.patch": "更改图表标题",
            "bi.model": "检查数据模型",
            "bi.inspect_board": "检查看板布局",
            "bi.board_query": "查询看板数据",
            "bi.view": "更新 SQL 视图",
            "bi.edit": "调整选中组件",
            "bi.insert": "插入组件",
            "bi.tree": "调整组件层级",
            "bi.configure": "配置看板",
            "bi.skill": "读取分析技能",
            "bi.widget_schema": "读取组件结构",
            "bi.catalog": "浏览资源库",
            "bi.library": "更新项目库",
            "bi.memory": "读取项目笔记",
            "bi.note": "记录分析口径",
            "bi.report": "导出报告",
            "local_action": "本机操作",
        },
        "tools": tools,
        "services": [
            {
                "id": "bi.engine",
                "binary": "bih-workbench",
                "path": str(root.parent / "rust/target/release"),
                "protocol": "rpc1",
            }
        ],
    }
