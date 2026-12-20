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
        process.stdin.close()
        assert process.wait(5) == 0
        print("BIHX restart / recovery / stale write / reopen OK")
