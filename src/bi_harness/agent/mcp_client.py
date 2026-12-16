"""External stdio MCP Client loader & invoker backed by ~/.bi-harness/mcp.json."""

from __future__ import annotations

import asyncio
import json
import os
import threading
from typing import Any

from bi_harness.core.env import sanitized_subprocess_env
from bi_harness.core.storage import fingerprint
from bi_harness.core.global_config import load_global_settings, load_mcp_servers

# In-memory cache of discovered tools per server name
_DISCOVERED_TOOLS: dict[str, list[dict[str, Any]]] = {}


_CONFIGS: dict[str, str] = {}
_CACHE_LOCK = threading.Lock()
_generation = 0


def get_cached_mcp_tools(*, changed=False) -> dict[str, list[dict[str, Any]]]:
    global _generation
    with _CACHE_LOCK:
        enabled = load_global_settings()["mcp_client"]
        servers = load_mcp_servers() if enabled else {}
        if changed or not enabled:
            _generation += 1
        for name in list(_DISCOVERED_TOOLS):
            cfg = servers.get(name)
            if not cfg or not cfg["enabled"] or _CONFIGS.get(name) != fingerprint(cfg):
                _DISCOVERED_TOOLS.pop(name, None)
                _CONFIGS.pop(name, None)
        return dict(_DISCOVERED_TOOLS)


async def discover_mcp_server_tools(server_name: str, *, timeout_sec: float = 60.0) -> dict[str, Any]:
    """Spawn a configured stdio MCP server briefly, query list_tools(), and cache tool schemas."""
    if not load_global_settings()["mcp_client"]:
        get_cached_mcp_tools()
        return {"ok": False, "error": True, "message": "MCP Client 已关闭"}
    generation = _generation
    servers = load_mcp_servers(mask_secrets=False)
    cfg = servers.get(server_name)
    if not cfg or not cfg.get("enabled"):
        return {
            "ok": False,
            "server": server_name,
            "tools": [],
            "error": f"MCP server '{server_name}' not configured.",
        }

    try:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        from mcp.types import PaginatedRequestParams

        env = sanitized_subprocess_env(cfg.get("env") or None)
        params = StdioServerParameters(command=cfg["command"], args=cfg.get("args") or [], env=env)

        async def _query() -> list[dict[str, Any]]:
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    tools: list[dict[str, Any]] = []
                    page = await session.list_tools()
                    seen_cursors: set[str] = set()
                    while True:
                        tools.extend(
                            {
                                "server": server_name,
                                "name": t.name,
                                "full_name": f"mcp__{server_name}__{t.name}",
                                "description": t.description or "",
                                "inputSchema": t.input_schema,
                            }
                            for t in page.tools
                        )
                        cursor = page.next_cursor
                        if cursor is None:
                            return tools
                        if cursor in seen_cursors:
                            raise ValueError("MCP 服务返回了重复的工具分页游标")
                        seen_cursors.add(cursor)
                        page = await session.list_tools(params=PaginatedRequestParams(cursor=cursor))

        tools = await asyncio.wait_for(_query(), timeout=timeout_sec)
        with _CACHE_LOCK:
            if (
                generation != _generation
                or not load_global_settings()["mcp_client"]
                or load_mcp_servers().get(server_name) != cfg
            ):
                return {"ok": False, "server": server_name, "tools": [], "error": "服务配置已变更"}
            _CONFIGS[server_name] = fingerprint(cfg)
            _DISCOVERED_TOOLS[server_name] = tools
        return {"ok": True, "server": server_name, "count": len(tools), "tools": tools}
    except TimeoutError:
        return {
            "ok": False,
            "server": server_name,
            "tools": [],
            "error": f"MCP 服务「{server_name}」启动或发现工具超时（{timeout_sec:g} 秒），请检查命令和参数后重试。",
        }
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
        get_cached_mcp_tools()
        return {"ok": False, "error": True, "message": "MCP Client 已关闭"}
    servers = load_mcp_servers(mask_secrets=False)
    cfg = servers.get(server_name)
    if not cfg or not cfg.get("enabled"):
        return {"error": True, "message": f"MCP server '{server_name}' is missing or disabled."}

    try:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        env = sanitized_subprocess_env(cfg.get("env") or None)
        params = StdioServerParameters(command=cfg["command"], args=cfg.get("args") or [], env=env)

        async def _exec() -> dict[str, Any]:
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    res = await session.call_tool(tool_name, arguments=arguments or {})
                    parts: list[str] = []
                    for item in res.content:
                        if item.type == "text":
                            parts.append(item.text)
                        else:
                            parts.append(str(item))
                    if not parts and res.structured_content is not None:
                        parts.append(json.dumps(res.structured_content, ensure_ascii=False))
                    return {
                        "status": "error" if res.is_error else "ok",
                        "error": res.is_error,
                        "output": "\n".join(parts)[:12000],
                    }

        return await asyncio.wait_for(_exec(), timeout=timeout_sec)
    except Exception as exc:
        return {"error": True, "message": f"MCP call {server_name}:{tool_name} failed: {exc}"}
