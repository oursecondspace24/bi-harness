"""Single-file offline HTML report exporter (`snapshot` and `wasm`) with PII guard & column pruning."""

from __future__ import annotations

import base64
import gzip
import html as html_lib
import json
import re
import tempfile
from pathlib import Path
from typing import Any

from bi_harness.core.errors import (
    HarnessError,
    NotFoundError,
    PIIGuardError,
    SizeCircuitBreakerError,
)
from bi_harness.core.macros import resolve_filter_defaults, resolve_project_data_date
from bi_harness.core.storage import replace_text
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso
from bi_harness.data.duckdb_conn import (
    copy_table,
    get_relation_schema,
    list_relations,
    open_project_db,
    quote_ident,
)
from bi_harness.page.manager import PageManager
from bi_harness.query.compiler import (
    compile_semantic_query,
    extract_extra_view_columns_for_pruning,
    extract_query_columns_for_pruning,
)

PII_COL_RE = re.compile(
    r"(phone|mobile|tel|email|mail|id_card|idcard|ssn|passport|bank_card|credit_card|password|secret|token|address|手机号|身份证|邮箱|密码)",
    re.IGNORECASE,
)
EMAIL_VAL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
CN_PHONE_VAL_RE = re.compile(r"^1[3-9]\d{9}$")
CN_IDCARD_VAL_RE = re.compile(r"^\d{17}[\dXx]$")

PAYLOAD_PLACEHOLDER = "/*__BI_HARNESS_PAYLOAD__*/null"


def _scan_pii(
    con,
    view_to_columns: dict[str, list[str]],
) -> list[dict[str, Any]]:
    """Detect likely PII columns by column name heuristics and sample value patterns."""
    findings: list[dict[str, Any]] = []
    for view, cols in view_to_columns.items():
        qv = quote_ident(view)
        for col in cols:
            reasons: list[str] = []
            if PII_COL_RE.search(col):
                reasons.append("column_name_match")
            try:
                samples = [
                    str(r[0]).strip()
                    for r in con.execute(
                        f"SELECT DISTINCT CAST({quote_ident(col)} AS VARCHAR) FROM {qv} WHERE {quote_ident(col)} IS NOT NULL LIMIT 30"
                    ).fetchall()
                ]
                if any(EMAIL_VAL_RE.match(s) for s in samples):
                    reasons.append("email_pattern")
                if any(CN_PHONE_VAL_RE.match(s) for s in samples):
                    reasons.append("cn_mobile_pattern")
                if any(CN_IDCARD_VAL_RE.match(s) for s in samples):
                    reasons.append("cn_idcard_pattern")
            except Exception:
                pass
            if reasons:
                findings.append(
                    {
                        "view": view,
                        "column": col,
                        "reasons": sorted(set(reasons)),
                        "advice": f"请在视图 {view} 中移除或脱敏列 `{col}` 后再导出离线报告。",
                    }
                )
    return findings


def _load_wasm_inline_assets(workspace: Workspace) -> dict[str, str]:
    """Use the same precompressed assets as the Rust exporter when available."""
    export_dir = workspace.root / "bi-shell" / "dist" / "export"
    assets = {
        "wasm_gzip_b64": export_dir / "duckdb.wasm.gz",
        "worker_gzip_b64": export_dir / "duckdb.worker.js.gz",
        "parquet_gzip_b64": export_dir / "parquet.wasm.gz",
    }
    if all(path.is_file() for path in assets.values()):
        return {key: base64.b64encode(path.read_bytes()).decode("ascii") for key, path in assets.items()}

    # Older builds only support a compressed DuckDB module and raw worker/decoder.
    dist_dir = workspace.root / "bi-shell" / "node_modules" / "@duckdb" / "duckdb-wasm" / "dist"
    mvp_wasm = dist_dir / "duckdb-mvp.wasm"
    mvp_worker = dist_dir / "duckdb-browser-mvp.worker.js"
    decoder = workspace.root / "bi-shell/node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm"
    if not mvp_wasm.exists() or not mvp_worker.exists() or not decoder.is_file():
        raise HarnessError(
            "Inline DuckDB-WASM assets not found under bi-shell/node_modules/@duckdb/duckdb-wasm/dist/. "
            "Run `cd bi-shell && npm install && npm run build`, or export with `--wasm-runtime cdn`."
        )
    return {
        "wasm_gzip_b64": base64.b64encode(gzip.compress(mvp_wasm.read_bytes(), compresslevel=6)).decode("ascii"),
        "worker_b64": base64.b64encode(mvp_worker.read_bytes()).decode("ascii"),
        "parquet_b64": base64.b64encode(decoder.read_bytes()).decode("ascii"),
    }


def _default_global_filter_values(page: dict[str, Any]) -> dict[str, Any]:
    vals: dict[str, Any] = {}
    for f in page.get("global_filters", []):
        if f.get("default") is not None:
            vals[f["id"]] = f["default"]
    for sec_ctls in (page.get("section_controls") or {}).values():
        for ctl in sec_ctls or []:
            if ctl.get("default") is not None:
                vals.setdefault(ctl["id"], ctl["default"])
    for w in page.get("widgets", []):
        if w.get("type") == "control_bar":
            for ctl in w.get("controls") or []:
                if ctl.get("default") is not None:
                    vals.setdefault(ctl["id"], ctl["default"])
        elif w.get("type") == "input" and w.get("default") is not None:
            fid = w.get("filter_id") or w.get("id")
            if fid:
                vals.setdefault(fid, w["default"])
    return vals


def _fallback_html_shell(payload: dict[str, Any]) -> str:
    """Minimal self-contained fallback HTML if bi-shell/dist/export/shell.html has not been built yet."""
    page = payload["page"]
    safe_title = html_lib.escape(str(page.get("title", "BI Harness Report")), quote=True)
    safe_subtitle = html_lib.escape(str(page.get("subtitle", "")), quote=True)
    safe_mode = html_lib.escape(str(payload.get("mode") or ""), quote=True)
    safe_exported_at = html_lib.escape(str(payload.get("exported_at") or ""), quote=True)
    payload_json = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{safe_title}</title>
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #f3f6fb; color: #0f2350; }}
    .wrap {{ max-width: 1180px; margin: 24px auto; padding: 0 20px; }}
    .hero {{ background: linear-gradient(135deg, #0b2259, #1d4ed8); color: #fff; padding: 28px; border-radius: 16px; }}
    .card {{ background: #fff; border: 1px solid #e2e8f4; border-radius: 14px; padding: 20px; margin-top: 16px; }}
    pre {{ background: #0f172a; color: #e2e8f0; padding: 14px; border-radius: 10px; overflow: auto; font-size: 12px; }}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <h1>{safe_title}</h1>
      <p>{safe_subtitle}</p>
      <small>Export mode: {safe_mode} · Generated at {safe_exported_at}</small>
    </div>
    <div class="card">
      <p>Frozen BI Shell bundle not built yet. Build <code>bi-shell</code> for full interactive ECharts rendering.</p>
      <pre id="dump"></pre>
    </div>
  </div>
  <script id="bi-harness-payload" type="application/json">{payload_json}</script>
  <script>
    const data = JSON.parse(document.getElementById('bi-harness-payload').textContent);
    document.getElementById('dump').textContent = JSON.stringify({{
      mode: data.mode,
      theme: data.page.theme,
      template: data.page.template,
      widgets: data.page.widgets.map(w => w.id),
      snapshots: Object.keys(data.snapshots || {{}}),
      wasm_tables: Object.keys(data.wasm_parquets || {{}})
    }}, null, 2);
  </script>
</body>
</html>"""


def export_page(
    workspace: Workspace,
    project: ProjectPaths,
    *,
    mode: str = "snapshot",
    with_lineage: bool = False,
    wasm_runtime: str = "inline",
    output_path: str | None = None,
    allow_pii: bool = False,
    max_data_mb: float = 25.0,
    active_global_filters: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Export current project page to a single interactive offline HTML report."""
    if mode not in ("snapshot", "wasm"):
        raise HarnessError(f"Unsupported export mode '{mode}'. Choose 'snapshot' or 'wasm'.")
    if wasm_runtime not in ("inline", "cdn"):
        raise HarnessError(f"Unsupported wasm_runtime '{wasm_runtime}'. Choose 'inline' or 'cdn'.")

    pm = PageManager(workspace, project)
    inspected = pm.inspect_page()
    page = inspected.get("page")
    if not page:
        raise NotFoundError("No initialized page found to export. Run `bih page init` first.")

    eff_data_date = resolve_project_data_date(project, page)
    default_filters = _default_global_filter_values(page)
    # An explicit empty selection from Studio is distinct from a CLI export
    # with no override. Store the very same state used to compute the rows.
    if active_global_filters is not None:
        default_filters = active_global_filters
    default_filters = resolve_filter_defaults(default_filters, eff_data_date)

    global_filter_ids = [f["id"] for f in page.get("global_filters", [])]
    for sec_ctls in (page.get("section_controls") or {}).values():
        for ctl in sec_ctls or []:
            if ctl.get("id") and ctl["id"] not in global_filter_ids:
                global_filter_ids.append(ctl["id"])
    for w in page.get("widgets", []):
        if w.get("type") == "control_bar":
            for ctl in w.get("controls") or []:
                if ctl.get("id") and ctl["id"] not in global_filter_ids:
                    global_filter_ids.append(ctl["id"])
        elif w.get("type") == "input":
            fid = w.get("filter_id") or w.get("id")
            if fid and fid not in global_filter_ids:
                global_filter_ids.append(fid)

    # Enforce BIHX v3 reference-only sharing policy on HTML/WASM exports so
    # local reference tables and their derived views never leak into HTML files.
    omitted_datasets: list[str] = []
    excluded_folded: set[str] = set()
    external_mod = None
    if project.document_id:
        from bi_harness.page import external as _external

        external_mod = _external
        local_meta_path = project.document_dir / "local.json"
        if local_meta_path.is_file():
            doc_meta = json.loads(local_meta_path.read_text(encoding="utf-8"))
            all_names = list(doc_meta.get("datasets") or [])
            included_names = set(_external.included(doc_meta, all_names))
            omitted_datasets = sorted((set(all_names) - included_names) | set(doc_meta.get("missing") or []))
            excluded_folded = {n.lower() for n in omitted_datasets}

    global_filter_ids = list(dict.fromkeys([*global_filter_ids, *default_filters]))
    # Collect referenced views & pruned columns
    view_to_columns: dict[str, set[str]] = {}
    with open_project_db(project, read_only=True, attach_scratch=True) as con:
        available_relations = {r["name"].lower(): r["name"] for r in list_relations(con)}
        for w in page.get("widgets", []):
            q = w.get("query")
            if q and q.get("view"):
                v = q["view"]
                if v.lower() not in excluded_folded and v.lower() in available_relations:
                    schema = get_relation_schema(con, v)
                    pruned = extract_query_columns_for_pruning(q, schema, global_filter_ids, data_date=eff_data_date)
                    view_to_columns.setdefault(v, set()).update(pruned)
                    extra_names: list[str] = list(q.get("extra_views") or [])
                    if q.get("sql_query"):
                        try:
                            compiled = compile_semantic_query(
                                q, schema, active_global_filters={}, data_date=eff_data_date
                            )
                            for rv in compiled.referenced_views:
                                if rv != v.lower() and rv not in {e.lower() for e in extra_names}:
                                    canon = available_relations.get(rv)
                                    if canon:
                                        extra_names.append(canon)
                        except Exception:
                            pass
                    for ev in extra_names:
                        if ev.lower() in excluded_folded or ev.lower() not in available_relations:
                            continue
                        ev_schema = get_relation_schema(con, ev)
                        ev_pruned = extract_extra_view_columns_for_pruning(
                            q,
                            schema,
                            ev,
                            ev_schema,
                            global_filter_ids,
                            data_date=eff_data_date,
                        )
                        view_to_columns.setdefault(ev, set()).update(ev_pruned)
            if w.get("type") == "kpi_strip":
                for item in w.get("items", []):
                    sv = item.get("sparkline_view")
                    if sv and sv.lower() not in excluded_folded and sv.lower() in available_relations:
                        schema = get_relation_schema(con, sv)
                        valid = {c["name"] for c in schema}
                        cols = {c for c in (item.get("sparkline_x"), item.get("sparkline_y")) if c in valid}
                        for fid in global_filter_ids:
                            mapped = (q or {}).get("filter_bindings", {}).get(fid, fid)
                            if mapped in valid:
                                cols.add(mapped)
                        view_to_columns.setdefault(sv, set()).update(cols or valid)

        # 1. PII Guard across all exported view columns
        pii_findings = _scan_pii(con, {v: sorted(cols) for v, cols in view_to_columns.items()})
        if pii_findings and not allow_pii:
            raise PIIGuardError(
                f"Export blocked by PII guard: detected {len(pii_findings)} potentially sensitive column(s). "
                "Remove/mask these columns in your mart_* view or pass `--allow-pii` if intentionally authorized.",
                details={"pii_findings": pii_findings},
            )

        # 2. Evaluate snapshot queries (always embedded as instant initial state + snapshot fallback)
        snapshots: dict[str, Any] = {}
        for w in page.get("widgets", []):
            blocked = external_mod.missing_result(w, omitted_datasets) if (external_mod and omitted_datasets) else None
            if blocked is not None:
                snapshots[w["id"]] = blocked
            else:
                snapshots[w["id"]] = pm.query_widget_data(w["id"], default_filters, con=con, candidate=w, snapshot=page)

        # 3. For `wasm` mode: export column-pruned Parquet tables + check size budget
        wasm_parquets: dict[str, dict[str, Any]] = {}
        total_parquet_bytes = 0
        if mode == "wasm":
            for view, cols in sorted(view_to_columns.items()):
                col_list = sorted(cols)
                with tempfile.NamedTemporaryFile(suffix=".parquet", delete=False) as tf:
                    tmp_p = Path(tf.name)
                try:
                    copy_table(project, con, view, tmp_p, col_list)
                    raw_bytes = tmp_p.read_bytes()
                    row_cnt = int(con.execute(f"SELECT COUNT(*) FROM {quote_ident(view)}").fetchone()[0])
                finally:
                    tmp_p.unlink(missing_ok=True)

                total_parquet_bytes += len(raw_bytes)
                if total_parquet_bytes > max_data_mb * 1024 * 1024:
                    raise SizeCircuitBreakerError(
                        f"Pruned Parquet payload exceeded limit ({total_parquet_bytes / (1024 * 1024):.2f} MB > {max_data_mb} MB). "
                        "Use `--mode snapshot` or aggregate your base view to a coarser grain.",
                        details={
                            "total_parquet_bytes": total_parquet_bytes,
                            "max_data_mb": max_data_mb,
                            "view": view,
                        },
                    )
                wasm_parquets[view] = {
                    "columns": col_list,
                    "schema": [c for c in get_relation_schema(con, view) if c["name"] in cols],
                    "row_count": row_cnt,
                    "bytes": len(raw_bytes),
                    "parquet_b64": base64.b64encode(raw_bytes).decode("ascii"),
                }

    lineage_data = None
    if with_lineage and project.lineage_path.exists():
        lineage_data = json.loads(project.lineage_path.read_text(encoding="utf-8"))

    metric_tree_data = None
    mt_path = project.metric_tree_path
    if mt_path.exists():
        metric_tree_data = json.loads(mt_path.read_text(encoding="utf-8"))

    wasm_assets: dict[str, str] | None = None
    if mode == "wasm" and wasm_runtime == "inline":
        wasm_assets = _load_wasm_inline_assets(workspace)

    from bi_harness.page.catalog import CatalogManager

    cat = CatalogManager(workspace, project)
    all_cat = cat.list_all()
    active_custom_theme = next((t for t in all_cat["custom_themes"] if t.get("id") == page.get("theme")), None)
    used_comp_ids = {
        str(w.get("component_id"))
        for w in page.get("widgets", [])
        if w.get("type") == "custom_component" and w.get("component_id")
    }
    embedded_custom_components = {c["id"]: c for c in all_cat["components"] if c.get("id") in used_comp_ids}

    payload: dict[str, Any] = {
        "schema_version": 1,
        "mode": mode,
        "wasm_runtime": wasm_runtime if mode == "wasm" else None,
        "exported_at": utc_now_iso(),
        "project_id": project.project_id,
        "page": page,
        "custom_theme": active_custom_theme,
        "custom_components": embedded_custom_components,
        "default_filters": default_filters,
        "snapshots": snapshots,
        "lineage": lineage_data,
        "metric_tree": metric_tree_data,
        "wasm_parquets": wasm_parquets if mode == "wasm" else None,
        "wasm_assets": wasm_assets,
        "pii_warnings": pii_findings,
        "omitted_datasets": omitted_datasets,
    }

    shell_tpl = workspace.root / "bi-shell" / "dist" / "export" / "shell.html"
    if shell_tpl.exists():
        html = shell_tpl.read_text(encoding="utf-8")
        safe_json = json.dumps(payload, ensure_ascii=False).replace("</", "<\\/")
        if PAYLOAD_PLACEHOLDER in html:
            html = html.replace(PAYLOAD_PLACEHOLDER, safe_json, 1)
        else:
            inject_tag = f"<script>window.__BI_HARNESS_EXPORT__ = {safe_json};</script>"
            html = html.replace("</head>", inject_tag + "\n</head>", 1)
        used_shell = str(shell_tpl)
    else:
        html = _fallback_html_shell(payload)
        used_shell = "fallback_minimal"

    exports_dir = project.exports_dir
    exports_dir.mkdir(parents=True, exist_ok=True)
    if output_path:
        out_file = Path(output_path).expanduser()
        if not out_file.is_absolute():
            out_file = (workspace.root / out_file).resolve()
        out_file.parent.mkdir(parents=True, exist_ok=True)
    else:
        out_file = exports_dir / f"{project.project_id}_{mode}.html"

    replace_text(out_file, html)
    total_size = out_file.stat().st_size

    return {
        "status": "ok",
        "mode": mode,
        "wasm_runtime": wasm_runtime if mode == "wasm" else None,
        "output_path": str(out_file),
        "file_size_bytes": total_size,
        "file_size_mb": round(total_size / (1024 * 1024), 2),
        "pruned_views": {v: sorted(cols) for v, cols in view_to_columns.items()},
        "total_parquet_bytes": total_parquet_bytes,
        "pii_warnings": pii_findings,
        "omitted_datasets": omitted_datasets,
        "with_lineage": with_lineage,
        "shell_template": used_shell,
    }
