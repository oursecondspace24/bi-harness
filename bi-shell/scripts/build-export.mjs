// Prepare the offline engine once per frontend build, never per report.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const out = 'dist/export';
const assets = {
  'duckdb.wasm': '@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm',
  'duckdb.worker.js': '@duckdb/duckdb-wasm/dist/duckdb-browser-mvp.worker.js',
  'parquet.wasm': 'parquet-wasm/esm/parquet_wasm_bg.wasm',
};
for (const [name, source] of Object.entries(assets)) {
  writeFileSync(`${out}/${name}.gz`, gzipSync(readFileSync(`node_modules/${source}`)));
}
copyFileSync(`${out}/export.html`, `${out}/shell.html`);
