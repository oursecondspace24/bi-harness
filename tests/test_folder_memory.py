"""Use synthetic folders only. A generic memory/ folder is not a BI Harness store."""

import json

import pytest

from bi_harness.agent.job_manager import AgentJobManager
from bi_harness.agent.prompt_builder import build_system_prompt
from bi_harness.core.workspace import ensure_project_runtime_initialized
from bi_harness.memory.manager import ProjectMemoryManager, search_workspace_memory


@pytest.mark.asyncio
async def test_first_chat_and_read_do_not_create_user_root_memory(isolated_workspace, tmp_path):
    ws = isolated_workspace
    root = tmp_path / "chat"
    root.mkdir()
    project = ws.open_folder(root, initialize=False)
    memory = ProjectMemoryManager(ws, project)
    assert memory.read_memory()["memory_md"] == ""
    assert not list(root.iterdir())

    async def fake(*args, **kwargs):
        yield {"type": "done", "status": "ok", "assistant_message": "ok"}

    job = AgentJobManager().start_job(ws, project, message="hello", runner_fn=fake)
    await job.task
    assert job.status == "done"
    assert {f.name for f in root.iterdir()} == {".bih"}
    assert not memory.read_memory()["notes"] and not project.memory_dir.exists()
    assert "memory/" in (project.runtime_dir / ".gitignore").read_text("utf8")
    memory.update_manual_notes("chat-memory")
    assert project.memory_md_path == root / ".bih/memory/MEMORY.md"
    assert "chat-memory" in project.memory_md_path.read_text("utf8")
    assert not (root / "memory").exists()


@pytest.mark.parametrize("initialized", [False, True])
def test_unrelated_root_memory_never_used_or_edited(isolated_workspace, tmp_path, initialized):
    ws = isolated_workspace
    root = tmp_path / "ordinary"
    old = root / "memory"
    (old / "notes").mkdir(parents=True)
    (old / "MEMORY.md").write_text("# my-personal-sentinel", encoding="utf8")
    (old / "calibers.json").write_text('{"calibers":[{"metric":"personal-metric"}]}', encoding="utf8")
    (old / "notes/meeting.md").write_text("personal-meeting", encoding="utf8")
    before = {f: f.read_bytes() for f in old.rglob("*") if f.is_file()}
    p = ws.open_folder(root, initialize=initialized)
    if initialized:
        state = json.loads(p.state_path.read_text("utf8"))
        state.pop("memory_layout")  # Simulate v3.0 with no BIH-owned memory.
        p.state_path.write_text(json.dumps(state), encoding="utf8")
    memory = ProjectMemoryManager(ws, p)
    assert not memory.read_memory()["calibers"] and not memory.list_notes()
    assert "my-personal-sentinel" not in build_system_prompt(ws, p)
    assert not search_workspace_memory(ws, "personal-meeting", project_id=p.project_id)["hits"]
    memory.update_manual_notes("summary181")
    memory.upsert_caliber(metric="revenue")
    saved = memory.add_note(title="pricing", content="doc-local-181")
    assert saved["path"] == ".bih/memory/notes/pricing.md"
    assert memory.read_memory()["notes"][0]["path"] == saved["path"]
    assert "summary181" in build_system_prompt(ws, p)
    hits = search_workspace_memory(ws, "doc-local-181", project_id=p.project_id)["hits"]
    assert hits[0]["path"] == saved["path"]
    assert {f: f.read_bytes() for f in old.rglob("*") if f.is_file()} == before


def test_old_initialized_folder_reuses_bih_memory_in_place(isolated_workspace, tmp_path):
    ws = isolated_workspace
    folder = tmp_path / "old-folder"
    folder.mkdir()
    p = ws.open_folder(folder, initialize=True)
    state = json.loads(p.state_path.read_text("utf8"))
    state.pop("memory_layout")
    p.state_path.write_text(json.dumps(state), encoding="utf8")
    previous = folder / "memory"
    (previous / "notes").mkdir(parents=True)
    (previous / "notes/budget.md").write_text("# old budget", encoding="utf8")
    path = previous / "MEMORY.md"
    path.write_text(
        f"# Project Memory — Old\n\n- **Project ID**: `{p.project_id}`\n\n<!-- BIH_MANUAL_NOTES_START -->\nprior decision\n<!-- BIH_MANUAL_NOTES_END -->\n",
        encoding="utf8",
    )
    original = path.read_bytes()
    ensure_project_runtime_initialized(p)
    memory = ProjectMemoryManager(ws, ws.get_project(p.project_id))
    assert memory.read_memory()["manual_notes"] == "prior decision"
    assert memory.list_notes()[0]["path"] == "memory/notes/budget.md"
    assert path.read_bytes() == original
    memory.update_manual_notes("updated decision")
    assert "updated decision" in path.read_text("utf8")
    assert not (p.runtime_dir / "memory").exists()


def test_canonical_legacy_memory_path_is_unchanged(isolated_workspace):
    p = isolated_workspace.init_project("legacy")
    mm = ProjectMemoryManager(isolated_workspace, p)
    mm.update_manual_notes("legacy-note")
    assert mm.read_memory()["memory_path"] == "memory/MEMORY.md"
    assert "legacy-note" in (p.root / "memory/MEMORY.md").read_text("utf8")
    assert not (p.root / ".bih").exists()
