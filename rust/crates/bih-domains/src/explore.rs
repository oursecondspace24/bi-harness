//! Zero-table Explore Feed cards manager.
//! Mirrors `bi_harness.explore.manager`.

use crate::memory::ProjectMemoryManager;
use bih_core::{
    emit_event, replace_json, utc_now_iso, HarnessError, HarnessResult, ProjectPaths, Workspace,
};
use serde_json::{json, Value};
use std::fs;
use uuid::Uuid;

pub struct ExploreManager<'a> {
    pub workspace: &'a Workspace,
    pub project: ProjectPaths,
}

impl<'a> ExploreManager<'a> {
    pub fn new(workspace: &'a Workspace, project: ProjectPaths) -> Self {
        Self { workspace, project }
    }

    fn load_cards(&self) -> Vec<Value> {
        let fp = self.project.explore_cards_path();
        if !fp.is_file() {
            return Vec::new();
        }
        fs::read_to_string(&fp)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("cards").and_then(Value::as_array).cloned())
            .unwrap_or_default()
    }

    fn save_cards(&self, cards: &[Value]) -> HarnessResult<()> {
        fs::create_dir_all(self.project.explore_dir())?;
        replace_json(
            &self.project.explore_cards_path(),
            &json!({"updated_at": utc_now_iso(), "cards": cards}),
        )
    }

    pub fn list_cards(&self) -> Vec<Value> {
        self.load_cards()
    }

    pub fn render_card(
        &self,
        kind: &str,
        title: &str,
        payload: Value,
        subtitle: &str,
        source_ref: &str,
        card_id: Option<&str>,
    ) -> HarnessResult<Value> {
        let mut cards = self.load_cards();
        let cid = card_id
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("exp_{}", &Uuid::new_v4().simple().to_string()[..10]));
        let entry = json!({
            "card_id": cid,
            "kind": kind,
            "title": title,
            "subtitle": subtitle,
            "source_ref": source_ref,
            "payload": payload,
            "updated_at": utc_now_iso(),
        });
        if let Some(pos) = cards
            .iter()
            .position(|c| c.get("card_id").and_then(Value::as_str) == Some(cid.as_str()))
        {
            cards[pos] = entry.clone();
        } else {
            cards.push(entry.clone());
        }
        self.save_cards(&cards)?;
        emit_event(
            self.workspace,
            "explore_updated",
            json!({"project_id": self.project.project_id, "card_id": cid}),
        );
        Ok(json!({"status": "ok", "card": entry}))
    }

    pub fn delete_card(&self, card_id: &str) -> HarnessResult<Value> {
        let mut cards = self.load_cards();
        let before = cards.len();
        cards.retain(|c| c.get("card_id").and_then(Value::as_str) != Some(card_id));
        if cards.len() == before {
            return Err(HarnessError::not_found(format!("未知探索卡片: {card_id}")));
        }
        self.save_cards(&cards)?;
        emit_event(
            self.workspace,
            "explore_updated",
            json!({"project_id": self.project.project_id, "deleted": card_id}),
        );
        Ok(json!({"status": "ok", "deleted": card_id}))
    }

    pub fn pin_card_to_memory(&self, card_id: &str) -> HarnessResult<Value> {
        let card = self
            .load_cards()
            .into_iter()
            .find(|c| c.get("card_id").and_then(Value::as_str) == Some(card_id))
            .ok_or_else(|| HarnessError::not_found(format!("未知探索卡片: {card_id}")))?;
        let title = card.get("title").and_then(Value::as_str).unwrap_or(card_id);
        let content = serde_json::to_string_pretty(&card["payload"])?;
        let note = ProjectMemoryManager::new(self.workspace, self.project.clone()).add_note(
            title,
            &content,
            Some(vec!["explore_pin".to_string()]),
            card_id,
        )?;
        Ok(json!({"status": "ok", "note": note}))
    }
}
