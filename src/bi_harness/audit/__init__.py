"""Blind relationship discovery and cross-table metric reconciliation engines."""

from pathlib import Path

from bi_harness.core.errors import HarnessError
from bi_harness.core.workspace import ProjectPaths


def audit_target(project: ProjectPaths) -> tuple[Path, dict[str, str]]:
    """Keep reports and event identities scoped to the same model as the input."""
    scope = {"project_id": project.project_id}
    if project.document_id:
        scope["document_id"] = project.document_id
        return project.document_dir / "artifacts", scope
    if project.layout == "folder":
        raise HarnessError("请先选择看板文档并指定 document_id")
    return project.artifacts_dir, scope
