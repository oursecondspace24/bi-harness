"""Multi-project workspace path resolution and lifecycle management."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.storage import replace_json

PROJECT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def find_workspace_root(start: Path | None = None) -> Path:
    """Locate BI Harness workspace root via env var or upward directory walk."""
    env_root = os.environ.get("BIH_WORKSPACE")
    if env_root:
        return Path(env_root).expanduser().resolve()

    cur = (start or Path.cwd()).resolve()
    for candidate in [cur, *cur.parents]:
        if (candidate / "shared" / "INDEX.md").exists() or (
            (candidate / "pyproject.toml").exists() and (candidate / "src" / "bi_harness").exists()
        ):
            return candidate
    return cur


@dataclass(frozen=True)
class ProjectPaths:
    project_id: str
    root: Path
    workspace_root: Path
    layout: str = "legacy"  # "legacy" (projects/<id>/) | "folder" (arbitrary opened dir with .bih/ runtime)
    extra_roots: tuple[Path, ...] = ()
    document_id: str = ""
    model_stage: bool = False  # temporary, unpublished BIHX build; never emit project events

    @property
    def document_dir(self):
        return self.runtime_dir / "documents" / self.document_id if self.document_id else self.runtime_dir

    @property
    def snapshot_id(self) -> str:
        if self.document_id:
            meta = self.document_dir / "local.json"
            if meta.is_file():
                sid = json.loads(meta.read_text(encoding="utf8")).get("snapshot_id")
                if isinstance(sid, str) and re.fullmatch("[0-9a-f]{32}", sid):
                    return sid
        return ""

    @property
    def model_dir(self) -> Path:
        sid = self.snapshot_id
        return self.document_dir / f"model-{sid}" if sid else self.document_dir

    @property
    def runtime_dir(self) -> Path:
        return (self.root / ".bih") if self.layout == "folder" else self.root

    @property
    def catalog_dir(self) -> Path:
        return self.root / "catalog"

    @property
    def all_roots(self) -> list[Path]:
        seen: set[str] = set()
        out: list[Path] = []
        for p in (self.root, *self.extra_roots):
            try:
                rp = p.expanduser().resolve()
            except Exception:
                continue
            s = str(rp)
            if s not in seen and rp.exists() and rp.is_dir():
                seen.add(s)
                out.append(rp)
        return out

    @property
    def duckdb_path(self) -> Path:
        # DuckDB reuses open connections by path. Publish each BIHX snapshot under a
        # fresh name, so readers already using the previous snapshot can finish.
        if sid := self.snapshot_id:
            return self.document_dir / f"snapshot-{sid}.duckdb"
        return self.document_dir / "workspace.duckdb"

    @property
    def scratch_duckdb_path(self) -> Path:
        return self.document_dir / "scratch.duckdb"

    @property
    def state_path(self) -> Path:
        return self.runtime_dir / "state.json"

    @property
    def decisions_path(self) -> Path:
        return self.runtime_dir / "decisions.json"

    @property
    def page_path(self) -> Path:
        return self.document_dir / "page.json"

    @property
    def lineage_path(self) -> Path:
        return self.model_dir / "lineage.json"

    @property
    def metric_tree_path(self) -> Path:
        return self.runtime_dir / "metric_tree.json"

    @property
    def views_dir(self) -> Path:
        return self.model_dir / "views"

    @property
    def scripts_dir(self) -> Path:
        return self.root / "scripts"

    @property
    def local_skills_dir(self) -> Path:
        return self.root / "skills"

    @property
    def insights_dir(self) -> Path:
        return self.root / "insights"

    @property
    def docs_dir(self) -> Path:
        return self.root / "docs"

    @property
    def artifacts_dir(self) -> Path:
        return self.runtime_dir / "artifacts"

    @property
    def exports_dir(self) -> Path:
        return (self.root / "exports") if self.layout == "folder" else (self.artifacts_dir / "exports")

    @property
    def runs_log_path(self) -> Path:
        return self.runtime_dir / "runs.jsonl"

    @property
    def patch_lock_path(self) -> Path:
        return self.runtime_dir / "patch_lock.json"

    @property
    def chat_history_path(self) -> Path:
        return self.runtime_dir / "chat_history.json"

    @property
    def sources_dir(self) -> Path:
        return self.document_dir / "sources"

    @property
    def sources_manifest_path(self) -> Path:
        return self.sources_dir / "sources_manifest.json"

    @property
    def assets_dir(self) -> Path:
        return self.runtime_dir / "assets"

    @property
    def images_dir(self) -> Path:
        return self.assets_dir / "images"

    @property
    def assets_manifest_path(self) -> Path:
        return self.assets_dir / "assets_manifest.json"

    @property
    def explore_dir(self) -> Path:
        return self.runtime_dir / "explore"

    @property
    def explore_cards_path(self) -> Path:
        return self.explore_dir / "cards.json"

    @property
    def memory_dir(self) -> Path:
        home = self.runtime_dir / "memory"
        if self.layout != "folder" or home.exists() or not self.state_path.is_file():
            return home
        # Studio 3.0 used <folder>/memory. A directory or generic MEMORY.md alone
        # is not evidence of ownership. Only reuse BI Harness generated memories
        # belonging to a pre-existing folder project, without moving any files.
        try:
            state = json.loads(self.state_path.read_text("utf8"))
            if not isinstance(state, dict) or state.get("memory_layout") or not state.get("project_id"):
                return home
            old = self.root / "memory"
            if old.is_symlink() or (old / "MEMORY.md").is_symlink() or not (old / "MEMORY.md").is_file():
                return home
            with (old / "MEMORY.md").open(encoding="utf8") as f:
                header = f.read(4096)
            if header.startswith("# Project Memory — ") and any(
                f"- **Project ID**: `{pid}`" in header.splitlines() for pid in (state["project_id"], self.project_id)
            ):
                return old
        except (OSError, ValueError):
            pass
        return home

    @property
    def memory_md_path(self) -> Path:
        return self.memory_dir / "MEMORY.md"

    @property
    def calibers_path(self) -> Path:
        return self.memory_dir / "calibers.json"

    @property
    def memory_notes_dir(self) -> Path:
        return self.memory_dir / "notes"

    @property
    def is_initialized(self) -> bool:
        return self.state_path.exists()


def _read_extra_roots(folder_path: Path, layout: str) -> tuple[Path, ...]:
    st_path = (folder_path / ".bih" / "state.json") if layout == "folder" else (folder_path / "state.json")
    if not st_path.exists():
        return ()
    try:
        st = json.loads(st_path.read_text(encoding="utf-8"))
        raw = st.get("extra_dirs") or []
        out: list[Path] = []
        for item in raw:
            p = Path(str(item)).expanduser().resolve()
            if p.exists() and p.is_dir() and p != folder_path.resolve():
                out.append(p)
        return tuple(out)
    except Exception:
        return ()


def detect_folder_layout(folder_path: Path) -> str:
    """Detect whether an arbitrary local directory uses legacy (projects/<id>) or folder-first (.bih/) layout."""
    if (folder_path / ".bih").is_dir():
        return "folder"
    # An arbitrary folder may contain its own workspace.duckdb or state.json.
    # Only a BI Harness project marker opts in to the historical root layout.
    try:
        state = json.loads((folder_path / "state.json").read_text(encoding="utf8"))
        if (
            isinstance(state, dict)
            and state.get("project_id")
            and state.get("phase") in ("phase_1_discovery", "phase_2_modeling")
        ):
            return "legacy"
    except (OSError, ValueError):
        pass
    return "folder"


def _existing_home() -> Path:
    # get_bih_home() initializes the directory, even for a read. CLI discovery
    # should leave a fresh installation (and any project folders) untouched.
    override = os.environ.get("BIH_HOME")
    return Path(override).expanduser().resolve() if override else Path.home() / ".bi-harness"


def _project_metadata(path: Path) -> dict[str, Any]:
    try:
        if path.is_file() and not path.is_symlink():
            data = json.loads(path.read_text(encoding="utf8"))
            if isinstance(data, dict):
                return data
    except (OSError, ValueError):
        pass
    return {}


def _standalone_files(root: Path) -> Iterator[tuple[dict[str, Any], Path]]:
    """A successfully opened BIHX already has a durable, application-owned registry entry."""
    from bi_harness.core.global_config import make_folder_id

    runtime = root / ".bih"
    docs = runtime / "documents"
    if not re.fullmatch("[a-f0-9]{24}", root.name) or any(p.is_symlink() for p in (root.parent, root, runtime, docs)):
        return
    state = _project_metadata(runtime / "state.json")
    pid = make_folder_id(root)
    if state.get("project_id") != pid or state.get("layout") != "folder":
        return
    # open_file creates the runtime *before* validating the package. Only a
    # published local.json makes a standalone board discoverable. Never touch
    # the external archive or inspect its parent, datasets, page or sessions.
    for folder in sorted(docs.glob("*")):
        if not re.fullmatch("[a-f0-9]{32}", folder.name) or folder.is_symlink() or (folder / ".creating").exists():
            continue
        path = _project_metadata(folder / "local.json").get("path")
        if isinstance(path, str) and Path(path).suffix.lower() == ".bihx" and (folder / "page.json").is_file():
            yield (
                {
                    "project_id": pid,
                    "title": Path(path).name,
                    "layout": "folder",
                    "standalone": True,
                    "document_id": folder.name,
                    "phase": state.get("phase", "phase_1_discovery"),
                },
                Path(path),
            )


def _standalone_info(root: Path) -> dict[str, Any] | None:
    # CLI/MCP list one project, without disclosing its local file paths.
    return next((info for info, _ in _standalone_files(root)), None)


def standalone_files() -> Iterator[tuple[Path, dict[str, Any], Path]]:
    """Walk only published standalone metadata, including files saved under a new name."""
    folder = _existing_home() / "standalone"
    if not folder.is_symlink():
        for root in sorted(folder.glob("*")):
            for info, path in _standalone_files(root):
                yield root, info, path


def standalone_home(file: Path) -> Path:
    """Save As keeps the draft, session log and source bindings in the original runtime."""
    from bi_harness.core.storage import fingerprint

    original = _existing_home() / "standalone" / fingerprint(str(file))[:24]
    if original.is_dir() and any(path == file for _, path in _standalone_files(original)):
        return original
    matches = {root for root, _, path in standalone_files() if path == file}
    # Never choose arbitrarily between two unrelated drafts of the same path.
    return next(iter(matches)) if len(matches) == 1 else original


def ensure_project_runtime_initialized(
    p: ProjectPaths,
    *,
    title: str | None = None,
    description: str = "",
    enabled_skills: list[str] | None = None,
) -> ProjectPaths:
    """Create minimal required runtime directories/state for either legacy or folder-first projects."""
    p.root.mkdir(parents=True, exist_ok=True)
    p.runtime_dir.mkdir(parents=True, exist_ok=True)
    p.artifacts_dir.mkdir(parents=True, exist_ok=True)
    p.sources_dir.mkdir(parents=True, exist_ok=True)
    p.images_dir.mkdir(parents=True, exist_ok=True)
    p.explore_dir.mkdir(parents=True, exist_ok=True)
    if p.layout != "folder":
        p.memory_notes_dir.mkdir(parents=True, exist_ok=True)

    if p.layout == "folder":
        gi = p.runtime_dir / ".gitignore"
        if not gi.exists():
            gi.write_text(
                "# BI Harness local runtime artifacts (safe to ignore in Git)\n"
                "*.duckdb*\n"
                "runs.jsonl\n"
                "chat_history.json\n"
                "patch_lock.json\n"
                ".studio-runtime/\n"
                "artifacts/\nsessions/\ndocuments/\nmemory/\n",
                encoding="utf-8",
            )
    else:
        p.views_dir.mkdir(parents=True, exist_ok=True)
        p.insights_dir.mkdir(parents=True, exist_ok=True)

    now = utc_now_iso()
    if not p.state_path.exists():
        state = {
            "project_id": p.project_id,
            "title": title or p.root.name,
            "description": description,
            "phase": "phase_1_discovery",
            "layout": p.layout,
            **({"memory_layout": "runtime"} if p.layout == "folder" else {}),
            "folder_path": str(p.root),
            "inherit_global_calibers": True,
            "permission_mode": "inherit",
            "enabled_skills": enabled_skills or [],
            "created_at": now,
            "updated_at": now,
            "gate_request": None,
            "history": [{"at": now, "event": "project_initialized", "phase": "phase_1_discovery"}],
        }
        p.state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

    if not p.lineage_path.exists():
        p.lineage_path.write_text(
            json.dumps({"nodes": [], "edges": [], "updated_at": now}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    return p


class Workspace:
    """Manages shared/, skills/, isolated projects/<project_id>/, and arbitrarily opened local folders."""

    def __init__(self, root: Path | None = None) -> None:
        self.root = find_workspace_root(root)
        # Packaged assets are read-only. All user-owned content lives outside the installation.
        self.data_dir = Path(os.environ.get("BIH_DATA_DIR") or self.root)
        self.shared_dir = self.data_dir / "shared"
        if self.data_dir != self.root:
            import shutil

            self.shared_dir.mkdir(parents=True, exist_ok=True)
            for file in ["INDEX.md", "macros.sql"]:
                if not (self.shared_dir / file).exists():
                    shutil.copyfile(self.root / "shared" / file, self.shared_dir / file)
        self.skills_dir = self.root / "skills"
        self.projects_dir = self.data_dir / "projects"
        self.prompts_dir = self.root / "prompts"
        self.active_project_file = self.data_dir / ".bih_active_project"
        self.server_meta_file = self.data_dir / ".bih_server.json"
        self._folder_registry: dict[str, Path] = {}

    def ensure_base_dirs(self) -> None:
        self.projects_dir.mkdir(parents=True, exist_ok=True)
        self.shared_dir.mkdir(parents=True, exist_ok=True)
        self.skills_dir.mkdir(parents=True, exist_ok=True)

    def validate_project_id(self, project_id: str) -> str:
        if not PROJECT_ID_RE.match(project_id):
            raise HarnessError(f"Invalid project_id '{project_id}'. Must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{{0,63}}$.")
        return project_id

    def init_project(
        self,
        project_id: str,
        *,
        title: str | None = None,
        description: str = "",
        enabled_skills: list[str] | None = None,
        set_active: bool = True,
    ) -> ProjectPaths:
        self.ensure_base_dirs()
        self.validate_project_id(project_id)
        p = ProjectPaths(project_id=project_id, root=self.projects_dir / project_id, workspace_root=self.root)
        p.root.mkdir(parents=True, exist_ok=True)
        p.views_dir.mkdir(parents=True, exist_ok=True)
        p.insights_dir.mkdir(parents=True, exist_ok=True)
        p.artifacts_dir.mkdir(parents=True, exist_ok=True)
        p.sources_dir.mkdir(parents=True, exist_ok=True)
        p.images_dir.mkdir(parents=True, exist_ok=True)
        p.explore_dir.mkdir(parents=True, exist_ok=True)
        p.memory_notes_dir.mkdir(parents=True, exist_ok=True)

        now = utc_now_iso()
        if not p.state_path.exists():
            state = {
                "project_id": project_id,
                "title": title or project_id,
                "description": description,
                "phase": "phase_1_discovery",
                "enabled_skills": enabled_skills or [],
                "created_at": now,
                "updated_at": now,
                "gate_request": None,
                "history": [{"at": now, "event": "project_initialized", "phase": "phase_1_discovery"}],
            }
            p.state_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

        if not p.lineage_path.exists():
            p.lineage_path.write_text(
                json.dumps({"nodes": [], "edges": [], "updated_at": now}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )

        if set_active:
            self.set_active_project(project_id)

        return p

    def set_active_project(self, project_id: str) -> None:
        self.validate_project_id(project_id)
        if not (self.projects_dir / project_id).exists():
            raise NotFoundError(f"Project '{project_id}' does not exist.")
        self.active_project_file.write_text(project_id.strip(), encoding="utf-8")

    def resolve_project_id(self, explicit: str | None = None) -> str:
        if explicit:
            return self.validate_project_id(explicit)
        env_p = os.environ.get("BIH_PROJECT")
        if env_p:
            return self.validate_project_id(env_p.strip())
        if self.active_project_file.exists():
            pid = self.active_project_file.read_text(encoding="utf-8").strip()
            if pid:
                return pid
        projects = self.list_projects()
        if len(projects) == 1:
            return projects[0]["project_id"]
        raise NotFoundError("No active project selected. Run `bih project init <id>` or pass `--project <id>`.")

    def create_multi_dir_workspace(
        self,
        *,
        title: str,
        dirs: list[str | Path],
        description: str = "",
    ) -> ProjectPaths:
        """Create/initialize a multi-directory analyst workspace with auto-generated internal ID."""
        if not dirs:
            raise HarnessError("请至少选择一个本地目录作为主工作目录。")
        resolved_dirs: list[Path] = []
        seen: set[str] = set()
        for raw in dirs:
            p = Path(str(raw)).expanduser().resolve()
            if not p.exists() or not p.is_dir():
                raise NotFoundError(f"Directory does not exist: {p}")
            sp = str(p)
            if sp not in seen:
                seen.add(sp)
                resolved_dirs.append(p)

        primary = resolved_dirs[0]
        extras = tuple(resolved_dirs[1:])
        proj = self.open_folder(primary, initialize=True, record_recent=False)
        st_data = json.loads(proj.state_path.read_text(encoding="utf-8"))
        if title.strip():
            st_data["title"] = title.strip()
        if description.strip():
            st_data["description"] = description.strip()
        st_data["extra_dirs"] = [str(x) for x in extras]
        st_data["updated_at"] = utc_now_iso()
        proj.state_path.write_text(json.dumps(st_data, ensure_ascii=False, indent=2), encoding="utf-8")

        from bi_harness.core.global_config import record_recent_workspace

        record_recent_workspace(
            folder_id=proj.project_id,
            path=primary,
            name=st_data.get("title") or primary.name,
            layout=proj.layout,
            phase=st_data.get("phase", "phase_1_discovery"),
        )
        return ProjectPaths(
            project_id=proj.project_id,
            root=proj.root,
            workspace_root=self.root,
            layout=proj.layout,
            extra_roots=extras,
        )

    def update_extra_dirs(self, project: ProjectPaths, extra_dirs: list[str]) -> ProjectPaths:
        ensure_project_runtime_initialized(project)
        clean: list[str] = []
        seen = {str(project.root.resolve())}
        for raw in extra_dirs:
            p = Path(str(raw)).expanduser().resolve()
            if p.exists() and p.is_dir() and str(p) not in seen:
                seen.add(str(p))
                clean.append(str(p))
        st = json.loads(project.state_path.read_text(encoding="utf-8"))
        st["extra_dirs"] = clean
        st["updated_at"] = utc_now_iso()
        replace_json(project.state_path, st)
        return ProjectPaths(
            project_id=project.project_id,
            root=project.root,
            workspace_root=self.root,
            layout=project.layout,
            extra_roots=tuple(Path(x) for x in clean),
        )

    def open_folder(
        self,
        folder_path: str | Path,
        *,
        initialize: bool = False,
        record_recent: bool = True,
    ) -> ProjectPaths:
        """Open any arbitrary local directory as a BI Harness workspace (auto-detecting legacy vs folder layout)."""
        from bi_harness.core.global_config import (
            make_folder_id,
            record_recent_workspace,
        )

        target = Path(folder_path).expanduser().resolve()
        if not target.exists() or not target.is_dir():
            raise NotFoundError(f"Directory does not exist: {target}")

        # If target is already one of our workspace's projects/<id>, keep its canonical project_id
        try:
            rel = target.relative_to(self.projects_dir.resolve())
            if len(rel.parts) == 1 and PROJECT_ID_RE.match(rel.parts[0]):
                layout = detect_folder_layout(target)
                p = ProjectPaths(project_id=rel.parts[0], root=target, workspace_root=self.root, layout=layout)
                self._folder_registry[p.project_id] = target
                if initialize and not p.is_initialized:
                    ensure_project_runtime_initialized(p)
                if record_recent:
                    phase = "phase_1_discovery"
                    title = target.name
                    if p.state_path.exists():
                        try:
                            st = json.loads(p.state_path.read_text(encoding="utf-8"))
                            phase = st.get("phase", phase)
                            title = st.get("title", title)
                        except Exception:
                            pass
                    record_recent_workspace(folder_id=p.project_id, path=target, name=title, layout=layout, phase=phase)
                return p
        except ValueError:
            pass

        layout = detect_folder_layout(target)
        fid = make_folder_id(target)
        p = ProjectPaths(project_id=fid, root=target, workspace_root=self.root, layout=layout)
        self._folder_registry[fid] = target
        if initialize and not p.is_initialized:
            ensure_project_runtime_initialized(p)
        if record_recent:
            phase = "phase_1_discovery"
            title = target.name
            if p.state_path.exists():
                try:
                    st = json.loads(p.state_path.read_text(encoding="utf-8"))
                    phase = st.get("phase", phase)
                    title = st.get("title", title)
                except Exception:
                    pass
            record_recent_workspace(folder_id=fid, path=target, name=title, layout=layout, phase=phase)
        return p

    def get_project(self, project_id: str | None = None) -> ProjectPaths:
        p = self._get_project(project_id)
        from bi_harness.page.documents import document, selected

        pid, did = selected.get()
        return document(p, did) if pid == p.project_id and did else p

    def _get_project(self, project_id: str | None = None) -> ProjectPaths:
        pid = self.resolve_project_id(project_id)
        # 1. Check in-memory opened-folder registry first
        if pid in self._folder_registry:
            target = self._folder_registry[pid]
            if target.exists() and target.is_dir():
                lay = detect_folder_layout(target)
                return ProjectPaths(
                    project_id=pid,
                    root=target,
                    workspace_root=self.root,
                    layout=lay,
                    extra_roots=_read_extra_roots(target, lay),
                )
        # 2. Standard projects/<pid> under workspace
        cand = self.projects_dir / pid
        if cand.exists() and cand.is_dir():
            lay = detect_folder_layout(cand)
            return ProjectPaths(
                project_id=pid,
                root=cand,
                workspace_root=self.root,
                layout=lay,
                extra_roots=_read_extra_roots(cand, lay),
            )
        # 3. Standalone BIHX runtimes aren't recent folders. The stable project
        # ID embeds the runtime's directory name; a cold lookup needs no scan.
        match = re.fullmatch(r"fld_([0-9a-f]{24})_[0-9a-f]{8}", pid)
        if match:
            target = _existing_home() / "standalone" / match[1]
            info = _standalone_info(target)
            if info and info["project_id"] == pid:
                self._folder_registry[pid] = target
                return ProjectPaths(pid, target, self.root, "folder", _read_extra_roots(target, "folder"))
        # 4. Fallback to persisted recent_workspaces.json (~/.bi-harness/)
        try:
            from bi_harness.core.global_config import list_recent_workspaces

            for w in list_recent_workspaces():
                if w.get("folder_id") == pid and w.get("exists"):
                    target = Path(w["path"]).resolve()
                    self._folder_registry[pid] = target
                    lay = detect_folder_layout(target)
                    return ProjectPaths(
                        project_id=pid,
                        root=target,
                        workspace_root=self.root,
                        layout=lay,
                        extra_roots=_read_extra_roots(target, lay),
                    )
        except Exception:
            pass
        raise NotFoundError(f"Project or folder '{pid}' does not exist.")

    def discover_projects(self) -> list[dict[str, Any]]:
        """Lightweight CLI/MCP listing; Studio merges its own legacy and recent lists."""
        from bi_harness.core.global_config import list_recent_workspaces

        active = (
            self.active_project_file.read_text(encoding="utf8").strip() if self.active_project_file.is_file() else ""
        )
        items: dict[str, dict[str, Any]] = {}
        seen: set[Path] = set()

        def add(root: Path, info: dict[str, Any]) -> None:
            pid = info["project_id"]
            if pid not in items and root not in seen:
                items[pid] = {**info, "is_active": pid == active}
                seen.add(root)

        for root in sorted(self.projects_dir.glob("*")):
            if not PROJECT_ID_RE.fullmatch(root.name) or root.is_symlink():
                continue
            state = _project_metadata(root / "state.json")
            if state.get("project_id") == root.name:
                add(
                    root.resolve(),
                    {
                        "project_id": root.name,
                        "title": state.get("title") or root.name,
                        "phase": state.get("phase", "phase_1_discovery"),
                        "layout": "legacy",
                        "standalone": False,
                    },
                )

        home = _existing_home()
        standalone = home / "standalone"
        if home.is_dir():
            for record in list_recent_workspaces():
                pid = record.get("folder_id")
                if not isinstance(pid, str) or not PROJECT_ID_RE.fullmatch(pid) or not record.get("exists"):
                    continue
                root = Path(record["path"]).resolve()
                if root.parent != standalone:
                    add(
                        root,
                        {
                            "project_id": pid,
                            "title": record.get("name") or root.name,
                            "phase": record.get("phase", "phase_1_discovery"),
                            "layout": record.get("layout", "folder"),
                            "standalone": False,
                        },
                    )
        if not standalone.is_symlink():
            for root in sorted(standalone.glob("*")):
                if info := _standalone_info(root):
                    add(root, info)
        return list(items.values())

    def list_projects(self) -> list[dict[str, Any]]:
        if not self.projects_dir.exists():
            return []
        active = (
            self.active_project_file.read_text(encoding="utf-8").strip() if self.active_project_file.exists() else None
        )
        items: list[dict[str, Any]] = []
        for d in sorted(self.projects_dir.iterdir()):
            if not d.is_dir():
                continue
            state_file = d / "state.json"
            if not state_file.exists():
                continue
            try:
                st = json.loads(state_file.read_text(encoding="utf-8"))
            except Exception:
                st = {"project_id": d.name, "title": d.name, "phase": "phase_1_discovery"}
            page_exists = (d / "page.json").exists()
            widget_count = 0
            template = None
            theme = None
            if page_exists:
                try:
                    pg = json.loads((d / "page.json").read_text(encoding="utf-8"))
                    widget_count = len(pg.get("widgets", []))
                    template = pg.get("template")
                    theme = pg.get("theme")
                except Exception:
                    pass
            view_count = len(list((d / "views").glob("*.sql"))) if (d / "views").exists() else 0
            source_count = 0
            if (d / "sources" / "sources_manifest.json").exists():
                try:
                    source_count = len(
                        json.loads((d / "sources" / "sources_manifest.json").read_text(encoding="utf-8")).get(
                            "sources", []
                        )
                    )
                except Exception:
                    pass
            image_count = 0
            if (d / "assets" / "assets_manifest.json").exists():
                try:
                    image_count = len(
                        json.loads((d / "assets" / "assets_manifest.json").read_text(encoding="utf-8")).get(
                            "assets", []
                        )
                    )
                except Exception:
                    pass
            explore_card_count = 0
            if (d / "explore" / "cards.json").exists():
                try:
                    explore_card_count = len(
                        json.loads((d / "explore" / "cards.json").read_text(encoding="utf-8")).get("cards", [])
                    )
                except Exception:
                    pass
            has_patch_lock = False
            if (d / "patch_lock.json").exists():
                try:
                    lk = json.loads((d / "patch_lock.json").read_text(encoding="utf-8"))
                    has_patch_lock = lk.get("status") == "active"
                except Exception:
                    pass
            items.append(
                {
                    "project_id": st.get("project_id", d.name),
                    "title": st.get("title", d.name),
                    "description": st.get("description", ""),
                    "phase": st.get("phase", "phase_1_discovery"),
                    "enabled_skills": st.get("enabled_skills", []),
                    "view_count": view_count,
                    "widget_count": widget_count,
                    "source_count": source_count,
                    "image_count": image_count,
                    "explore_card_count": explore_card_count,
                    "template": template,
                    "theme": theme,
                    "has_decisions": (d / "decisions.json").exists(),
                    "has_patch_lock": has_patch_lock,
                    "is_active": d.name == active,
                    "updated_at": st.get("updated_at"),
                }
            )
        return items
