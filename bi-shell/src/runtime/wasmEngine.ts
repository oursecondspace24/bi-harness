import type { ExportPayload, WidgetQueryResult, WidgetSpec } from '../types';
import { compileClientSemanticQuery } from './queryCompiler';
import { initSync as initParquet, readParquet } from 'parquet-wasm/esm';

function b64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

// Older exports and BIHX archives supply some or all assets uncompressed.
async function decodeAsset(gzip?: string, raw?: string) {
  if (gzip) {
    const source = new Blob([b64ToUint8Array(gzip)]);
    return new Response(source.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  }
  if (!raw) throw new Error('内嵌运行时资源缺失');
  return b64ToUint8Array(raw).buffer;
}

export class OfflineWasmEngine {
  private db: unknown = null;
  private conn: unknown = null;
  private tableSchemas: Record<string, string[]> = {};
  private dataDate: string | null = null;
  private ready = false;

  async init(payload: ExportPayload): Promise<void> {
    if (this.ready || payload.mode !== 'wasm' || !payload.wasm_parquets) return;
    this.dataDate = payload.page?.data_date || null;
    if (typeof window !== 'undefined' && window.location?.protocol === 'file:') {
      throw new Error(
        'file:// 本地协议下浏览器限制 Blob Worker 启动，已自动降级为静态快照；请通过本地 HTTP 或 Studio「新标签页预览」打开以启用离线动态重算',
      );
    }
    const duckdb = await import('@duckdb/duckdb-wasm');

    let workerUrl: string;
    let wasmUrl: string;

    const assets = payload.wasm_assets;
    if (assets && (assets.worker_b64 || assets.worker_gzip_b64) && (assets.wasm_gzip_b64 || assets.wasm_b64)) {
      const [script, wasm] = await Promise.all([
        decodeAsset(assets.worker_gzip_b64, assets.worker_b64),
        decodeAsset(assets.wasm_gzip_b64, assets.wasm_b64),
      ]);
      workerUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
      wasmUrl = URL.createObjectURL(new Blob([wasm], { type: 'application/wasm' }));
    } else if (payload.wasm_runtime === 'inline') {
      throw new Error('内联 DuckDB-WASM 运行时资源缺失（已禁用外部 CDN 回退）');
    } else {
      const bundles = duckdb.getJsDelivrBundles();
      const bundle = await duckdb.selectBundle(bundles);
      const workerResp = await fetch(bundle.mainWorker!);
      const workerText = await workerResp.text();
      workerUrl = URL.createObjectURL(new Blob([workerText], { type: 'text/javascript' }));
      wasmUrl = bundle.mainModule;
    }

    const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
    let db: InstanceType<typeof duckdb.AsyncDuckDB>;
    let worker: Worker | undefined;
    try {
      worker = new Worker(workerUrl);
      db = new duckdb.AsyncDuckDB(logger, worker);
      await db.instantiate(wasmUrl);
    } catch (err) {
      worker?.terminate();
      throw err;
    } finally {
      // The worker has loaded its script and compiled the module by this point.
      URL.revokeObjectURL(workerUrl);
      if (wasmUrl.startsWith('blob:')) URL.revokeObjectURL(wasmUrl);
    }
    const conn = await db.connect();

    // DuckDB's MVP build dynamically downloads its parquet extension on first
    // read_parquet. Inline reports must also work on an uncached, offline host.
    const decoder = assets?.parquet_gzip_b64 || assets?.parquet_b64;
    if (decoder) {
      const data = await decodeAsset(assets?.parquet_gzip_b64, assets?.parquet_b64);
      initParquet({ module: await WebAssembly.compile(data) });
    }
    const identRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
    for (const [viewName, info] of Object.entries(payload.wasm_parquets)) {
      if (!identRe.test(viewName)) {
        throw new Error(`Invalid exported view identifier: ${viewName}`);
      }
      const buf = b64ToUint8Array(info.parquet_b64);
      if (decoder) {
        const stream = readParquet(buf).intoIPCStream();
        await conn.insertArrowFromIPCStream(stream, { name: viewName, create: true });
      } else {
        const fname = `${viewName}.parquet`;
        await db.registerFileBuffer(fname, buf);
        await conn.query(`CREATE OR REPLACE VIEW "${viewName}" AS SELECT * FROM read_parquet('${fname}')`);
      }
      this.tableSchemas[viewName] = info.columns;
    }

    // No extension downloads or file/network readers once the report is initialized.
    await conn.query('SET enable_external_access=false');
    this.db = db;
    this.conn = conn;
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready && Boolean(this.db);
  }

  getTableSchemas(): Record<string, string[]> {
    return this.tableSchemas;
  }

  private local = new Map<string, { view?: string }>();
  getViews() {
    return [...this.local].filter(([, v]) => v.view).map(([view, v]) => ({ view, sql_text: v.view }));
  }
  async writeLocal(op: 'dataset' | 'view', name: string, args: Record<string, unknown>) {
    const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
    if (
      !ident.test(name) ||
      (Object.keys(this.tableSchemas).some((k) => k.toLowerCase() === name.toLowerCase()) && !this.local.has(name))
    )
      throw Error('只能写入本次打开的离线临时数据');
    const conn = this.conn as { query: (sql: string) => Promise<{ schema: { fields: Array<{ name: string }> } }> };
    let query = '';
    if (op === 'dataset') {
      const rows = args.rows as Record<string, unknown>[];
      if (!Array.isArray(rows) || !rows.length || rows.length > 10000) throw Error('请提供 1 至 10000 行数据');
      const keys = Object.keys(rows[0]);
      if (
        !keys.length ||
        keys.some((k) => !ident.test(k)) ||
        rows.some((r) => Object.keys(r).length !== keys.length || keys.some((k) => !(k in r)))
      )
        throw Error('字段名称或行结构不一致');
      const literal = (x: unknown) => {
        if (x === null) return 'NULL';
        if ((typeof x === 'number' && Number.isFinite(x)) || typeof x === 'boolean') return String(x);
        if (typeof x === 'string') return "'" + x.replaceAll("'", "''") + "'";
        throw Error('字段类型不支持');
      };
      const values = rows.map((r) => '(' + keys.map((k) => literal(r[k])).join(',') + ')').join(',');
      query = `CREATE OR REPLACE TEMP TABLE "${name}" (${keys.map((k) => '"' + k + '"').join(',')}) AS VALUES ${values}`;
    } else {
      const sql = String(args.sql || '')
        .trim()
        .replace(/;\s*$/, '');
      if (!/^(select|with)\b/i.test(sql) || sql.includes(';')) throw Error('需要单条 SELECT 查询');
      query = `CREATE OR REPLACE TEMP VIEW "${name}" AS ${sql}`;
    }
    await conn.query(query);
    const result = await conn.query(`SELECT * FROM "${name}" LIMIT 0`);
    this.tableSchemas[name] = result.schema.fields.map((f) => f.name);
    this.local.set(name, op === 'view' ? { view: String(args.sql) } : {});
  }

  async queryWidget(widget: WidgetSpec, activeFilters: Record<string, unknown>): Promise<WidgetQueryResult> {
    if (!this.ready || !this.conn || !widget.query) {
      return { widget_id: widget.id, kind: 'static', rows: (widget.rows as Array<Record<string, unknown>>) || [] };
    }
    const cols = this.tableSchemas[widget.query.view];
    if (!cols) {
      return { widget_id: widget.id, error: `Pruned table '${widget.query.view}' missing in WASM bundle` };
    }
    const compiled = compileClientSemanticQuery(widget.query, cols, activeFilters, this.dataDate);
    const connTyped = this.conn as {
      query: (
        sql: string,
      ) => Promise<{
        toArray: () => Array<{ toJSON: () => Record<string, unknown> }>;
        schema: { fields: Array<{ name: string }> };
      }>;
    };
    const table = await connTyped.query(compiled.sql);
    const rows = table.toArray().map((r) => {
      const obj = r.toJSON();
      const normalized: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        normalized[k] = typeof v === 'bigint' ? Number(v) : v;
      }
      return normalized;
    });

    const sparklines: Record<string, Array<Record<string, unknown>>> = {};
    if (widget.type === 'kpi_strip' && Array.isArray(widget.items)) {
      for (const item of widget.items as Array<Record<string, unknown>>) {
        const sv = item.sparkline_view as string | undefined;
        const sx = item.sparkline_x as string | undefined;
        const sy = item.sparkline_y as string | undefined;
        if (sv && sx && sy && this.tableSchemas[sv]) {
          try {
            const spCompiled = compileClientSemanticQuery(
              {
                view: sv,
                dimensions: [sx],
                measures: [{ alias: 'val', op: 'sum', column: sy, round: 2 }],
                filter_bindings: widget.query.filter_bindings || {},
                ignore_filters: widget.query.ignore_filters || [],
                sort: [{ field: sx, direction: 'asc' }],
                limit: 400,
              },
              this.tableSchemas[sv],
              activeFilters,
              this.dataDate,
            );
            const spRes = await connTyped.query(spCompiled.sql);
            sparklines[String(item.field)] = spRes
              .toArray()
              .map((r) => {
                const obj = r.toJSON();
                return { [sx]: obj[sx], val: typeof obj.val === 'bigint' ? Number(obj.val) : obj.val };
              })
              .slice(-45);
          } catch {
            // Optional sparkline errors fail gracefully
          }
        }
      }
    }

    return {
      widget_id: widget.id,
      kind: 'query',
      view: widget.query.view,
      columns: table.schema.fields.map((f) => f.name),
      rows,
      row_count: rows.length,
      compiled_sql: compiled.sql,
      applied_filters: compiled.appliedFilters,
      sparklines,
    };
  }
}
