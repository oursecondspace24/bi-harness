//! System prompt assembly with live project context, shared knowledge, skills, and mode instructions.
//! Mirrors `bi_harness.agent.prompt_builder`.

use bih_core::{ProjectPaths, StateManager, Workspace};
use bih_domains::{ContextManager, ProjectMemoryManager, SkillManager};
use bih_page::documents;
use serde_json::Value;
use std::fs;

pub fn build_system_prompt(
    ws: &Workspace,
    project: Option<&ProjectPaths>,
    mode: &str,
    command_mode: &str,
) -> String {
    let base_path = ws.prompts_dir.join("system_prompt.md");
    let mut parts = Vec::new();
    if let Ok(base) = fs::read_to_string(&base_path) {
        parts.push(base);
    } else {
        parts.push(
            "You are BI Harness Studio Agent — an analytical BI & dashboard engineering assistant.\n\
             Always ground metrics in DuckDB queries, verify schemas and reconciliation before drawing conclusions, \
             and produce clean declarative BIHX dashboards."
                .to_string(),
        );
    }

    if let Some(p) = project {
        let st = StateManager::new(p.clone()).load_state();
        let phase = st
            .get("phase")
            .and_then(Value::as_str)
            .unwrap_or("phase_1_discovery");
        let title = st
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(&p.project_id);
        let mut ctx = format!(
            "\n## 当前工作区上下文\n- 项目：`{}` ({title})\n- 布局：`{}` · 阶段：`{phase}`\n- 根目录：`{}`\n",
            p.project_id,
            p.layout.as_str(),
            p.root.display()
        );
        if !p.document_id.is_empty() {
            ctx.push_str(&format!("- 当前绑定看板 document_id：`{}`\n", p.document_id));
            if let Ok(rels) = documents::schema(p) {
                if !rels.is_empty() {
                    let names: Vec<&str> = rels
                        .iter()
                        .filter_map(|r| r.get("name").and_then(Value::as_str))
                        .collect();
                    ctx.push_str(&format!("- 看板数据集：{}\n", names.join(", ")));
                }
            }
        }
        let mem = ProjectMemoryManager::new(ws, p.clone()).read_memory();
        if let Some(md) = mem.get("memory_md").and_then(Value::as_str) {
            if !md.trim().is_empty() {
                let trimmed: String = md.chars().take(2400).collect();
                ctx.push_str("\n### 项目记忆\n");
                ctx.push_str(&trimmed);
                ctx.push('\n');
            }
        }
        parts.push(ctx);
    }

    let shared = ContextManager::new(ws).read_index();
    if let Some(content) = shared.get("content").and_then(Value::as_str) {
        if !content.trim().is_empty() {
            let trimmed: String = content.chars().take(1600).collect();
            parts.push(format!("\n## 全局共享业务口径\n{trimmed}\n"));
        }
    }

    let skills = SkillManager::new(ws, project).list_skills();
    if !skills.is_empty() {
        let mut s_lines = vec!["\n## 可用分析技能".to_string()];
        for s in skills.iter().take(20) {
            let name = s.get("name").and_then(Value::as_str).unwrap_or("");
            let title = s.get("title").and_then(Value::as_str).unwrap_or(name);
            let desc = s.get("description").and_then(Value::as_str).unwrap_or("");
            let short: String = desc.chars().take(120).collect();
            s_lines.push(format!("- `{name}` ({title}): {short}"));
        }
        parts.push(s_lines.join("\n"));
    }

    match command_mode {
        "plan" => parts.push(
            "\n## `/plan` 只读规划模式\n先只读探查，严禁执行写入/执行工具，完成规划后调用 `emit_plan` 等待用户批准。".to_string(),
        ),
        "grill" => parts.push(
            "\n## `/grill-me` 需求对齐模式\n每次使用 `ask_user_choice` 提出 1 个关键口径或设计问题，逐项对齐后再执行。".to_string(),
        ),
        "goal" => parts.push(
            "\n## `/goal` 目标闭环模式\n使用 `goal_checklist_update` 维护实时里程碑，持续推进并校验直至全部完成。".to_string(),
        ),
        _ => {}
    }

    if mode == "patch_widget" {
        parts.push(
            "\n## 定向卡片修改模式\n仅修改所引用的目标卡片（或其指定 HTML 子卡片），严禁改动无关组件或全局结构。".to_string(),
        );
    }

    parts.join("\n")
}
