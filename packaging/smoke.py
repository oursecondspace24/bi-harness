"""Run against a bundled server with empty HOME and no Python on PATH."""

import io
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
import zipfile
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
        with zipfile.ZipFile(file) as archive:
            assert json.loads(archive.read("manifest.json"))["version"] == 3
            assert "sources.json" in archive.namelist()
        opened = api("documents/open", {"path": str(file)})
        assert opened["title"] == "report"
        base = f"projects/{opened['project_id']}/documents/{opened['document_id']}"
        page = api(base + "/overview")["page"]
        wid = next(w["id"] for w in page["widgets"] if w["type"] == "data_table")
        assert api(base + f"/widgets/{wid}/query", {})["rows"] == [{"n": 42}]
        print(
            "PASS: clean startup, project, mentions, skill ZIP, Python, isolated BIHX v3 sources, save/open and widget query"
        )
    finally:
        proc.terminate()
        proc.wait(timeout=15)
