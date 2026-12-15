"""Dynamic System Prompt builder combining static core rules with live workspace context."""

from __future__ import annotations

from bi_harness.core.state import StateManager
from bi_harness.core.workspace import ProjectPaths, Workspace
from bi_harness.page.catalog import CatalogManager
from bi_harness.page.schemas import list_all_schemas
from bi_harness.skills.manager import SkillManager


def build_system_prompt(
    workspace: Workspace,
    project: ProjectPaths | None = None,
    *,
    mode: str = "full",
    command_mode: str = "normal",
) -> str:
    """Load static `prompts/system_prompt.md` and attach live runtime registry metadata."""
    prompt_path = workspace.prompts_dir / "system_prompt.md"
    base = prompt_path.read_text(encoding="utf-8") if prompt_path.exists() else ""

    skills = SkillManager(workspace, project).list_skills()
    schemas = list_all_schemas()
    cat = CatalogManager(workspace, project).list_all()
    all_themes = [t["id"] for t in schemas["themes"]] + [t["id"] for t in cat.get("custom_themes", [])]
    all_templates = [f"{t['id']}({t['phase']})" for t in schemas["templates"]] + [
        f"{t['id']}({t.get('phase', 'phase_2')})" for t in cat.get("custom_templates", [])
    ]

    runtime_lines = [
        "",
        "---",
        "# Live Runtime Registry (Injected Dynamically by Harness)",
        f"- **Available Themes**: {', '.join(all_themes)}",
        f"- **Available Templates**: {', '.join(all_templates)}",
        f"- **Available Blocks**: {', '.join(b['type'] for b in schemas['blocks'])} (call `schema_block` before first use)",
        "- **Analyst Directory Tools**: `fs_tree`, `fs_read`, `fs_write`, `fs_edit`, `fs_glob`, `fs_grep`, `data_preview_path`, `sql_run`, `py_run_file` (use project-relative paths by default and follow the user permission mode).",
        "- **4-Layer Declarative BI Catalog Tools**: `catalog_list`, `catalog_upsert_theme`, `catalog_upsert_template`, `catalog_upsert_module`, `catalog_upsert_component`, `catalog_apply_module` (strict Pydantic validated, zero arbitrary JS/HTML, 100% compatible with Studio Live & Offline WASM Export).",
    ]
    if cat.get("modules"):
        runtime_lines.append(f"- **Custom BI Modules**: {', '.join(m['id'] for m in cat['modules'])}")
    if cat.get("components"):
        runtime_lines.append(
            f"- **Custom BI Components** (`type='custom_component'`): {', '.join(c['id'] for c in cat['components'])}"
        )

    if skills:
        skill_str = "; ".join(f"{s['name']} [{s.get('scope', 'builtin')}] ({s['title']})" for s in skills)
        runtime_lines.append(f"- **Installed Domain Skills**: {skill_str}")

    if project is not None:
        st = StateManager(project).load_state()
        lock = StateManager(project).get_patch_lock()
        runtime_lines.append(
            f"- **Active Workspace Folder**: `{project.root}` (id=`{project.project_id}`, layout=`{project.layout}`, phase=`{st.get('phase')}`)"
        )
        if project.document_id:
            runtime_lines.append(
                f"- 当前看板草稿 document_id={project.document_id}。数据、视图和组件都属于此看板。先用 dataset_schema 检查。"
                "用 data_ingest、source_materialize 和 view_upsert 进行文档建模，sql_run 仅用于查询。修改后由用户显式保存看板文件。"
                "看板主标题在 hero_card=true 的页首卡片，分区标题在 section_card=true 的分区卡片；按实际 ID 用 widget_patch 修改。"
            )
        if project.extra_roots:
            extras = ", ".join(str(r) for r in project.extra_roots)
            runtime_lines.append(
                f"- **Mounted Extra Directories**: {extras} (inspect via `fs_tree`; address files using `@<alias>/<subpath>`)"
            )
        if lock:
            runtime_lines.append(
                f"- **ACTIVE SCOPED PATCH LOCK**: target_widget_id=`{lock['target_widget_id']}`, "
                f"allowed_views=`{lock.get('allowed_views')}`. Strictly follow Scoped Patch Mode."
            )
        if st.get("inherit_global_calibers", True):
            try:
                from bi_harness.core.global_config import (
                    get_effective_global_shared_dir,
                )

                g_idx = get_effective_global_shared_dir() / "INDEX.md"
                if g_idx.exists():
                    g_text = g_idx.read_text(encoding="utf-8").strip()
                    if g_text:
                        runtime_lines.extend(
                            ["", "## Global Shared Calibers (`~/.bi-harness/shared/INDEX.md`)", g_text[:2000]]
                        )
            except Exception:
                pass
        if project.memory_md_path.exists():
            mem_text = project.memory_md_path.read_text(encoding="utf-8").strip()
            if mem_text:
                runtime_lines.extend(
                    [
                        "",
                        f"## Active Project Persistent Memory (`{project.memory_md_path.relative_to(project.root).as_posix()}`)",
                        mem_text[:4000],
                    ]
                )

    if mode == "patch_widget":
        runtime_lines.append("- **Invocation Mode**: `patch_widget` (Scoped Single-Widget Modification)")

    if command_mode == "plan":
        runtime_lines.extend(
            [
                "",
                "## ACTIVE COMMAND MODE: `/plan` (Read-Only Planning Gate)",
                "- First inspect files, tables, memory, and existing page structure using READ-ONLY tools only.",
                "- DO NOT modify files, views, tables, or page.json until the user approves the plan.",
                "- Once research is complete, call `emit_plan` with a clear `title`, `summary`, ordered `steps`, `affected_files`, and `verification_items`.",
                "- Wait for the user's approval result returned from `emit_plan`. Only after approval, execute the plan step by step.",
            ]
        )
    elif command_mode == "grill":
        runtime_lines.extend(
            [
                "",
                "## ACTIVE COMMAND MODE: `/grill-me` (Interactive Design & Caliber Interview)",
                "- Inspect data/files/memory first so you never ask questions answerable from workspace files.",
                "- Ask ONE concise, high-leverage decision question at a time using `ask_user_choice` (2-4 concrete options, putting your recommended option first).",
                "- Walk down each branch based on the user's answer until calibers, grain, filters, and layout are unambiguously aligned.",
                "- When aligned, summarize all confirmed decisions clearly and persist confirmed calibers to project memory if applicable.",
            ]
        )
    elif command_mode == "goal":
        runtime_lines.extend(
            [
                "",
                "## ACTIVE COMMAND MODE: `/goal` (Autonomous Multi-Step Execution & Self-Verification)",
                "- Begin by calling `goal_checklist_update` with concrete, verifiable milestones.",
                "- Continue until the goal is verified, blocked, or stopped by the user. Update `goal_checklist_update` as each item moves through `in_progress` -> `done`.",
                "- Verify every SQL view, metric conservation, or BI block change before marking the final item complete.",
            ]
        )

    return base.rstrip() + "\n" + "\n".join(runtime_lines) + "\n"
