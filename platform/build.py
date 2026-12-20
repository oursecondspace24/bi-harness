"""Build the independent BI desktop preview from a pinned Platform SDK."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from product import profile

ROOT = Path(__file__).resolve().parents[1]
NPM = "npm.cmd" if os.name == "nt" else "npm"
REPO = "https://github.com/CRACKRAMMER/PrismRover.git"


def run(*args, cwd=ROOT):
    subprocess.run(args, cwd=cwd, check=True)


def sha(file):
    with file.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def sdk_archive(lock, source):
    rev = lock["revision"]
    if lock["repository"] != REPO or not re.fullmatch("[0-9a-f]{40}", rev):
        raise ValueError("Untrusted Platform revision")
    if source is None:
        cache = Path.home() / ".cache/bi-harness/platform" / rev
        cache.mkdir(parents=True, exist_ok=True)
        source = cache / "platform.zip"
        if not source.exists():
            with tempfile.TemporaryDirectory(dir=cache) as name:
                temp = Path(name)
                run("git", "init", "-q", cwd=temp)
                run("git", "fetch", "--depth=1", "--no-tags", REPO, rev, cwd=temp)
                run(
                    "git",
                    "-c",
                    "core.autocrlf=false",
                    "checkout",
                    "--detach",
                    rev,
                    cwd=temp,
                )
                if (
                    subprocess.check_output(
                        ["git", "rev-parse", "HEAD"], cwd=temp, text=True
                    ).strip()
                    != rev
                ):
                    raise ValueError("Unexpected checkout")
                run(
                    sys.executable,
                    "-X",
                    "utf8",
                    "scripts/platform.py",
                    "pack",
                    "sdk.zip",
                    cwd=temp,
                )
                if sha(temp / "sdk.zip") != lock["sha256"]:
                    raise ValueError("Rebuilt SDK does not match the lock")
                (temp / "sdk.zip").replace(source)
    if sha(source) != lock["sha256"]:
        raise ValueError("Incorrect Platform SHA-256")
    with zipfile.ZipFile(source) as z:
        info = json.loads(z.read("platform.json"))
        if info["version"] != lock["version"] or info["api"] != profile()["platform"]:
            raise ValueError("Platform or API mismatch")
    print("Verified", source, rev, flush=True)
    return source


def verify_linux(bundle, service, tmp):
    # Never ship packages with a repatched sidecar. Check the extracted bytes.
    (app,) = (bundle / "appimage").glob("*.AppImage")
    (deb,) = (bundle / "deb").glob("*.deb")
    sub = tmp / "verify"
    sub.mkdir()
    run(app, "--appimage-extract", "usr/bin/bih-workbench", cwd=sub)
    run("bsdtar", "-xf", deb, cwd=sub)
    (archive,) = sub.glob("data.tar*")
    run("bsdtar", "-xf", archive, cwd=sub)
    for folder in [sub / "squashfs-root", sub]:
        if sha(folder / "usr/bin/bih-workbench") != service["sha256"]:
            raise ValueError("The bundle changed the trusted service binary")


def build(archive, work):
    product = profile()
    sdk = work / "sdk"
    sdk.mkdir()
    with zipfile.ZipFile(archive) as z:
        z.extractall(sdk)
    shell = ROOT / "bi-shell"
    run(NPM, "ci", "--prefer-offline", "--no-audit", "--no-fund", cwd=shell)
    run(NPM, "run", "design:check", cwd=shell)
    run(NPM, "run", "build:export", cwd=shell)
    run(NPM, "run", "build:professional", cwd=shell)
    run(
        "cargo",
        "build",
        "--release",
        "--locked",
        "-p",
        "bih-server",
        "--features",
        "workbench",
        "--bin",
        "bih-workbench",
        "--target-dir",
        "target",
        cwd=ROOT / "rust",
    )
    config = work / "product.json"
    config.write_text(json.dumps(product), encoding="utf8")
    run(sys.executable, "-X", "utf8", "scripts/platform.py", "product", config, cwd=sdk)
    native = sdk / "apps/native"
    kinds = {"linux": "deb,appimage", "darwin": "dmg", "win32": "nsis"}[sys.platform]
    if sys.platform == "linux":
        os.environ["NO_STRIP"] = "true"
        os.environ.setdefault("APPIMAGE_EXTRACT_AND_RUN", "1")
    run(NPM, "run", "build", "--", "--bundles", kinds, cwd=native)
    bundle = native / "src-tauri/target/release/bundle"
    compiled = json.loads(
        (sdk / "apps/daemon/internal/platform/product.json").read_bytes()
    )
    if sys.platform == "linux":
        verify_linux(bundle, compiled["services"][0], work)
    output = ROOT / "releases"
    output.mkdir(exist_ok=True)
    hashes = []
    for kind in kinds.split(","):
        suffix = {"appimage": "AppImage", "nsis": "exe"}.get(kind, kind)
        (file,) = (bundle / kind).glob("*." + suffix)
        dest = output / (
            "BI-Harness-"
            + product["version"]
            + "-"
            + sys.platform
            + "-"
            + os.uname().machine
            + "."
            + suffix
            if os.name != "nt"
            else file.name.replace(" ", "-")
        )
        shutil.copy2(file, dest)
        hashes.append(sha(dest) + "  " + dest.name)
    (output / ("SHA256SUMS-" + sys.platform + ".txt")).write_text(
        "\n".join(hashes) + "\n"
    )
    print("\n".join(hashes))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, help="Offline SDK matching the lock")
    parser.add_argument(
        "--work-dir", type=Path, help="Keep generated sources in a fresh directory"
    )
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    lock = json.loads(Path(__file__).with_name("platform.lock.json").read_bytes())
    archive = sdk_archive(lock, args.archive)
    if not args.verify_only:
        if args.work_dir:
            args.work_dir.mkdir(exist_ok=False, parents=True)
            build(archive, args.work_dir.resolve())
        else:
            with tempfile.TemporaryDirectory() as d:
                build(archive, Path(d))
