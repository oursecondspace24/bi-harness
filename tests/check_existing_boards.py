"""Opt-in compatibility probe. Copy only model/DB files; never update real boards."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

from bi_harness.core.macros import resolve_filter_defaults
from bi_harness.core.workspace import Workspace
from bi_harness.page.manager import PageManager
from bi_harness.page.schemas import validate_widget_spec


def check():
    root = Path(__file__).resolve().parents[1]
    total = queries = failures = sql = 0
    paths = list((root / "projects").glob("*/page.json"))
    with TemporaryDirectory() as d:
        os.environ["BIH_WORKSPACE"] = d
        os.environ["BIH_HOME"] = str(Path(d) / "home")
        ws = Workspace(Path(d))
        for i, file in enumerate(paths):
            proj = ws.init_project(f"compat{i}")
            for f in ("page.json", "state.json", "workspace.duckdb", "scratch.duckdb", "lineage.json"):
                src = file.parent / f
                if src.exists():
                    shutil.copyfile(src, proj.root / f)
            pm = PageManager(ws, proj)
            page = pm.inspect_page()["page"]
            controls = list(page.get("global_filters") or [])
            for controls_in_section in (page.get("section_controls") or {}).values():
                controls.extend(controls_in_section)
            for w in page["widgets"]:
                controls.extend(w.get("controls") or [])
            filters = resolve_filter_defaults(
                {x["id"]: x["default"] for x in controls if x.get("default") is not None}, page.get("data_date")
            )
            for j, w in enumerate(page["widgets"]):
                total += 1
                try:
                    model = validate_widget_spec(w)
                    query = w.get("query") or {}
                    if query.get("sql_query"):
                        assert model["query"]["sql_query"] == query["sql_query"]
                        sql += 1
                    result = pm.query_widget_data(w["id"], filters)
                    json.dumps(result, allow_nan=False)
                    if query:
                        queries += 1
                    changed = pm.patch_widget(widget_id=w["id"], patch={"title": "Title only"}, active_filters=filters)
                    assert changed["widget"] == {**w, "title": "Title only"}
                    assert pm.validated_result is None
                except Exception as exc:
                    print("failed:", i, j, w.get("type"), type(exc).__name__)
                    failures += 1
    print(f"boards={len(paths)} widgets={total} query={queries} SQL preserved={sql} failed={failures}")
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    check()
