"""Run against a bundled server with empty HOME and no Python on PATH."""

import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.request import Request, urlopen

server = Path(sys.argv[1]).resolve()
assets = Path(sys.argv[2]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    env = {
        "HOME": tmp,
        "BIH_HOME": tmp + "/home",
        "BIH_DOCUMENTS_DIR": tmp + "/documents",
        "BIH_WORKSPACE": str(assets),
        "BIH_DATA_DIR": tmp,
        "PATH": os.defpath,
        "USERPROFILE": tmp,
    }
    for k in ["SystemRoot", "TEMP", "TMP", "TMPDIR", "WINDIR"]:
        if k in os.environ:
            env[k] = os.environ[k]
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
        profile = api("studio/bootstrap", {})
        project = "projects/" + profile["project_id"]
        root = Path(profile["default_root"])
        assert root == Path(tmp).resolve() / "documents" / "BI Harness"
        assert not api(project + "/overview?session_id=new")["sessions"]
        assert not list(root.iterdir())
        (root / "orders.csv").write_text("n\n3\n4\n", encoding="utf-8")
        assert api(project + "/mentions?q=orders")["paths"][0]["path"] == "orders.csv"
        sample = api(project + "/documents", {"title": "Monthly totals"})
        scoped = project + "/documents/" + sample["document_id"]
        assert api(scoped + "/files/ingest-to-db", {"path": "orders.csv", "table_name": "orders"})["row_count"] == 2
        api(scoped + "/views", {"view_name": "mart_total", "sql_text": "SELECT SUM(n) AS n FROM orders"})
        assert api(scoped + "/files/run-sql", {"sql": "SELECT n FROM mart_total"})["rows"] == [{"n": 7}]
        assert not (root / ".bih" / "workspace.duckdb").exists()
        assert not api(project + "/overview?session_id=new")["relations"]
        assert api("projects", {"project_id": "smoke", "title": "Smoke"})["project_id"] == "smoke"
        assert any(s["name"] == "gap" for s in api("skills")["skills"])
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
        file = Path(tmp) / "demo.bihx"
        api(
            "projects/smoke/documents/" + draft["document_id"] + "/save",
            {"path": str(file), "revision": draft["revision"]},
        )
        opened = api("documents/open", {"path": str(file)})
        assert opened["title"] == "report"
        base = f"projects/{opened['project_id']}/documents/{opened['document_id']}"
        wid = api(base + "/overview")["page"]["widgets"][0]["id"]
        assert api(base + f"/widgets/{wid}/query", {})["rows"] == [{"n": 42}]
        print(
            "PASS: clean startup, project, mentions, skills, Python, isolated BIHX models, save/open and widget query"
        )
    finally:
        proc.terminate()
        proc.wait(timeout=15)
