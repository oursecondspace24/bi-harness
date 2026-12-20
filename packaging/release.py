"""Collect one native Tauri build or assemble the signed workflow's static updater manifest."""

import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
TARGETS = {
    "darwin-aarch64": ("aarch64-apple-darwin", "app,dmg"),
    "darwin-x86_64": ("x86_64-apple-darwin", "app,dmg"),
    "linux-x86_64": ("x86_64-unknown-linux-gnu", "appimage"),
    "windows-x86_64": ("x86_64-pc-windows-msvc", "nsis"),
}


def artifact_names(platform, product, version):
    """Return eligible installer and updater names, normalized as GitHub assets."""
    name = product.replace(" ", "-")
    if platform in ("darwin-aarch64", "darwin-x86_64"):
        arch = "arm64" if platform == "darwin-aarch64" else "x64"
        stem = f"{name}_{version}_{arch}"
        # Tauri also produces an unversioned archive named after the .app.
        return {stem + ".dmg"}, {name + ".app.tar.gz", stem + ".app.tar.gz"}
    if platform == "windows-x86_64":
        installer = f"{name}_{version}_x64-setup.exe"
        return {installer}, {installer}
    if platform == "linux-x86_64":
        installers = {f"{n}_{version}_amd64.AppImage" for n in (name, name.lower())}
        return installers, installers | {n + ".tar.gz" for n in installers}
    raise ValueError(f"Unsupported platform: {platform}")


def signature_text(path, binary, version):
    """Check Tauri CLI's version/file metadata. The updater performs cryptographic verification."""
    signature = path.read_text(encoding="ascii").strip()
    try:
        _, payload, comment, footer = base64.b64decode(signature, validate=True).decode().splitlines()
        fields = comment.removeprefix("trusted comment: ").split("\t")
        if (
            payload and footer and comment.startswith("trusted comment: ")
            and [v for v in fields if v.startswith("version:")] == [f"version:{version}"]
            and [v.replace(" ", "-") for v in fields if v.startswith("file:")] == [f"file:{binary}"]
        ):
            return signature
    except ValueError:
        pass
    raise ValueError(f"Invalid or mismatched updater signature for {binary}")


def require_artifact(path):
    if path.is_symlink() or not path.is_file() or not path.stat().st_size:
        raise ValueError(f"Invalid or empty release artifact: {path.name}")


def select_assets(files, platform, product, version, signed):
    installers, updaters = artifact_names(platform, product, version)
    matching = installers.intersection(files)
    if len(matching) != 1:
        raise ValueError(f"Expected one {platform} installer for {version}")
    installer = matching.pop()
    names = {installer}
    updater = signature = None
    if signed:
        pairs = [n for n in updaters if n + ".sig" in files]
        if len(pairs) != 1 or pairs[0] not in files:
            raise ValueError(f"Expected one matching {platform} updater and signature for {version}")
        updater = pairs[0]
        if platform == "linux-x86_64" and updater.removesuffix(".tar.gz") != installer:
            raise ValueError("AppImage installer and updater do not match")
        names.update((updater, updater + ".sig"))
    for name in names:
        require_artifact(files[name])
    if updater:
        signature = signature_text(files[updater + ".sig"], updater, version)
    return names, updater, signature


def receipt(platform, version, files):
    # Bind the flattened artifact download to this workflow and to the exact
    # installer/updater/signature trio. Both macOS targets can have the same basename.
    hashes = {}
    for path in files:
        with path.open("rb") as stream:
            hashes[path.name] = hashlib.file_digest(stream, "sha256").hexdigest()
    return {
        "platform": platform,
        "version": version,
        "run": os.getenv("GITHUB_RUN_ID"),
        "commit": os.getenv("GITHUB_SHA"),
        "sha256": hashes,
    }


def collect(bundle, output, platform, product, version, signed):
    """Collect only the requested target, never an arbitrary .sig or executable."""
    installers, updaters = artifact_names(platform, product, version)
    eligible = installers | updaters | {n + ".sig" for n in updaters}
    files = {}
    for path in bundle.glob("*/*"):
        name = path.name.replace(" ", "-")
        if name in eligible:
            if name in files:
                raise ValueError(f"Ambiguous Tauri output: {name}")
            files[name] = path
    names, _, _ = select_assets(files, platform, product, version, signed)
    output.mkdir(parents=True, exist_ok=False)
    for name in names:
        artifact = output / f"{platform}-{name}"
        shutil.copyfile(files[name], artifact)
        # AppImages are launched directly. copyfile creates a non-executable file.
        if platform == "linux-x86_64" and name.endswith(".AppImage"):
            artifact.chmod(0o755)
    if signed:
        record = receipt(platform, version, output.iterdir())
        (output / f"{platform}.json").write_text(json.dumps(record), encoding="utf-8")


def write_manifest(output, product, version, repository):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
        raise ValueError("Missing or invalid GITHUB_REPOSITORY")
    entries = {p.name: p for p in output.iterdir()}
    platforms, receipts, expected = {}, [], set()
    for platform in TARGETS:
        prefix = platform + "-"
        files = {name.removeprefix(prefix): path for name, path in entries.items() if name.startswith(prefix)}
        names, updater, signature = select_assets(files, platform, product, version, signed=True)
        record = output / f"{platform}.json"
        actual = receipt(platform, version, (files[name] for name in names))
        if record.is_symlink() or not record.is_file() or json.loads(record.read_text(encoding="utf-8")) != actual:
            raise ValueError(f"Stale or mismatched build artifacts for {platform}")
        receipts.append(record)
        expected.add(record.name)
        expected.update(prefix + name for name in names)
        platforms[platform] = {
            "signature": signature,
            "url": f"https://github.com/{repository}/releases/download/v{version}/{quote(prefix + updater)}",
        }
    if set(entries) != expected:
        raise ValueError(f"Unexpected files in release output: {sorted(set(entries) - expected)}")
    # The workflow uploads build/output/* verbatim. Keep build metadata outside that glob.
    private = output.parent / "receipts"
    private.mkdir(exist_ok=True)
    for record in receipts:
        record.replace(private / record.name)
    manifest = {"version": version, "notes": f"BI Harness {version}", "platforms": platforms}
    (output / "latest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")


def build_native(platform, bundles, product, version, signed):
    host = subprocess.check_output(["rustc", "-vV"], text=True)
    triple = next((line[6:] for line in host.splitlines() if line.startswith("host: ")), "")
    if TARGETS.get(platform) != (triple, bundles):
        raise ValueError(f"Host {triple} or bundle selection {bundles} does not match {platform}")
    config = json.loads((ROOT / "src-tauri/desktop.json").read_text(encoding="utf-8"))
    if signed:
        if not os.getenv("UPDATER_PUBLIC_KEY", "").strip() or not os.getenv("TAURI_SIGNING_PRIVATE_KEY", "").strip():
            raise ValueError("Missing release signing configuration")
        config["plugins"] = {"updater": {"pubkey": os.environ["UPDATER_PUBLIC_KEY"].strip()}}
        config["bundle"]["createUpdaterArtifacts"] = True
    executable = ROOT / "src-tauri/binaries" / ("bih-server-" + triple + (".exe" if os.name == "nt" else ""))
    subprocess.run([sys.executable, ROOT / "packaging/smoke.py", executable, ROOT / "src-tauri/runtime"], check=True)
    build = ROOT / "build"
    build.mkdir(exist_ok=True)
    # Isolate even unversioned macOS archives and same-version rebuilds from cargo's old bundle tree.
    with tempfile.TemporaryDirectory(dir=build) as tmp:
        work = Path(tmp)
        path = work / "native.json"
        path.write_text(json.dumps(config), encoding="utf-8")
        subprocess.run(
            ["node", "bi-shell/node_modules/@tauri-apps/cli/tauri.js", "build", "--config", path, "--bundles", bundles],
            cwd=ROOT,
            env={**os.environ, "CARGO_TARGET_DIR": str(work / "target")},
            check=True,
        )
        assets = work / "output"
        collect(work / "target/release/bundle", assets, platform, product, version, signed)
        output = build / "output"
        if output.exists():
            output.rename(work / "previous-output")
        assets.rename(output)
        for dmg in output.glob("*.dmg"):
            releases = ROOT / "releases"
            releases.mkdir(exist_ok=True)
            shutil.copyfile(dmg, releases / dmg.name.removeprefix(platform + "-"))


def release_identity():
    config = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    product, version = config["productName"], config["version"]
    versions = {
        json.loads((ROOT / "bi-shell/package.json").read_text(encoding="utf-8"))["version"],
        tomllib.loads((ROOT / "src-tauri/Cargo.toml").read_text(encoding="utf-8"))["package"]["version"],
        tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"],
    }
    if versions != {version}:
        raise ValueError("Release versions do not match across Tauri, Python and the frontend")
    server = tomllib.loads((ROOT / "rust/Cargo.toml").read_text(encoding="utf-8"))
    if server["workspace"]["package"]["version"] != version:
        raise ValueError("Release versions do not match between the desktop app and bih-server")
    return product, version


def main(args):
    if args == ["manifest"]:
        # Reject incomplete downloads before inspecting source metadata or moving receipts.
        output = ROOT / "build/output"
        for path in output.iterdir():
            require_artifact(path)
        product, version = release_identity()
        write_manifest(output, product, version, os.getenv("GITHUB_REPOSITORY", ""))
    elif len(args) == 2 and args[0] in TARGETS:
        product, version = release_identity()
        build_native(*args, product, version, signed=os.getenv("SIGNED", "").lower() == "true")
    else:
        raise ValueError("Usage: release.py manifest | <platform> <bundles>")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (ValueError, OSError) as exc:
        raise SystemExit(str(exc)) from exc
