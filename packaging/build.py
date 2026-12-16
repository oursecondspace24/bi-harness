"""Build an OS-native sidecar and only the redistributable runtime resources."""

import json
import os
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
tauri = ROOT / "src-tauri"
version = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
for file in ("src-tauri/tauri.conf.json", "bi-shell/package.json"):
    assert json.loads(Path(file).read_text())["version"] == version, file
assert tomllib.loads((tauri / "Cargo.toml").read_text())["package"]["version"] == version
triple = next(
    line.split(": ")[1]
    for line in subprocess.check_output(["rustc", "-vV"], text=True).splitlines()
    if line.startswith("host:")
)
resources = tauri / "runtime"
if resources.exists():
    shutil.rmtree(resources)
files = [
    "shared/INDEX.md",
    "shared/macros.sql",
    "prompts/system_prompt.md",
    "prompts/mcp_skill.md",
    "bi-shell/dist/export/shell.html",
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
    "saas-revenue-audit",
):
    files += ["skills/" + name + "/" + f for f in ("SKILL.md", "skill.json")]
files += [
    "skills/saas-revenue-audit/" + s
    for s in ("macros.sql", "audits/check_refund_reconcile.py", "audits/check_entitlement_overlap.py")
]
for f in files:
    dest = resources / f
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(f, dest)
subprocess.run(
    [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--onefile",
        "--paths",
        "src",
        "--name",
        "bih-server-" + triple,
        "--distpath",
        str(tauri / "binaries"),
        "--specpath",
        "build",
        "--workpath",
        "build/sidecar",
        "--collect-submodules",
        "sqlglot.dialects",
        "--collect-submodules",
        "uvicorn",
        "--collect-all",
        "mcp",
        "--copy-metadata",
        "mcp",
        "--hidden-import",
        "python_multipart",
        "--hidden-import",
        "multipart",
        "--hidden-import",
        "_duckdb",
        "packaging/sidecar.py",
    ],
    check=True,
)
