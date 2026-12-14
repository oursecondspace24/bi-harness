"""External stdio MCP Client loader & invoker backed by ~/.bi-harness/mcp.json."""

from __future__ import annotations

import asyncio
import os
from typing import Any

from bi_harness.core.global_config import load_global_settings, load_mcp_servers

# In-memory cache of discovered tools per server name
_DISCOVERED_TOOLS: dict[str, list[dict[str, Any]]] = {}


def get_cached_mcp_tools() -> dict[str, list[dict[str, Any]]]:
    if not load_global_settings()["mcp_client"]:
        _DISCOVERED_TOOLS.clear()
    return dict(_DISCOVERED_TOOLS)


async def discover_mcp_server_tools(server_name: str, *, timeout_sec: float = 20.0) -> dict[str, Any]:
    """Spawn a configured stdio MCP server briefly, query list_tools(), and cache tool schemas."""
    if not load_global_settings()["mcp_client"]:
        _DISCOVERED_TOOLS.clear()
        return {"ok": False, "error": True, "message": "MCP Client 已关闭"}
    servers = load_mcp_servers(mask_secrets=False)
    cfg = servers.get(server_name)
    if not cfg or not cfg.get("enabled"):
        return {"ok": False, "server": server_name, "tools": [], "error": f"MCP server '{server_name}' not configured."}

    try:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        env = os.environ.copy()
        env.update(cfg.get("env") or {})
        params = StdioServerParameters(command=cfg["command"], args=cfg.get("args") or [], env=env)

        async def _query() -> list[dict[str, Any]]:
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    res = await session.list_tools()
                    tools: list[dict[str, Any]] = []
                    for t in res.tools:
                        tools.append(
                            {
                                "server": server_name,
                                "name": t.name,
                                "full_name": f"mcp__{server_name}__{t.name}",
                                "description": t.description or "",
                                "inputSchema": t.inputSchema
                                if isinstance(t.inputSchema, dict)
                                else {"type": "object", "properties": {}},
                            }
                        )
                    return tools

        tools = await asyncio.wait_for(_query(), timeout=timeout_sec)
        _DISCOVERED_TOOLS[server_name] = tools
        return {"ok": True, "server": server_name, "count": len(tools), "tools": tools}
    except Exception as exc:
        return {"ok": False, "server": server_name, "tools": [], "error": str(exc)}


async def call_external_mcp_tool(
    server_name: str,
    tool_name: str,
    arguments: dict[str, Any],
    *,
    timeout_sec: float = 60.0,
) -> dict[str, Any]:
    """Execute one approved tool call against a configured stdio MCP server."""
    if not load_global_settings()["mcp_client"]:
        _DISCOVERED_TOOLS.clear()
        return {"ok": False, "error": True, "message": "MCP Client 已关闭"}
    servers = load_mcp_servers(mask_secrets=False)
    cfg = servers.get(server_name)
    if not cfg or not cfg.get("enabled", True):
        return {"error": True, "message": f"MCP server '{server_name}' is missing or disabled."}

    try:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        env = os.environ.copy()
        env.update(cfg.get("env") or {})
        params = StdioServerParameters(command=cfg["command"], args=cfg.get("args") or [], env=env)

        async def _exec() -> dict[str, Any]:
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    res = await session.call_tool(tool_name, arguments=arguments or {})
                    parts: list[str] = []
                    for item in getattr(res, "content", []) or []:
                        if getattr(item, "type", None) == "text":
                            parts.append(str(getattr(item, "text", "")))
                        else:
                            parts.append(str(item))
                    return {
                        "status": "ok" if not getattr(res, "isError", False) else "error",
                        "error": bool(getattr(res, "isError", False)),
                        "output": "\n".join(parts)[:12000],
                    }

        return await asyncio.wait_for(_exec(), timeout=timeout_sec)
    except Exception as exc:
        return {"error": True, "message": f"MCP call {server_name}:{tool_name} failed: {exc}"}
