"""Raw file SQL, document queries and legacy caches have distinct targets."""

import json
from dataclasses import replace

import duckdb
import pytest

from bi_harness.fs.manager import DirectorySandbox
from bi_harness.page import documents, models


@pytest.fixture
def project(isolated_workspace, tmp_path):
    folder = tmp_path / "目录"
    folder.mkdir()
    (folder / "orders.csv").write_text("region,n\nEast,8\nWest,3\n", encoding="utf8")
    extra = tmp_path / "附加目录"
    extra.mkdir()
    (extra / "Bob's costs.csv").write_text("region,fee\nEast,2\nWest,1\n", encoding="utf8")
    p = isolated_workspace.open_folder(folder, initialize=False)
    return isolated_workspace, replace(p, extra_roots=(extra,))


def test_mounted_file_query_does_not_initialize_project(project):
    ws, p = project
    result = DirectorySandbox(ws, p).run_sql(
        """-- 零拷贝直查
        SELECT region, n - fee AS net, '@附加目录/not-a-file.csv' AS label
        FROM read_csv_auto('orders.csv', header=true) AS orders
        JOIN read_csv_auto('@附加目录/Bob''s costs.csv') AS costs USING(region)
        ORDER BY 1""",
        file_preview=True,
    )
    assert result["status"] == "ok", result
    assert [r["net"] for r in result["rows"]] == [6, 2]
    assert result["rows"][0]["label"] == "@附加目录/not-a-file.csv"
    assert not p.runtime_dir.exists()


def test_plain_doc_query_is_read_only_and_preview_sees_no_tables(project):
    ws, p = project
    d = documents.document(p, documents.create_draft(ws, p, "draft", [])["document_id"])
    models.ingest(ws, d, "orders.csv", "orders")
    sb = DirectorySandbox(ws, d)
    assert sb.run_sql("SELECT sum(n) AS n FROM orders")["rows"] == [{"n": 11}]
    assert sb.run_sql("UPDATE orders SET n=42")["status"] == "error"
    assert sb.run_sql("SELECT * FROM orders", file_preview=True)["status"] == "error"
    assert sb.run_sql("SELECT n FROM 'orders.csv' ORDER BY n", file_preview=True)["rows"][0]["n"] == 3
    assert not p.duckdb_path.exists()


def test_independent_of_unbound_user_database_or_previous_cache(project):
    ws, p = project
    (p.root / "workspace.duckdb").write_bytes(b"not a BI Harness DB")
    p.runtime_dir.mkdir()
    p.duckdb_path.write_bytes(b"obsolete cache")
    sb = DirectorySandbox(ws, p)
    for kwargs in ({"file_preview": True}, {"read_only": True}):
        result = sb.run_sql("SELECT sum(n) AS n FROM read_csv_auto('orders.csv')", **kwargs)
        assert result["status"] == "ok", result
        assert result["rows"] == [{"n": 11}]
    assert p.duckdb_path.read_bytes() == b"obsolete cache"
    assert (p.root / "workspace.duckdb").read_bytes() == b"not a BI Harness DB"


def test_parquet_json_and_nonfinite_values_are_json_safe(project):
    ws, p = project
    mount = p.extra_roots[0]
    (mount / "counts.jsonl").write_text('{"id":1}\n', encoding="utf8")
    with duckdb.connect(":memory:") as db:
        db.sql("SELECT 1 AS id,'NaN'::DOUBLE AS val").write_parquet(str(mount / "numbers.parquet"))
    sb = DirectorySandbox(ws, p)
    result = sb.run_sql(
        """SELECT val, ['Infinity'::DOUBLE, '-Infinity'::DOUBLE] AS vals
        FROM read_parquet('@附加目录/numbers.parquet')
        JOIN read_json_auto('@附加目录/counts.jsonl') USING(id)""",
        file_preview=True,
    )
    assert result["status"] == "ok", result
    assert result["rows"] == [{"val": None, "vals": [None, None]}]
    json.dumps(result, allow_nan=False)
    preview = sb.preview_data_file("@附加目录/numbers.parquet")
    assert preview["rows"][0]["val"] is None
    json.dumps(preview, allow_nan=False)
