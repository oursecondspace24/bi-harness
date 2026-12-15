"""Package artifacts per native platform. Only a manual signed workflow assembles latest.json."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
out = ROOT / "build/output"
out.mkdir(parents=True, exist_ok=True)
version = json.loads(Path("src-tauri/tauri.conf.json").read_text())["version"]
platform = sys.argv[1]
if platform == "manifest":
    platforms = {}
    for key in ("darwin-aarch64", "darwin-x86_64", "linux-x86_64", "windows-x86_64"):
        (sig,) = out.glob(key + "-*.sig")
        binary = sig.with_suffix("")
        assert binary.is_file() and sig.stat().st_size
        platforms[key] = {
            "signature": sig.read_text().strip(),
            "url": f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/releases/download/v{version}/{binary.name}",
        }
    (out / "latest.json").write_text(
        json.dumps({"version": version, "notes": f"BI Harness {version}", "platforms": platforms}, indent=2)
    )
else:
    signed = os.getenv("SIGNED") == "true"
    triple = next(
        line.split(": ")[1]
        for line in subprocess.check_output(["rustc", "-vV"], text=True).splitlines()
        if line.startswith("host:")
    )
    if not platform.endswith("-" + triple.split("-")[0]):
        raise SystemExit(f"Host architecture {triple} does not match {platform}")
    executable = ROOT / "src-tauri/binaries" / ("bih-server-" + triple + (".exe" if os.name == "nt" else ""))
    subprocess.run([sys.executable, "packaging/smoke.py", executable, ROOT / "src-tauri/runtime"], check=True)
    config = json.loads(Path("src-tauri/desktop.json").read_text())
    if signed:
        if not os.getenv("UPDATER_PUBLIC_KEY") or not os.getenv("TAURI_SIGNING_PRIVATE_KEY"):
            raise SystemExit("Missing release signing configuration")
        config["plugins"] = {"updater": {"pubkey": os.environ["UPDATER_PUBLIC_KEY"].strip()}}
        config["bundle"]["createUpdaterArtifacts"] = True
    path = ROOT / "build/native.json"
    path.write_text(json.dumps(config))
    # Use the lockfile-installed Tauri CLI; avoid shell-specific command wrappers.
    subprocess.run(
        [
            "node",
            "bi-shell/node_modules/@tauri-apps/cli/tauri.js",
            "build",
            "--config",
            str(path),
            "--bundles",
            sys.argv[2],
        ],
        check=True,
    )
    for file in Path("src-tauri/target/release/bundle").glob("*/*"):
        if not file.is_file() or not file.name.endswith(
            (".app.tar.gz", ".AppImage.tar.gz", ".exe", ".dmg", ".AppImage", ".sig")
        ):
            continue
        shutil.copyfile(file, out / (platform + "-" + file.name.replace(" ", "-")))
        if file.suffix == ".dmg" and file.name.endswith(
            f"_{version}_{'arm64' if triple.startswith('aarch64') else 'x64'}.dmg"
        ):
            releases = ROOT / "releases"
            releases.mkdir(exist_ok=True)
            shutil.copyfile(file, releases / file.name.replace(" ", "-"))
    if not list(out.glob(platform + "-*")) or (signed and not list(out.glob(platform + "-*.sig"))):
        raise SystemExit("Missing native artifacts")
