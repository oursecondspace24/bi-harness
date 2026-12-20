"""Build, verify and install a local macOS Studio release. Never launches Studio."""

import json
import os
import platform
import plistlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if sys.version_info < (3, 11):
    venv_python = ROOT / ".venv" / "bin" / "python"
    if venv_python.is_file():
        compatible = subprocess.run(
            [str(venv_python), "-c", "import sys; raise SystemExit(sys.version_info < (3, 11))"],
            check=False,
        )
        if compatible.returncode == 0:
            os.execv(str(venv_python), [str(venv_python), str(Path(__file__).resolve()), *sys.argv[1:]])
    raise SystemExit(
        f"Python 3.11 or newer is required (found {sys.version.split()[0]}). "
        "Create a compatible .venv or run packaging/macos.py with Python 3.11+."
    )
TAURI = ROOT / "src-tauri"
CONFIG = json.loads((TAURI / "tauri.conf.json").read_text())
NAME = CONFIG["productName"]
VERSION = CONFIG["version"]
APP = NAME + ".app"


def run(*args, cwd=ROOT):
    subprocess.run(args, cwd=cwd, check=True)


def app_path():
    # Use the same working directory as the Tauri CLI so cargo config and
    # relative CARGO_TARGET_DIR overrides resolve to the same output tree.
    metadata = subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"], cwd=TAURI
    )
    return Path(json.loads(metadata)["target_directory"]) / "release/bundle/macos" / APP


def validate(app, *, smoke=False):
    bundle = app / "Contents"
    with (bundle / "Info.plist").open("rb") as f:
        info = plistlib.load(f)
    if info["CFBundleIdentifier"] != CONFIG["identifier"] or info["CFBundleShortVersionString"] != VERSION:
        raise RuntimeError("Unexpected Studio bundle or version")
    if not any(
        doc.get("CFBundleTypeRole") == "Editor" and "bihx" in doc.get("CFBundleTypeExtensions", [])
        for doc in info.get("CFBundleDocumentTypes", [])
    ):
        raise RuntimeError("Missing .bihx document association")
    binary = bundle / "MacOS" / info["CFBundleExecutable"]
    backend = bundle / "MacOS" / "bih-server"
    runtime = bundle / "Resources" / "runtime"
    if (
        not all(p.is_file() and os.access(p, os.X_OK) for p in (binary, backend))
        or not (runtime / "bi-shell/dist/export/shell.html").is_file()
    ):
        raise RuntimeError("The desktop bundle is incomplete")
    if smoke:
        run("codesign", "--verify", "--strict", app)
        run(sys.executable, "packaging/smoke.py", backend, runtime)


def install(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_symlink():
        raise RuntimeError("Refusing to replace an application symlink")
    if destination.exists():
        with (destination / "Contents/Info.plist").open("rb") as f:
            if plistlib.load(f).get("CFBundleIdentifier") != CONFIG["identifier"]:
                raise RuntimeError("A different app already exists at the install location")
    with tempfile.TemporaryDirectory(prefix=".studio-", dir=destination.parent) as td:
        staged = Path(td) / APP
        run("ditto", source, staged)
        validate(staged)
        # Keep a recoverable sibling until validation of the installed bundle succeeds.
        previous = Path(td + "-previous.app")
        if destination.exists():
            destination.rename(previous)
        try:
            staged.rename(destination)
            validate(destination, smoke=True)
        except BaseException:
            if destination.exists():
                destination.rename(staged)
            if previous.exists():
                previous.rename(destination)
            raise
        if previous.exists():
            shutil.rmtree(previous)
    print("Installed:", destination)


def main():
    if sys.platform != "darwin":
        raise SystemExit("This local build requires macOS.")
    releases = ROOT / "releases"
    releases.mkdir(exist_ok=True)
    dmg = releases / f"{NAME.replace(' ', '-')}_{VERSION}_{platform.machine()}.dmg"
    run("npm", "run", "build", cwd=ROOT / "bi-shell")
    run(sys.executable, "packaging/build.py")
    run(
        "node",
        ROOT / "bi-shell/node_modules/@tauri-apps/cli/tauri.js",
        "build",
        "--config",
        TAURI / "desktop.json",
        "--bundles",
        "app",
        "--no-sign",
        cwd=TAURI,
    )
    app = app_path()
    validate(app)
    run("codesign", "--force", "--sign", "-", "--timestamp=none", app)
    run("codesign", "--verify", "--strict", app)
    with tempfile.TemporaryDirectory(dir=releases) as td:
        staging = Path(td) / "contents"
        staging.mkdir()
        run("ditto", app, staging / APP)
        (staging / "Applications").symlink_to("/Applications")
        image = Path(td) / dmg.name
        run("hdiutil", "create", "-volname", NAME, "-srcfolder", staging, "-format", "UDZO", image)
        run("hdiutil", "verify", image)
        mount = Path(td) / "mount"
        run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, image)
        try:
            validate(mount / APP, smoke=True)
        finally:
            run("hdiutil", "detach", mount)
        os.replace(image, dmg)
    print("Verified:", dmg)
    install(app, Path.home() / "Applications" / APP)


if __name__ == "__main__":
    main()
