"""Model-facing operations over the same BIHX sources used by Studio and MCP."""

from bi_harness.core.errors import HarnessError
from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page import external

_TEXT = {"type": "string"}
_PATH = {"path": _TEXT}
_REV = {"revision": _TEXT}
_IDS = {"source_ids": {"type": "array", "items": _TEXT, "description": "Omit only when applying to all sources."}}
_TABLES = {
    "tables": {
        "type": "array",
        "items": {
            "type": "object",
            "properties": {k: _TEXT for k in ("table_name", "source_table", "source_schema", "sheet_name")},
            "required": ["table_name"],
        },
    }
}
_TOOLS = {
    "external_status": (
        "Read current source IDs, table mappings, packaging modes, sizes and revision. No data rows.",
        {},
        [],
    ),
    "external_inspect": (
        "List tables, views or sheets in a user-specified local data file before adding it.",
        _PATH,
        ["path"],
    ),
    "external_add": (
        "Reference selected tables, views or sheets in the current board and materialize its private cache.",
        {**_PATH, **_TABLES, **_REV},
        ["path", "tables", "revision"],
    ),
    "external_refresh": (
        "Refresh one or more external references in the current draft.",
        {**_IDS, **_REV},
        ["revision"],
    ),
    "external_pack": (
        "Set reference only, embed table snapshots, or embed the entire original file including unused data. Only change the draft after explicit user instruction.",
        {**_IDS, **_REV, "mode": {"type": "string", "enum": ["reference", "snapshot", "file"]}},
        ["mode", "revision"],
    ),
    "external_relink": (
        "Reconnect one source ID to a local file, or match files by name under path when directory=true.",
        {**_PATH, **_REV, "source_id": _TEXT, "directory": {"type": "boolean"}},
        ["path", "revision"],
    ),
}
TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": name,
            "description": desc,
            "parameters": {"type": "object", "properties": props, "required": required, "additionalProperties": False},
        },
    }
    for name, (desc, props, required) in _TOOLS.items()
]


def dispatch(ws, d, name, args):
    if name not in _TOOLS or (not d.document_id and name != "external_inspect"):
        raise HarnessError("请先创建或打开看板草稿")
    for field in _TOOLS[name][2]:
        if not args.get(field):
            raise HarnessError(f"缺少 {field}，请通过 external_status 读取当前来源和版本")
    if name in ("external_inspect", "external_relink", "external_add"):
        path = DirectorySandbox(ws, d).resolve_safe_path(
            args["path"], allow_root=name == "external_relink" and args.get("directory") is True
        )
    ids = args.get("source_ids")
    revision = args.get("revision")
    if name == "external_inspect":
        return external.inspect_source(ws, d, path)
    if name == "external_status":
        result = external.status(ws, d)
    elif name == "external_add":
        result = external.add(ws, d, path, args["tables"], revision)
    elif name == "external_pack":
        result = external.pack(ws, d, args["mode"], ids, revision)
    elif name == "external_refresh":
        result = external.refresh(ws, d, ids, revision)
    elif args.get("directory") is True:
        result = external.relink(ws, d, revision=revision, directory=path)
    else:
        result = external.relink(ws, d, revision=revision, source_id=args.get("source_id"), path=path)
    for entry in result["sources"]:
        entry.pop("path", None)
    return result
