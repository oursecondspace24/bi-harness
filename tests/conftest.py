"""Shared pytest fixtures providing isolated BI Harness workspaces with B2B SaaS dirty data."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from bi_harness.core.workspace import ProjectPaths, Workspace
from bi_harness.data.ingest import ingest_data

REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def isolated_workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Workspace:
    # Isolate unit tests from developer's live ~/.claude/settings.json & ~/.codex/config.toml
    from bi_harness.agent import llm_config as _llm_cfg

    monkeypatch.setattr(_llm_cfg, "CLAUDE_SETTINGS_PATH", tmp_path / "no_claude_settings.json")
    monkeypatch.setattr(_llm_cfg, "CODEX_CONFIG_PATH", tmp_path / "no_codex_config.toml")
    for k in ("BIH_LLM_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"):
        monkeypatch.delenv(k, raising=False)

    monkeypatch.setenv("BIH_HOME",str(tmp_path/"home"))
    ws_root = tmp_path / "ws"
    ws_root.mkdir()
    shutil.copytree(REPO_ROOT / "shared", ws_root / "shared")
    shutil.copytree(REPO_ROOT / "skills", ws_root / "skills")
    shutil.copytree(REPO_ROOT / "prompts", ws_root / "prompts")
    # Symlink built bi-shell so exporter tests exercise real single-file shell + wasm inline assets
    if (REPO_ROOT / "bi-shell").exists():
        (ws_root / "bi-shell").symlink_to(REPO_ROOT / "bi-shell")
    return Workspace(ws_root)


@pytest.fixture()
def saas_project(isolated_workspace: Workspace, tmp_path: Path) -> tuple[Workspace, ProjectPaths, Path]:
    from examples.saas_dirty_dataset.generate import generate_dataset

    data_dir = tmp_path / "saas_raw"
    generate_dataset(data_dir, seed=42)
    project = isolated_workspace.init_project(
        "saas_demo",
        title="团队空间 · B2B SaaS 经营指标专题",
        description="三账核对与经营监控测试项目",
    )
    ingest_data(isolated_workspace, project, source=str(data_dir / "raw_accounts.csv"), table_name="raw_accounts")
    ingest_data(isolated_workspace, project, source=str(data_dir / "raw_orders.csv"), table_name="raw_orders")
    ingest_data(isolated_workspace, project, source=str(data_dir / "raw_payments.xlsx"), table_name="raw_payments")
    ingest_data(isolated_workspace, project, source=str(data_dir / "raw_entitlements.csv"), table_name="raw_entitlements")
    return isolated_workspace, project, data_dir
