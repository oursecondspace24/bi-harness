"""Real DuckDB/BIHX smoke. Run with the packaged service binary."""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

if __name__ == "__main__":
    binary = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        data = root / "data"
        data.mkdir()
        path = data / "orders.csv"
        path.write_text("region,amount\nEast,4\nWest,9\nEast,3\n")

        def start(name):
            global process
            runtime = root / name
            runtime.mkdir(exist_ok=True)
            process = subprocess.Popen(
                [binary],
                cwd=runtime,
                text=True,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                env={"HOME": str(runtime)},
            )
            rpc(
                "initialize",
                {
                    "version": 1,
                    "root": str(data),
                    "dataDir": str(runtime),
                    "workspace": "w",
                },
            )

        def rpc(method, args=None, snapshot=None, reject=False):
            params = (
                {"args": args or {}, "thread": "t", "context": snapshot}
                if method != "initialize"
                else args
            )
            process.stdin.write(
                json.dumps(
                    {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
                )
                + "\n"
            )
            process.stdin.flush()
            res = json.loads(process.stdout.readline())
            assert ("error" in res) == reject, (method, res)
            return res.get("result")

        start("one")
        if "--formats" in sys.argv:
            import duckdb
            import openpyxl

            excel = openpyxl.Workbook()
            excel.active.title = "Sheet1"
            excel.active.append(["amount"])
            excel.active.append([17])
            excel.save(data / "other.xlsx")
            with duckdb.connect(str(data / "source.duckdb")) as db:
                db.execute("CREATE TABLE external_data AS SELECT 24 AS amount")
            assert {"other.xlsx", "source.duckdb", "orders.csv"} <= set(rpc("sources"))
            assert rpc("inspect", {"path": "other.xlsx"})["tables"]
            assert rpc("inspect", {"path": "source.duckdb"})["tables"]
            rpc(
                "import",
                {"path": "other.xlsx", "table": "excel", "sheet_name": "Sheet1"},
            )
            rpc(
                "import",
                {
                    "path": "source.duckdb",
                    "table": "external_rows",
                    "source_table": "external_data",
                    "source_schema": "main",
                },
            )
            assert (
                rpc(
                    "query",
                    {
                        "sql": "select cast(a.amount as integer) + b.amount as total from excel a, external_rows b"
                    },
                )["rows"][0]["total"]
                == 41
            )
            print("Excel and DuckDB discovery / import / query OK")
        rpc("inspect", {"path": "../orders.csv"}, reject=True)
        rpc("import", {"path": "orders.csv", "table": "orders"})
        assert rpc("schema")
        assert (
            rpc("query", {"sql": "select sum(amount) as total from orders"})["rows"][0][
                "total"
            ]
            == 16
        )
        rpc("query", {"sql": "delete from orders"}, reject=True)
        rpc("query", {"sql": "select * from read_csv('orders.csv')"}, reject=True)
        rpc(
            "create",
            {
                "path": "sales.bihx",
                "table": "orders",
                "label": "region",
                "value": "amount",
                "title": "Sales",
            },
        )
        board = rpc("open", {"path": "sales.bihx"})
        assert board["widgets"][0]["data"]["row_count"] == 2
        snap = {k: board[k] for k in ("path", "revision", "documentId")}
        snap["widgetId"] = "chart"
        ctx = {"workspaceId": "w", "threadId": "t", "values": {"bi.selection": snap}}
        rpc("patch", {"title": "Wrong"}, dict(ctx, threadId="other"), reject=True)
        rpc("patch", {"title": "Updated"}, ctx)
        rpc("patch", {"title": "Stale"}, ctx, reject=True)
        rpc("save", snap, reject=True)
        process.terminate()
        process.wait()
        start("one")
        board = rpc("open", {"path": "sales.bihx"})
        assert board["dirty"]
        rpc("discard", board)
        assert not rpc("open", {"path": "sales.bihx"})["dirty"]
        rpc("patch", {"title": "Updated"}, ctx)
        board = rpc("open", {"path": "sales.bihx"})
        rpc("save", board)
        process.stdin.close()
        assert process.wait(5) == 0
        start("two")
        fresh = rpc("open", {"path": "sales.bihx"})
        assert not fresh["dirty"] and any(
            w["title"] == "Updated" for w in fresh["widgets"]
        )
        selected = {k: fresh[k] for k in ("path", "revision", "documentId")}
        ctx["values"]["bi.selection"] = {**selected, "widgetId": "chart"}
        rpc("patch", {"title": "Rescued"}, ctx)
        dirty = rpc("open", {"path": "sales.bihx"})
        (data / "sales.bihx").write_bytes(b"external version")
        rpc("save", dirty, reject=True)
        rpc("save", {**dirty, "saveAs": "sales.bihx"}, reject=True)
        rpc("save", {**dirty, "path": "other.bihx", "saveAs": "copy.bihx"}, reject=True)
        rpc("save", {**dirty, "saveAs": "copy.bihx"})
        assert (data / "sales.bihx").read_bytes() == b"external version"
        assert rpc("open", {"path": "copy.bihx"})["widgets"][0]["title"] == "Rescued"
        # Full Studio editing goes through the same private stdio transport.
        history = data / ".bih" / "sessions" / "analyst" / "events.jsonl"
        history.parent.mkdir(parents=True)
        original = (
            json.dumps({"seq": 1, "kind": "turn_start", "message": "Quarterly audit"})
            + "\n"
        )
        history.write_text(original)
        assert rpc("history")["sessions"] == ["analyst"]
        assert (
            rpc("history", {"session": "analyst"})["messages"][0]["text"]
            == "Quarterly audit"
        )
        assert history.read_text() == original
        rpc("history", {"session": "../bad"}, reject=True)
        rpc("skill", {"name": "bad"}, reject=True)
        assert "instructions" in rpc("skill", {"name": "trend"})
        rpc("import", {"path": "orders.csv", "table": "orders"})
        rpc("new", {"title": "Analysis", "path": "test.bihx", "datasets": ["orders"]})
        ref = {"path": "test.bihx"}

        def studio(route, body=None, method=None, reject=False):
            r = dict(
                ref,
                route=route,
                body=body,
                method=method or ("GET" if body is None else "POST"),
            )
            out = rpc("studio", {"request": r}, reject=reject)
            if not reject:
                ref.update({k: out[k] for k in ("documentId", "revision")})
                return out["data"]

        assert studio("snapshot")["model"]["relations"]
        assert studio("schemas/data_table")["minimal_example"]
        assert (
            studio("feed", {"after": studio("snapshot")["change_cursor"]}, "GET")[
                "events"
            ]
            == []
        )
        studio("files/read?path=orders.csv", reject=True)
        studio("external/inspect", {"path": "../secrets.csv"}, reject=True)
        assert studio("external/inspect", {"path": "orders.csv"})["tables"]
        studio(
            "views",
            {"revision": "stale", "view_name": "v", "sql_text": "select * from orders"},
            reject=True,
        )
        for name, sql in (
            (
                "regional",
                "select region, sum(amount) as total from orders group by region",
            ),
            ("overall", "select sum(total) as total from regional"),
        ):
            studio(
                "views",
                {"revision": ref["revision"], "view_name": name, "sql_text": sql},
            )
        assert studio("sql", {"sql": "select * from overall"})["rows"][0]["total"] == 16
        studio("sql", {"sql": "delete from orders"}, reject=True)
        assert isinstance(studio("feed", {"after": 0}, "GET")["history"], dict)
        assert len(studio("snapshot")["model"]["views"]) == 2
        rpc("discard", ref)
        assert not studio("snapshot")["model"]["views"]
        ctx["values"]["bi.selection"] = ref
        rpc(
            "view",
            {"name": "working", "sql": "select amount * 2 as value from orders"},
            ctx,
        )
        rpc("view", {"name": "stale", "sql": "select * from working"}, ctx, reject=True)
        assert studio("snapshot")["model"]["views"][0]["view"] == "working"
        assert (
            rpc("board_query", {"sql": "select sum(value) as total from working"}, ctx)[
                "rows"
            ][0]["total"]
            == 32
        )
        rpc("note", {"title": "Revenue", "content": "Exclude cancelled orders"}, ctx)
        assert "Exclude cancelled orders" in str(rpc("memory", {}, ctx))
        assert rpc("catalog", {}, ctx)["builtin_themes"]
        filters = [
            {
                "id": "region",
                "type": "select",
                "label": "Region",
                "options": [
                    {"label": "All", "value": "ALL"},
                    {"label": "East", "value": "East"},
                ],
            }
        ]
        studio("configure", {"global_filters": filters})
        assert studio("snapshot")["page"]["global_filters"] == filters
        for spec in [
            {"type": "layout", "id": "summary", "title": "Summary", "layout": "stack"},
            {
                "type": "insight_markdown",
                "id": "insight",
                "markdown": "hello",
                "title": "Notes",
            },
        ]:
            rpc("insert", {"spec": spec}, ctx)
            studio("snapshot")
        ref["widgetId"] = "insight"
        rpc("edit", {"patch": {"markdown": "Updated note"}}, ctx)
        studio("snapshot")
        rpc(
            "tree",
            {"spec": {"action": "move", "parent_id": "summary", "index": 0}},
            ctx,
        )
        widgets = studio("snapshot")["page"]["widgets"]
        note = next(w for w in widgets if w["id"] == "insight")
        assert note["markdown"] == "Updated note" and note["parent_id"] == "summary"
        ref.pop("widgetId")
        studio("configure", {"meta": {"title": "Annual report"}})
        assert studio("snapshot")["page"]["title"] == "Annual report"
        rpc("save", ref)
        for mode in ("snapshot", "wasm"):
            settings = {
                "filename": mode + ".html",
                "mode": mode,
                "wasm_runtime": "inline",
                "with_lineage": True,
                "allow_pii": False,
            }
            studio("export", settings)
            assert (data / settings["filename"]).stat().st_size > 5000
            studio("export", settings, reject=True)
        rpc("new", {"title": "Blank", "path": "blank.bihx", "datasets": []})
        assert not rpc("open", {"path": "blank.bihx"})["dirty"]
        page = data / ".bih" / "page.json"
        page.write_text(
            json.dumps(
                {
                    "widgets": [
                        {
                            "id": "summary",
                            "type": "insight_markdown",
                            "title": "Summary",
                            "markdown": "OK",
                        }
                    ]
                }
            )
        )
        rpc(
            "new",
            {"path": "legacy.bihx", "datasets": [], "legacy": True, "title": "Import"},
        )
        assert rpc("open", {"path": "legacy.bihx"})["widgets"][0]["id"] == "summary"
        print(
            "Studio journal / skills / chained views / discard / agent SQL / HTML + WASM OK"
        )
        process.stdin.close()
        assert process.wait(5) == 0
        print("BIHX restart / recovery / stale write / reopen OK")
