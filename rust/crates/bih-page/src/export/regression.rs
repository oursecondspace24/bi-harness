use super::*;

fn fixture(query: Value) -> (tempfile::TempDir, Workspace, ProjectPaths) {
    let tmp = tempfile::tempdir().unwrap();
    let ws = Workspace::new(Some(tmp.path()));
    assert_eq!(ws.root, tmp.path().canonicalize().unwrap());
    assert_eq!(ws.data_dir, ws.root);
    let dir = ws.root.join("bi-shell/dist/export");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("shell.html"), "/*__BI_HARNESS_PAYLOAD__*/null").unwrap();
    let p = ws.init_project("demo", None, "").unwrap();
    let con = open_project_db(&p, false).unwrap();
    con.execute_batch(
        "CREATE TABLE sales AS SELECT * FROM (VALUES
        ('east',42,'one@example.test'), ('west',19,'two@example.test')) t(region,n,contact_email);",
    )
    .unwrap();
    fs::write(
        p.page_path(),
        json!({
            "title":"Sales", "widgets":[
                {"id":"table1","type":"data_table","query":query},
                {"id":"manual","type":"data_table","rows":[{"v":"manual row"}]}
            ]
        })
        .to_string(),
    )
    .unwrap();
    (tmp, ws, p)
}

fn payload(result: &Value) -> Value {
    let bytes = fs::read(result["output_path"].as_str().unwrap()).unwrap();
    assert_eq!(result["bytes"], bytes.len());
    assert_eq!(result["file_size_bytes"], bytes.len());
    assert!(result["file_size_mb"].is_number());
    serde_json::from_slice(&bytes).unwrap()
}

fn wasm() -> ExportOptions {
    ExportOptions {
        mode: "wasm".into(),
        wasm_runtime: "cdn".into(),
        ..Default::default()
    }
}

#[test]
fn active_filters_drive_snapshots_and_offline_columns() {
    let (_tmp, ws, p) = fixture(json!({"view":"sales","columns":["n"]}));
    let mut page: Value = serde_json::from_slice(&fs::read(p.page_path()).unwrap()).unwrap();
    page["global_filters"] = json!([{"id":"region","default":"west"}]);
    fs::write(p.page_path(), page.to_string()).unwrap();
    fs::write(p.lineage_path(), r#"{"nodes":["sales"]}"#).unwrap();
    let first = payload(&export_page(&ws, &p, "snapshot", None).unwrap());
    assert_eq!(first["snapshots"]["table1"]["rows"], json!([{"n":19}]));
    assert_eq!(
        first["snapshots"]["manual"]["rows"],
        json!([{"v":"manual row"}])
    );
    assert!(first["lineage"].is_null());
    let mut opts = wasm();
    opts.with_lineage = true;
    opts.active_global_filters = Some(Map::from_iter([("region".into(), json!("east"))]));
    let result = export_with_options(&ws, &p, None, &opts).unwrap();
    let html = payload(&result);
    assert_eq!(html["snapshots"]["table1"]["rows"], json!([{"n":42}]));
    assert_eq!(html["default_filters"], json!({"region":"east"}));
    assert_eq!(html["lineage"]["nodes"], json!(["sales"]));
    assert_eq!(
        html["wasm_parquets"]["sales"]["columns"],
        json!(["n", "region"])
    );
    assert_eq!(result["pruned_views"]["sales"], json!(["n", "region"]));
    assert_eq!(html["wasm_parquets"]["sales"]["row_count"], 2);
    assert_eq!(
        html["wasm_parquets"]["sales"]["bytes"],
        result["total_parquet_bytes"]
    );
    assert!(result["total_parquet_bytes"].as_u64().unwrap() > 0);
    opts.active_global_filters = Some(Map::new());
    let cleared = payload(&export_with_options(&ws, &p, None, &opts).unwrap());
    assert_eq!(cleared["default_filters"], json!({}));
    assert_eq!(
        cleared["snapshots"]["table1"]["rows"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn reference_sources_and_their_derivatives_are_omitted_in_both_modes() {
    let (_tmp, ws, mut p) = fixture(json!({"view":"sales","columns":["n"]}));
    let db = p.duckdb_path();
    let page = p.page_path();
    p.document_id = "a".repeat(32);
    fs::create_dir_all(p.document_dir()).unwrap();
    fs::write(p.document_dir().join("local.json"),json!({
        "datasets":["orders","sales"], "files":{"orders":[{"source_id":"source1","filename":"orders.csv"}]},
        "modes":{"source1":"reference"}, "html_dependencies":{"sales":["orders"]}
    }).to_string()).unwrap();
    fs::copy(db, p.duckdb_path()).unwrap();
    fs::copy(page, p.page_path()).unwrap();
    for opts in [ExportOptions::default(), wasm()] {
        let result = export_with_options(&ws, &p, None, &opts).unwrap();
        let html = payload(&result);
        assert_eq!(result["omitted_datasets"], json!(["orders", "sales"]));
        assert_eq!(result["pruned_views"], json!({}));
        assert_eq!(html["snapshots"]["table1"]["kind"], "missing");
        assert_eq!(html["snapshots"]["table1"]["rows"], json!([]));
        assert!(html["wasm_parquets"].is_null());
    }
}

#[test]
fn sensitive_fields_require_confirmation_before_replacing_a_report() {
    let (tmp, ws, p) =
        fixture(json!({"view":"sales","sql_query":"SELECT contact_email FROM sales"}));
    let dest = tmp.path().join("report.html");
    fs::write(&dest, "previous report").unwrap();
    let mut opts = wasm();
    let err = export_with_options(&ws, &p, Some(dest.clone()), &opts).unwrap_err();
    assert_eq!(err.code, "PII_GUARD_BLOCKED");
    assert_eq!(fs::read_to_string(&dest).unwrap(), "previous report");
    opts.allow_pii = true;
    let result = export_with_options(&ws, &p, Some(dest), &opts).unwrap();
    assert_eq!(result["pii_warnings"][0]["column"], "contact_email");
    assert_eq!(
        payload(&result)["wasm_parquets"]["sales"]["columns"],
        json!(["contact_email"])
    );
}

#[test]
fn count_never_exports_an_unrelated_source_column() {
    let (_tmp, ws, p) = fixture(json!({"view":"sales","measures":[{"op":"count","alias":"n"}]}));
    let result = export_with_options(&ws, &p, None, &wasm()).unwrap();
    assert_eq!(result["pruned_views"]["sales"], json!([]));
    assert_eq!(
        payload(&result)["snapshots"]["table1"]["rows"],
        json!([{"n":2}])
    );
}
