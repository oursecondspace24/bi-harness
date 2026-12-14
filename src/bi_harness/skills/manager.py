"""Domain Skill registry (`skill list`, `skill load`, `skill run`)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

from bi_harness.core.errors import HarnessError, NotFoundError
from bi_harness.core.workspace import ProjectPaths, Workspace, utc_now_iso


class SkillManager:
    def __init__(self, workspace: Workspace, project: ProjectPaths | None = None) -> None:
        self.workspace = workspace
        self.project = project

    def _skill_search_roots(self) -> list[tuple[str, Path]]:
        from bi_harness.core.global_config import get_effective_global_skills_dirs

        roots: list[tuple[str, Path]] = []
        if self.project is not None and self.project.local_skills_dir.is_dir():
            roots.append(("project", self.project.local_skills_dir))
        for gdir in get_effective_global_skills_dirs():
            if gdir.is_dir() and gdir.resolve() != self.workspace.skills_dir.resolve():
                roots.append(("global", gdir))
        if self.workspace.skills_dir.is_dir():
            roots.append(("builtin", self.workspace.skills_dir))
        return roots

    def list_skills(self) -> list[dict[str, Any]]:
        skills: list[dict[str, Any]] = []
        seen: set[str] = set()
        for scope, root_dir in self._skill_search_roots():
            for d in sorted(root_dir.iterdir()):
                if not d.is_dir():
                    continue
                meta_file = d / "skill.json"
                skill_md = d / "SKILL.md"
                if not meta_file.exists() and not skill_md.exists():
                    continue
                if meta_file.exists():
                    meta = json.loads(meta_file.read_text(encoding="utf-8"))
                else:
                    first_line = skill_md.read_text(encoding="utf-8").splitlines()[0].lstrip("# ").strip() if skill_md.stat().st_size > 0 else d.name
                    meta = {"name": d.name, "title": first_line or d.name, "description": ""}
                sname = str(meta.get("name", d.name))
                if sname in seen:
                    continue
                seen.add(sname)
                skills.append(
                    {
                        "name": sname,
                        "scope": scope,
                        "path": str(d),
                        "version": meta.get("version", "0.1.0"),
                        "title": meta.get("title", d.name),
                        "description": meta.get("description", ""),
                        "triggers": meta.get("triggers", []),
                        "has_macros": (d / meta.get("macros_file", "macros.sql")).exists(),
                        "audits": [
                            {"name": a["name"], "description": a.get("description", "")}
                            for a in meta.get("audits", [])
                        ],
                        "recommended_templates": meta.get("recommended_templates", {}),
                    }
                )
        return skills

    def _find_skill_dir(self, skill_name: str) -> tuple[Path, dict[str, Any]]:
        for _scope, root_dir in self._skill_search_roots():
            d = root_dir / skill_name
            if not d.is_dir():
                continue
            meta_file = d / "skill.json"
            if meta_file.exists():
                return d, json.loads(meta_file.read_text(encoding="utf-8"))
            if (d / "SKILL.md").exists():
                return d, {"name": skill_name, "title": skill_name, "macros_file": "macros.sql", "audits": []}
        raise NotFoundError(f"Skill '{skill_name}' is not installed in project, global, or builtin skills.")

    def load_skill(self, skill_name: str) -> dict[str, Any]:
        d, meta = self._find_skill_dir(skill_name)
        skill_md = d / "SKILL.md"
        if not skill_md.exists():
            raise NotFoundError(f"Skill '{skill_name}' missing SKILL.md.")
        macros_file = d / meta.get("macros_file", "macros.sql")
        return {
            "status": "ok",
            "name": meta.get("name", skill_name),
            "meta": meta,
            "skill_md": skill_md.read_text(encoding="utf-8"),
            "macros_sql": macros_file.read_text(encoding="utf-8") if macros_file.exists() else "",
        }

    def run_skill_audit(
        self,
        project: ProjectPaths,
        *,
        command: str,
        args: dict[str, Any] | None = None,
        timeout_sec: int = 60,
    ) -> dict[str, Any]:
        """Run `<skill_name>:<audit_cmd>` inside the controlled sandbox bootstrap."""
        if ":" not in command:
            raise HarnessError(
                f"Invalid skill command '{command}'. Expected format '<skill_name>:<audit_cmd>'."
            )
        skill_name, audit_name = command.split(":", 1)
        skill_dir, meta = self._find_skill_dir(skill_name)
        audit_entry = next((a for a in meta.get("audits", []) if a.get("name") == audit_name), None)
        if not audit_entry:
            available = [a.get("name") for a in meta.get("audits", [])]
            raise NotFoundError(
                f"Audit command '{audit_name}' not found in skill '{skill_name}'. Available: {available}"
            )
        script_path = (skill_dir / audit_entry["script"]).resolve()
        if not script_path.exists():
            raise NotFoundError(f"Skill audit script '{script_path}' does not exist.")

        run_id = f"skill_{uuid.uuid4().hex[:10]}"
        run_dir = project.artifacts_dir / "skills" / run_id
        run_dir.mkdir(parents=True, exist_ok=True)
        result_file = run_dir / "result.json"

        bootstrap = Path(__file__).resolve().parent.parent / "sandbox" / "_bootstrap.py"
        cfg = {
            "mode": "skill_audit",
            "script_path": str(script_path),
            "workspace_db": str(project.duckdb_path),
            "scratch_db": str(project.scratch_duckdb_path),
            "artifact_dir": str(run_dir),
            "project_id": project.project_id,
            "hypothesis": f"Skill deterministic audit: {command}",
            "args": args or {},
            "result_file": str(result_file),
        }
        env = os.environ.copy()
        env["BIH_SANDBOX_CONFIG"] = json.dumps(cfg, ensure_ascii=False)

        t0 = time.monotonic()
        proc = subprocess.run(
            [sys.executable, "--bootstrap" if getattr(sys, "frozen", False) else str(bootstrap)],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            env=env,
            cwd=str(run_dir),
        )
        duration_ms = int((time.monotonic() - t0) * 1000)

        if proc.returncode != 0:
            raise HarnessError(
                f"Skill audit '{command}' failed (exit={proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}"
            )

        payload = json.loads(result_file.read_text(encoding="utf-8")) if result_file.exists() else {}
        log_rec = {
            "run_id": run_id,
            "at": utc_now_iso(),
            "kind": "skill_audit",
            "command": command,
            "args": args or {},
            "duration_ms": duration_ms,
        }
        with project.runs_log_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(log_rec, ensure_ascii=False) + "\n")

        return {
            "status": payload.get("status", "ok"),
            "run_id": run_id,
            "duration_ms": duration_ms,
            "result": payload,
        }
