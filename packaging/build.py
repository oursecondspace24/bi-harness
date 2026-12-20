"""Build an OS-native sidecar and only the redistributable runtime resources."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

files = [
    "shared/INDEX.md",
    "shared/macros.sql",
    "prompts/system_prompt.md",
    "prompts/mcp_skill.md",
    "bi-shell/dist/export/shell.html",
    "bi-shell/dist/export/duckdb.wasm.gz",
    "bi-shell/dist/export/duckdb.worker.js.gz",
    "bi-shell/dist/export/parquet.wasm.gz",
]
files.append("bi-shell/node_modules/parquet-wasm/esm/parquet_wasm_bg.wasm")
files += [
    "bi-shell/node_modules/@duckdb/duckdb-wasm/dist/" + n for n in ["duckdb-mvp.wasm", "duckdb-browser-mvp.worker.js"]
]
for name in (
    "gap",
    "dashboard",
    "trend",
    "funnel",
    "reconcile",
    "retention",
    "profile",
    "breakdown",
    "html-to-bihx",
    "saas-revenue-audit",
):
    files += ["skills/" + name + "/" + f for f in ("SKILL.md", "skill.json")]
files += [
    "skills/saas-revenue-audit/" + s
    for s in ("macros.sql", "audits/check_refund_reconcile.py", "audits/check_entitlement_overlap.py")
]


def compile_server():
    # Cargo knows the actual output path even with .cargo/config or CARGO_TARGET_DIR.
    messages = subprocess.check_output(
        [
            "cargo", "build", "--locked", "--release", "--bin", "bih-server",
            "--manifest-path", str(ROOT / "rust/Cargo.toml"),
            "--message-format=json-render-diagnostics",
        ],
        cwd=ROOT,
    )
    for line in messages.splitlines():
        artifact = json.loads(line)
        if (
            artifact["reason"] == "compiler-artifact"
            and artifact["target"]["name"] == "bih-server"
            and artifact.get("executable")
        ):
            return Path(artifact["executable"])
    raise RuntimeError("Cargo did not report a bih-server executable")


def main():
    from release import release_identity

    _, version = release_identity()
    tauri = ROOT / "src-tauri"
    triple = next(
        line.split(": ")[1]
        for line in subprocess.check_output(["rustc", "-vV"], text=True).splitlines()
        if line.startswith("host:")
    )
    missing = [name for name in files if not (ROOT / name).is_file()]
    if missing:
        raise RuntimeError(f"Missing desktop runtime resources: {missing}. Run npm run build in bi-shell first.")
    src_bin = compile_server()
    actual = subprocess.check_output([src_bin, "--version"], text=True).strip()
    if actual != f"bih-server {version}":
        raise RuntimeError(f"Expected bih-server {version}, found {actual!r}")
    resources = tauri / "runtime"
    if resources.exists():
        shutil.rmtree(resources)
    for name in files:
        dest = resources / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, dest)
    exe_suffix = ".exe" if sys.platform == "win32" else ""
    binaries_dir = tauri / "binaries"
    binaries_dir.mkdir(parents=True, exist_ok=True)
    dest_bin = binaries_dir / ("bih-server-" + triple + exe_suffix)
    shutil.copyfile(src_bin, dest_bin)
    if sys.platform != "win32":
        os.chmod(dest_bin, 0o755)


if __name__ == "__main__":
    main()
