"""Exercise a bundled server with isolated user directories and a minimal PATH."""

import asyncio
import io
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import zipfile
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import yaml
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def check_mcp(config, env, project_id, filename, document_id, table):
    """Use Studio's copyable configuration, not a development Python entry point."""
    keys = {"BIH_WORKSPACE", "BIH_DATA_DIR", "BIH_HOME"}
    if (
        Path(config["command"]).resolve() != server
        or config["args"] != ["mcp"]
        or set(config["env"]) != keys
        or any(Path(config["env"][k]).resolve() != Path(env[k]).resolve() for k in keys)
    ):
        raise RuntimeError("MCP configuration does not target the isolated bundled server")
    params = StdioServerParameters(
        command=config["command"], args=config["args"], env=env | config["env"], cwd=env["HOME"]
    )
    # The first launch from a mounted image can include a macOS signature scan.
    async with asyncio.timeout(120):
        async with stdio_client(params) as (rd, wr), ClientSession(rd, wr) as client:
            init = await client.initialize()
            assert "document_open" in (init.instructions or "")
            tools = await client.list_tools()
            required = {"project_list", "document_open", "document_create", "document_read", "widget_get", "widget_patch"}
            assert required <= {tool.name for tool in tools.tools}

            async def call(name, **args):
                result = await client.call_tool(name, arguments=args)
                assert not result.is_error and result.content, f"MCP {name} failed"
                data = json.loads(result.content[0].text)
                assert not data.get("error"), f"MCP {name} returned an error"
                return data

            projects = await call("project_list")
            assert any(p["project_id"] == project_id for p in projects["projects"])
            new = await call("document_create", project_id=project_id, title="New board", session_id="new")
            assert new["preview_requested"] and new["dirty"] and not new["path"]
            opened = await call("document_open", project_id=project_id, path=filename)
            assert opened["project_id"] == project_id and opened["document_id"] == document_id
            assert opened["preview_requested"] and opened["title"] == "report"
            scope = {"project_id": project_id, "document_id": opened["document_id"]}
            child = await call("widget_get", **scope, widget_id=table["id"])
            assert child["widget"] == table
            card = await call("widget_get", **scope, widget_id=table["parent_id"])
            assert card["widget"]["type"] == "card" and card["widget"]["id"] == table["parent_id"]
            assert card["revisions"][table["id"]] == child["revision"]

            page = (await call("document_read", **scope))["page"]
            [hero] = [w for w in page["widgets"] if w.get("hero_card")]
            assert hero["type"] == "card" and hero["id"] != table["parent_id"]
            heading = await call("widget_get", **scope, widget_id=hero["id"])
            assert heading["widget"]["hero_card"] is True
            assert heading["widget"]["title"] == page["title"] == opened["title"]
            edited = await call(
                "widget_patch",
                **scope,
                widget_id=hero["id"],
                revision=heading["revision"],
                patch={"title": "Sales report"},
            )
            assert edited["revision"] != heading["revision"]
            return edited["widget"]


def check_mcp_client(api, config):
    """After check_mcp validates the executable and isolated paths, discover the same sidecar over stdio."""
    assert api("settings/global")["settings"]["mcp_client"] is False
    assert api("mcp/servers")["servers"] == {}
    entry = {key: config[key] for key in ("command", "args", "env")}
    try:
        api("settings/global", {"mcp_client": True})
        api("mcp/servers", {"servers": {"smoke": {**entry, "enabled": True}}})
        found = api("mcp/servers/smoke/discover", {})
        assert found["ok"], found.get("message") or found.get("error")
        tools = {item["name"]: item for item in found["tools"]}
        assert {"project_list", "document_open", "document_create", "widget_patch"} <= tools.keys()
        assert tools["document_open"]["full_name"] == "mcp__smoke__document_open"
        schema = tools["document_open"]["inputSchema"]
        assert schema["type"] == "object" and {"project_id", "path"} <= set(schema["required"])
        assert schema["properties"]["path"]["type"] == "string"
        assert api("mcp/servers")["cached_tools"] == {"smoke": found["tools"]}
        disabled = api("mcp/servers", {"servers": {"smoke": {**entry, "enabled": False}}})
        assert not disabled["servers"]["smoke"]["enabled"] and not disabled["cached_tools"]
    finally:
        api("settings/global", {"mcp_client": False})
        api("mcp/servers", {"servers": {}})
        assert api("mcp/servers") == {"servers": {}, "cached_tools": {}}
        assert api("settings/global")["settings"]["mcp_client"] is False


if not __debug__:
    raise SystemExit("The packaging smoke checks require Python assertions. Run without -O.")

server = Path(sys.argv[1]).resolve()
assets = Path(sys.argv[2]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    env = {
        "HOME": tmp,
        "BIH_HOME": tmp + "/home",
        "BIH_DOCUMENTS_DIR": tmp + "/documents",
        "BIH_WORKSPACE": str(assets),
        "BIH_DATA_DIR": tmp,
        # Windows has no Python on os.defpath. Use the interpreter running this
        # check for the optional Python task, never as a backend entry point.
        "BIH_PYTHON": sys.executable,
        "PATH": os.defpath,
        "USERPROFILE": tmp,
    }
    for k in ["SystemRoot", "TEMP", "TMP", "TMPDIR", "WINDIR"]:
        if k in os.environ:
            env[k] = os.environ[k]
    if os.name == "nt":
        # stdio_client inherits Windows profile locations unless explicitly overridden.
        drive, home = os.path.splitdrive(tmp)
        env.update(APPDATA=tmp, LOCALAPPDATA=tmp, HOMEDRIVE=drive, HOMEPATH=home)
    t = time.monotonic()
    proc = subprocess.Popen(
        [server, "serve", "--port", "0", "--sidecar", "--token-stdin"],
        cwd=tmp,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        token = secrets.token_hex(32)
        proc.stdin.write(token + "\n")
        proc.stdin.close()
        hello = json.loads(proc.stdout.readline())
        print("Ready in", round(time.monotonic() - t, 2), "s", flush=True)

        def api(url, body=None):
            req = Request(
                "http://127.0.0.1:%s/api/" % hello["port"] + url,
                headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                data=json.dumps(body).encode() if body is not None else None,
            )
            with urlopen(req, timeout=100) as res:
                return json.load(res)

        assert api("health")["status"] == "ok"
        assert api("agent/jobs")["running"] == []
        assert not json.loads(Path(tmp, ".bih_server.json").read_text(encoding="utf8")).get("notify_url")
        assert not api("studio/bootstrap?explicit=true", {})["project_id"]
        assert not (Path(tmp) / "documents" / "BI Harness").exists()
        profile = api("studio/bootstrap", {})
        project = "projects/" + profile["project_id"]
        root = Path(profile["default_root"])
        assert root == Path(tmp).resolve() / "documents" / "BI Harness"
        assert not api(project + "/overview?session_id=new")["sessions"]
        assert not list(root.iterdir())
        (root / "orders.csv").write_text("n\n3\n4\n", encoding="utf-8")
        assert api(project + "/mentions?q=orders")["paths"][0]["path"] == "orders.csv"
        def rejected(url, body):
            try:
                api(url, body)
            except HTTPError as exc:
                assert 400 <= exc.code < 500, (exc.code, exc.read())
            else:
                raise AssertionError(f"Server accepted invalid request {url}")

        files = project + "/files/"
        preview = api(files + "preview-data", {"path": "orders.csv", "limit": 1})
        assert preview["name"] == "orders.csv" and preview["ext"] == ".csv"
        assert preview["row_count"] == 2 and preview["rows"] == [{"n": 3}]
        (root / "本期's sales.csv").write_text("n\n42\n", encoding="utf-8")
        sql = "-- 当前文件\nSELECT * FROM read_csv_auto('本期''s sales.csv') LIMIT 100;"
        assert api(files + "run-sql", {"sql": sql, "file_preview": True})["rows"] == [{"n": 42}]
        limited = api(files + "run-sql", {"sql": "SELECT * FROM 'orders.csv'", "limit": 1, "file_preview": True})
        assert limited["truncated"] and limited["row_count"] == 1 and limited["elapsed_ms"] >= 0
        for sql in ["UPDATE x SET n = 0", "SELECT 1; SELECT 2", "SELECT * FROM read_csv_auto('../other.csv')"]:
            rejected(files + "run-sql", {"sql": sql, "file_preview": True})
        (root / "large.txt").write_bytes(b"a" * 600_000)
        (root / "sample.bin").write_bytes(b"\x00\xff")
        for name in ("large.txt", "sample.bin"):
            result = api(files + "read?path=" + name)
            assert not result["editable"] and not result["revision"]
        with closing(sqlite3.connect(root / "sample.sqlite")) as db:
            db.executescript('CREATE TABLE "daily + sales"(x, y); INSERT INTO "daily + sales" VALUES(0, NULL);')
        info = api(files + "inspect-db?path=sample.sqlite")
        assert info["size"] and info["relations"][0]["columns"][1]["name"] == "y"
        sample_rows = api(files + "inspect-db?path=sample.sqlite&table=daily%20%2B%20sales")
        assert sample_rows["columns"] == ["x", "y"] and sample_rows["rows"] == [[0, None]]
        sample = api(project + "/documents", {"title": "Monthly totals"})
        scoped = project + "/documents/" + sample["document_id"]
        create_orders = {"path": "orders.csv", "table_name": "orders", "mode": "create"}
        assert api(scoped + "/files/ingest-to-db", create_orders)["row_count"] == 2
        rejected(scoped + "/files/ingest-to-db", create_orders)
        binding = api(scoped + "/external")
        assert binding["sources"][0]["mode"] == "reference" and not binding["embedded"]
        api(
            scoped + "/views",
            {"view_name": "mart_total", "sql_text": "WITH input AS (SELECT n FROM orders) SELECT SUM(n) AS n FROM input"},
        )
        assert api(scoped + "/files/run-sql", {"sql": "SELECT n FROM mart_total"})["rows"] == [{"n": 7}]
        reference = root / "by-reference.bihx"
        api(scoped + "/save", {"path": str(reference), "revision": api(scoped + "/model")["revision"]})
        with zipfile.ZipFile(reference) as archive:
            tables = json.loads(archive.read("manifest.json"))["datasets"]
            assert {t["name"] for t in tables} == {"orders", "mart_total"} and not any(t["embedded"] for t in tables)
            assert not any(n.endswith(".parquet") for n in archive.namelist())
        assert not (root / ".bih" / "workspace.duckdb").exists()
        assert not api(project + "/overview?session_id=new")["relations"]
        assert api("projects", {"project_id": "smoke", "title": "Smoke"})["project_id"] == "smoke"
        assert any(s["name"] == "gap" for s in api("skills")["skills"])
        skill_id = next(s["id"] for s in api("skills/manage")["skills"] if s["name"] == "gap")
        link = api("skills/link", {"id": skill_id})
        assert link["text"] == "下载并安装此Skill " + link["url"]
        assert link["url"].startswith(f"http://127.0.0.1:{hello['port']}/skills/gap/") and token not in link["url"]
        with urlopen(link["url"], timeout=12) as response, zipfile.ZipFile(io.BytesIO(response.read())) as archive:
            assert "gap/SKILL.md" in archive.namelist()
            assert all(name.startswith("gap/") for name in archive.namelist())
            start, header, body = archive.read("gap/SKILL.md").decode("utf8").split("---\n", 2)
            meta = yaml.safe_load(header)
            assert not start and meta["name"] == "gap" and meta["description"]
            assert "`document_open`" in body and "`document_create`" in body and "dashboard_draft" not in body
        assert api("projects/smoke/files/run-python", {"code": "print(7 * 6)"})["stdout"].strip() == "42"
        api("projects/smoke/files/run-sql", {"sql": "create table sales as select 42 as n"})
        draft = api(
            "projects/smoke/documents",
            {
                "title": "report",
                "datasets": ["sales"],
                "widgets": [{"type": "data_table", "title": "Count", "query": {"view": "sales", "columns": ["n"]}}],
            },
        )
        # Exercise the actual bundled export shell, including its three precompressed assets.
        report = api(
            "projects/smoke/documents/" + draft["document_id"] + "/export",
            {"mode": "wasm", "wasm_runtime": "inline"},
        )
        html = Path(report["output_path"]).read_bytes()
        assert len(html) == report["bytes"] and b"/*__BI_HARNESS_PAYLOAD__*/null" not in html
        assert type(report["file_size_mb"]) in (int, float) and report["file_size_mb"] > 0
        assert report["pruned_views"]["sales"] == ["n"]
        for key in ("wasm_gzip_b64", "worker_gzip_b64", "parquet_gzip_b64"):
            assert f'"{key}":"H4sI'.encode() in html, f"Missing compressed asset {key}"
        del html
        # The MCP process opens the archive by a project-relative path in a different
        # project from the source draft, so it must import the BIHX, not reuse a cache.
        file = root / "收入 #50% 与预算.BIHX"
        api(
            "projects/smoke/documents/" + draft["document_id"] + "/save",
            {"path": str(file), "revision": draft["revision"]},
        )
        with zipfile.ZipFile(file) as archive:
            assert json.loads(archive.read("manifest.json"))["version"] == 3
            assert "sources.json" in archive.namelist()
        opened = api("documents/open", {"path": str(file)})
        assert opened["title"] == "report"
        base = f"projects/{opened['project_id']}/documents/{opened['document_id']}"
        page = api(base + "/overview")["page"]
        table = next(w for w in page["widgets"] if w["type"] == "data_table")
        assert api(base + f"/widgets/{table['id']}/query", {})["rows"] == [{"n": 42}]
        assert api("mcp/connection-config")["enabled"] is False
        try:
            api("settings/global", {"mcp_server": True})
            config = api("mcp/connection-config")
            assert config["enabled"] is True
            edited = asyncio.run(check_mcp(config, env, profile["project_id"], file.name, opened["document_id"], table))
            check_mcp_client(api, config)
            # Read the actual project draft from the separate Studio sidecar, not the standalone copy.
            board_path = f"{project}/documents/{opened['document_id']}"
            overview = api(f"{board_path}/overview?session_id=new")
            display = api(f"{board_path}/canvas/display")
            assert display["document_id"] == opened["document_id"] and display["project_id"] == profile["project_id"]
            assert display["page"] == overview["page"] and display["change_cursor"] == overview["change_cursor"]
            assert "session" not in display and "chat_history" not in display
            [hero] = [w for w in overview["page"]["widgets"] if w.get("hero_card")]
            assert hero["id"] == edited["id"]
            assert overview["page"]["title"] == hero["title"] == edited["title"] == "Sales report"
            # Replay only the final widget + display events through the same
            # stream as Studio, not just a freshly loaded page snapshot.
            after = max(0, overview["change_cursor"] - 2)
            req = Request(
                f"http://127.0.0.1:{hello['port']}/api/{board_path}/changes/stream?after={after}",
                headers={"Authorization": "Bearer " + token},
            )
            with urlopen(req, timeout=10) as response:
                for _ in range(5):
                    line = response.readline()
                    if line.startswith(b"data: "):
                        widget, display = json.loads(line[6:])["events"]
                        assert widget["widget_id"] == hero["id"] and widget["refresh"] == "display"
                        assert display["kind"] == "display" and display["fields"]["title"] == hero["title"]
                        break
                else:
                    raise AssertionError("Studio did not receive the MCP heading update")
        finally:
            api("settings/global", {"mcp_server": False})
            assert api("mcp/connection-config")["enabled"] is False
        print(
            "PASS: clean startup, file preview, SQL, SQLite, protected imports, project, mentions, skill ZIP, Python, inline WASM export, isolated BIHX v3 sources, save/open, "
            "widget query, MCP client discovery/disable and bundled MCP stdio "
            "(project_list, document_create, document_open, widget_get, card tree, hero patch -> detached display + HTTP + SSE)"
        )
    finally:
        proc.terminate()
        proc.wait(timeout=15)
