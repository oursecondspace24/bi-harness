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
            fields[key] = (
                {"type": "integer", "minimum": 0, "maximum": 1000000}
                if key in ("offset", "limit")
                else {"type": "object"}
                if key == "filters"
                else {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 8192 if key == "sql" else 256,
                }
            )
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
                "approvalFields": ["path", "table"] if name == "create" else [],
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
        "version": "0.3.0",
        "identifier": "com.oursecondspace.bihworkbench",
        "description": "Local data analysis and interactive dashboards",
        "category": "Business",
        "channel": "preview",
        "defaultWorkspace": "bi.data",
        "workspaceKinds": ["bi.data"],
        "defaultAgent": "bi.analyst",
        "platform": "1.0.0",
        "icons": str(root.parent / "src-tauri/icons"),
        "features": {
            "git": False,
            "worktree": False,
            "terminal": False,
            "remoteAccess": False,
            "codingAgents": False,
            "automation": False,
        },
        "extensions": ["core.browser", "bi"],
        "modules": {"business": str(root / "extension")},
        "contexts": ["bi.selection"],
        "agents": agents,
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
