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
assert tomllib.loads((ROOT / "rust/Cargo.toml").read_text())["workspace"]["package"]["version"] == version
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
    "html-to-bihx",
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
        "cargo",
        "build",
        "--manifest-path",
        str(ROOT / "rust" / "Cargo.toml"),
        "--release",
        "--bin",
        "bih-server",
    ],
    check=True,
)
exe_suffix = ".exe" if sys.platform == "win32" else ""
src_bin = ROOT / "rust" / "target" / "release" / ("bih-server" + exe_suffix)
binaries_dir = tauri / "binaries"
binaries_dir.mkdir(parents=True, exist_ok=True)
dest_bin = binaries_dir / ("bih-server-" + triple + exe_suffix)
shutil.copyfile(src_bin, dest_bin)
if sys.platform != "win32":
    os.chmod(dest_bin, 0o755)
