"""Offline release assembly. Fixtures contain only synthetic bytes and signature metadata."""

import base64
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "packaging/release.py"
spec = importlib.util.spec_from_file_location("release", SCRIPT)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

PRODUCT = "BI Harness Studio"
VERSION = "7.12.34"
REPOSITORY = "example/desktop"
MAC = "darwin-aarch64"
INTEL = "darwin-x86_64"
LINUX = "linux-x86_64"
WINDOWS = "windows-x86_64"
INSTALLERS = {
    MAC: f"{PRODUCT}_{VERSION}_arm64.dmg",
    INTEL: f"{PRODUCT}_{VERSION}_x64.dmg",
    LINUX: f"bi-harness-studio_{VERSION}_amd64.AppImage",
    WINDOWS: f"{PRODUCT}_{VERSION}_x64-setup.exe",
}


@pytest.fixture(autouse=True)
def isolated_run(monkeypatch):
    for key in ("GITHUB_RUN_ID", "GITHUB_SHA"):
        monkeypatch.delenv(key, raising=False)


def signature(name, version=VERSION, marker="test"):
    # No signer or key material. Only the CLI's filename/version envelope is exercised here.
    metadata = f"timestamp:1\tfile:{name}\tversion:{version}"
    text = f"untrusted comment: fixture\n{marker}\ntrusted comment: {metadata}\nfixture\n"
    return base64.b64encode(text.encode()).decode()


def write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


@pytest.mark.parametrize("platform", INSTALLERS)
def test_unsigned_build_is_fresh_and_keeps_only_current_installer(tmp_path, monkeypatch, platform):
    triple, bundles = release.TARGETS[platform]
    monkeypatch.setattr(release, "ROOT", tmp_path)
    monkeypatch.setattr(release, "os", SimpleNamespace(name="posix", environ={}))
    write(tmp_path / "src-tauri/desktop.json", '{"bundle":{}}')
    output = tmp_path / "build/output"
    write(output / "latest.json", "old")
    filename = INSTALLERS[platform]
    old_bundle = tmp_path / "src-tauri/target/release/bundle/old"
    write(old_bundle / filename, "previous build of the same version")
    generate = False

    def fake_run(command, **kwargs):
        if command[0] != "node":
            return  # No real smoke test or build process is launched.
        assert command[-1] == bundles and kwargs["check"]
        bundle = Path(kwargs["env"]["CARGO_TARGET_DIR"]) / "release/bundle/test"
        write(bundle / filename.replace(VERSION, "0.1.0"), "stale version")
        write(bundle / "another.exe", "unrelated")
        if generate:
            write(bundle / filename, "current")
            write(bundle / (filename + ".sig"), "unexpected signature")

    monkeypatch.setattr(release.subprocess, "check_output", lambda *a, **kw: f"host: {triple}\n")
    monkeypatch.setattr(release.subprocess, "run", fake_run)
    with pytest.raises(ValueError, match="installer"):
        release.build_native(platform, bundles, PRODUCT, VERSION, signed=False)
    generate = True
    release.build_native(platform, bundles, PRODUCT, VERSION, signed=False)
    [installer] = output.iterdir()
    assert installer.name == platform + "-" + filename.replace(" ", "-")
    assert installer.read_text() == "current"
    if filename.endswith(".AppImage") and os.name == "posix":
        assert os.access(installer, os.X_OK)
    if filename.endswith(".dmg"):
        assert (tmp_path / "releases" / filename.replace(" ", "-")).read_text() == "current"


@pytest.mark.parametrize("platform,bundles", [(WINDOWS, "nsis"), (LINUX, "nsis")])
def test_same_cpu_does_not_allow_wrong_os_or_bundle(platform, bundles, monkeypatch):
    monkeypatch.setattr(release.subprocess, "check_output", lambda *a, **kw: "host: x86_64-unknown-linux-gnu\n")
    monkeypatch.setattr(release.subprocess, "run", lambda *a, **kw: pytest.fail("must reject before building"))
    with pytest.raises(ValueError, match="does not match"):
        release.build_native(platform, bundles, PRODUCT, VERSION, signed=False)


def signed_matrix(tmp_path, *, tarball=False):
    output = tmp_path / "build/output"
    updates = dict(INSTALLERS)
    updates[MAC] = updates[INTEL] = PRODUCT + ".app.tar.gz"
    if tarball:
        updates[INTEL] = f"{PRODUCT}_{VERSION}_x64.app.tar.gz"
        updates[LINUX] += ".tar.gz"
    for platform, updater in updates.items():
        bundle = tmp_path / platform / "bundle"
        write(bundle / "native" / INSTALLERS[platform], platform)
        write(bundle / "native" / updater, platform + " updater")
        write(bundle / "native" / (updater + ".sig"), signature(updater, marker=platform))
        stage = tmp_path / platform / "output"
        release.collect(bundle, stage, platform, PRODUCT, VERSION, signed=True)
        shutil.copytree(stage, output, dirs_exist_ok=True)  # workflow download-artifact with merge-multiple
    return output, updates


@pytest.mark.parametrize("tarball", [False, True])
def test_signed_manifest_selects_native_update_and_excludes_internal_metadata(tmp_path, tarball):
    output, updates = signed_matrix(tmp_path, tarball=tarball)
    release.write_manifest(output, PRODUCT, VERSION, REPOSITORY)
    manifest = json.loads((output / "latest.json").read_text())
    assert manifest["version"] == VERSION and set(manifest["platforms"]) == set(INSTALLERS)
    public = {"latest.json"}
    for platform, updater in updates.items():
        name = f"{platform}-{updater.replace(' ', '-')}"
        public.update((platform + "-" + INSTALLERS[platform].replace(" ", "-"), name, name + ".sig"))
        assert manifest["platforms"][platform] == {
            "url": f"https://github.com/{REPOSITORY}/releases/download/v{VERSION}/{name}",
            "signature": signature(updater, marker=platform),
        }
    assert {p.name for p in output.iterdir()} == public


@pytest.mark.parametrize("defect", ["old-version", "wrong-file", "blank", "orphan", "empty", "duplicate"])
def test_signed_collection_rejects_unmatched_or_stale_artifacts(tmp_path, defect):
    bundle = tmp_path / "bundle"
    write(bundle / "dmg" / INSTALLERS[MAC], "native")
    name = PRODUCT + ".app.tar.gz"
    binary = bundle / "macos" / name
    if defect != "orphan":
        write(binary, "" if defect == "empty" else "tar")
    if defect == "duplicate":
        write(bundle / "second" / name.replace(" ", "-"), "ambiguous")
    metadata = {"old-version": signature(name, "0.1.0"), "wrong-file": signature(INSTALLERS[WINDOWS]), "blank": "  "}
    write(binary.with_name(name + ".sig"), metadata.get(defect, signature(name)))
    with pytest.raises(ValueError):
        release.collect(bundle, tmp_path / "output", MAC, PRODUCT, VERSION, signed=True)
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("defect", ["binary", "signature", "missing", "extra", "previous-run"])
def test_manifest_rejects_mixed_downloads_before_writing_latest(tmp_path, monkeypatch, defect):
    monkeypatch.setenv("GITHUB_RUN_ID", "123")
    output, _ = signed_matrix(tmp_path)
    if defect in ("binary", "signature"):
        suffix = "*.app.tar.gz" + (".sig" if defect == "signature" else "")
        shutil.copyfile(next(output.glob(INTEL + suffix)), next(output.glob(MAC + suffix)))
    elif defect == "missing":
        next(output.glob(WINDOWS + "-*.exe")).unlink()
    elif defect == "extra":
        write(output / "linux-x86_64-old.exe.sig", "stray")
    else:
        monkeypatch.setenv("GITHUB_RUN_ID", "456")
    with pytest.raises(ValueError):
        release.write_manifest(output, PRODUCT, VERSION, REPOSITORY)
    assert not (output / "latest.json").exists()


@pytest.mark.parametrize("defect", ["empty", "version", "server-version"])
def test_manifest_cli_checks_survive_python_optimization(tmp_path, defect):
    output, _ = signed_matrix(tmp_path)
    config = json.dumps({"productName": PRODUCT, "version": VERSION})
    write(tmp_path / "src-tauri/tauri.conf.json", config)
    write(tmp_path / "bi-shell/package.json", config)
    write(tmp_path / "src-tauri/Cargo.toml", f'[package]\nversion = "{VERSION}"')
    server_version = "0.0.1" if defect == "server-version" else VERSION
    write(tmp_path / "rust/Cargo.toml", f'[workspace.package]\nversion = "{server_version}"')
    pyversion = "0.0.1" if defect == "version" else VERSION
    write(tmp_path / "pyproject.toml", f'[project]\nversion = "{pyversion}"')
    script = write(tmp_path / "packaging/release.py", SCRIPT.read_text(encoding="utf-8"))
    if defect == "empty":
        next(output.glob(LINUX + "-*.AppImage")).write_bytes(b"")
    env = {"GITHUB_REPOSITORY": REPOSITORY, "HOME": str(tmp_path)}
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    result = subprocess.run(
        [sys.executable, "-O", script, "manifest"],
        capture_output=True,
        text=True,
        env=env,
    )
    error = "empty release artifact" if defect == "empty" else "versions do not match"
    assert result.returncode != 0 and error in result.stderr
    assert not (output / "latest.json").exists()

def test_sidecar_uses_cargo_reported_path_for_custom_target(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("sidecar_build", SCRIPT.with_name("build.py"))
    build = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(build)
    expected = tmp_path / "custom target" / "release" / "bih-server"
    messages = [
        {"reason": "compiler-artifact", "target": {"name": "dep"}, "executable": None},
        {"reason": "compiler-artifact", "target": {"name": "bih-server"}, "executable": str(expected)},
        {"reason": "build-finished", "success": True},
    ]

    def cargo(command, **kwargs):
        assert "--locked" in command and "--message-format=json-render-diagnostics" in command
        return b"\n".join(json.dumps(item).encode() for item in messages)

    monkeypatch.setattr(build.subprocess, "check_output", cargo)
    assert build.compile_server() == expected
    del messages[1]
    with pytest.raises(RuntimeError, match="executable"):
        build.compile_server()


def test_macos_looks_up_the_current_cargo_target_directory(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("local_macos", SCRIPT.with_name("macos.py"))
    macos = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(macos)
    target = tmp_path / "custom target"

    def cargo(command, **kwargs):
        assert command[:2] == ["cargo", "metadata"] and kwargs["cwd"] == macos.TAURI
        return json.dumps({"target_directory": str(target)}).encode()

    monkeypatch.setattr(macos.subprocess, "check_output", cargo)
    assert macos.app_path() == target / "release/bundle/macos" / macos.APP
