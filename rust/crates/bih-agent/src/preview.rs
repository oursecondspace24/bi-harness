//! Ephemeral Studio preview RPC (`preview_screenshot`, `preview_inspect`) bound to one job turn.
//! Mirrors `bi_harness.agent.preview`.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use bih_core::{HarnessError, HarnessResult};
use bih_domains::AssetManager;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::oneshot;
use uuid::Uuid;

pub const PREVIEW_TOOLS: &[&str] = &["preview_screenshot", "preview_inspect"];

pub fn tool_schemas() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "preview_screenshot",
                "description": "Capture a live PNG screenshot of a rendered card in the user's open Studio preview.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "widget_id": {"type": "string"},
                        "subcard": {"type": "string"}
                    },
                    "required": ["widget_id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "preview_inspect",
                "description": "Inspect layout metrics, text overflow, and rendering state of a card in Studio preview.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "widget_id": {"type": "string"}
                    },
                    "required": ["widget_id"]
                }
            }
        }),
    ]
}

pub fn validate_command(tool_name: &str, args: &Value) -> HarnessResult<()> {
    if !PREVIEW_TOOLS.contains(&tool_name) {
        return Err(HarnessError::new("不支持的预览指令"));
    }
    let wid = args
        .get("widget_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if wid.is_empty() {
        return Err(HarnessError::new("预览操作需要提供 widget_id"));
    }
    Ok(())
}

struct PendingPreview {
    command: Value,
    claimed: bool,
    tx: Option<oneshot::Sender<Value>>,
}

pub struct PreviewTurn {
    pub project_id: String,
    pub session_id: String,
    pub document_id: String,
    pub job_id: String,
    state: Mutex<PreviewTurnState>,
}

struct PreviewTurnState {
    approval_id: Option<String>,
    instance: Option<String>,
    closed: bool,
    requests: HashMap<String, PendingPreview>,
}

impl PreviewTurn {
    pub fn register(
        project_id: &str,
        session_id: &str,
        document_id: &str,
        job_id: &str,
    ) -> Arc<Self> {
        let turn = Arc::new(Self {
            project_id: project_id.to_string(),
            session_id: session_id.to_string(),
            document_id: document_id.to_string(),
            job_id: job_id.to_string(),
            state: Mutex::new(PreviewTurnState {
                approval_id: None,
                instance: None,
                closed: false,
                requests: HashMap::new(),
            }),
        });
        active_previews()
            .lock()
            .unwrap()
            .insert(job_id.to_string(), turn.clone());
        turn
    }

    pub fn set_expected_approval(&self, approval_id: &str) {
        self.state.lock().unwrap().approval_id = Some(approval_id.to_string());
    }

    pub fn is_granted(&self) -> bool {
        self.state.lock().unwrap().instance.is_some()
    }

    pub fn check_scope(&self, pid: &str, sid: &str, did: &str) -> HarnessResult<()> {
        if self.project_id != pid || self.session_id != sid || self.document_id != did {
            return Err(HarnessError::new(
                "预览已切换，请在原会话中打开对应的看板。",
            ));
        }
        Ok(())
    }

    pub fn grant(&self, approval_id: &str, instance: &str) -> HarnessResult<()> {
        let mut st = self.state.lock().unwrap();
        if st.closed {
            return Err(HarnessError::new("本轮预览授权已关闭。"));
        }
        if st.approval_id.as_deref() != Some(approval_id) {
            return Err(HarnessError::new("预览授权凭证不匹配。"));
        }
        st.instance = Some(instance.to_string());
        Ok(())
    }

    pub fn revoke(&self, instance: &str) -> HarnessResult<()> {
        let mut st = self.state.lock().unwrap();
        if st.instance.as_deref() != Some(instance) {
            return Err(HarnessError::new("不是授权预览窗口。"));
        }
        st.closed = true;
        st.requests.clear();
        active_previews().lock().unwrap().remove(&self.job_id);
        Ok(())
    }

    pub fn close(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        st.requests.clear();
        active_previews().lock().unwrap().remove(&self.job_id);
    }

    pub fn issue(
        &self,
        tool_name: &str,
        args: &Value,
        cursor: i64,
    ) -> (Value, oneshot::Receiver<Value>) {
        let req_id = format!("prv_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let cmd = json!({
            "request_id": req_id,
            "tool": tool_name,
            "args": args,
            "cursor": cursor,
        });
        let (tx, rx) = oneshot::channel();
        self.state.lock().unwrap().requests.insert(
            req_id.clone(),
            PendingPreview {
                command: cmd.clone(),
                claimed: false,
                tx: Some(tx),
            },
        );
        let event = json!({
            "type": "preview_request",
            "request_id": req_id,
            "job_id": self.job_id,
            "document_id": self.document_id,
            "tool": tool_name,
            "cursor": cursor,
        });
        (event, rx)
    }

    pub fn claim(&self, instance: &str, request_id: &str) -> HarnessResult<Value> {
        let mut st = self.state.lock().unwrap();
        if st.closed || st.instance.as_deref() != Some(instance) {
            return Err(HarnessError::new("不是授权预览窗口。"));
        }
        let req = st
            .requests
            .get_mut(request_id)
            .ok_or_else(|| HarnessError::not_found("预览请求不存在或已失效"))?;
        if req.claimed {
            return Err(HarnessError::new("预览请求已被认领"));
        }
        req.claimed = true;
        Ok(req.command.clone())
    }

    pub fn complete(
        &self,
        instance: &str,
        request_id: &str,
        reply: Value,
    ) -> HarnessResult<()> {
        let mut st = self.state.lock().unwrap();
        if st.closed || st.instance.as_deref() != Some(instance) {
            return Err(HarnessError::new("不是授权预览窗口。"));
        }
        let mut req = st
            .requests
            .remove(request_id)
            .ok_or_else(|| HarnessError::not_found("预览请求不存在或已完成"))?;
        if let Some(tx) = req.tx.take() {
            let _ = tx.send(reply);
        }
        Ok(())
    }

    pub async fn await_result(
        rx: oneshot::Receiver<Value>,
        tool_name: &str,
        assets: &AssetManager<'_>,
    ) -> HarnessResult<Value> {
        let reply = tokio::time::timeout(std::time::Duration::from_secs(45), rx)
            .await
            .map_err(|_| HarnessError::new("预览截图超时，请确认看板窗口处于可见状态。"))?
            .map_err(|_| HarnessError::new("预览通道已断开。"))?;
        let err = reply.get("error").and_then(Value::as_str).unwrap_or("");
        if !err.is_empty() {
            return Err(HarnessError::new(err));
        }
        let details = reply.get("details").cloned().unwrap_or_else(|| json!({}));
        if tool_name == "preview_screenshot" {
            let png_b64 = reply.get("png").and_then(Value::as_str).unwrap_or("");
            let cleaned = png_b64
                .strip_prefix("data:image/png;base64,")
                .unwrap_or(png_b64);
            let raw = B64
                .decode(cleaned)
                .map_err(|_| HarnessError::new("无效的 PNG 截图数据"))?;
            let saved = assets.save_image("preview_capture.png", &raw, "screenshot", "Preview Capture", "")?;
            return Ok(json!({
                "status": "ok",
                "images": [saved],
                "details": details,
            }));
        }
        Ok(json!({"status": "ok", "details": details}))
    }
}

pub fn active_previews() -> &'static Mutex<HashMap<String, Arc<PreviewTurn>>> {
    static ACTIVE: OnceLock<Mutex<HashMap<String, Arc<PreviewTurn>>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn get_active_preview(
    job_id: &str,
    project_id: &str,
    session_id: &str,
    document_id: &str,
) -> HarnessResult<Arc<PreviewTurn>> {
    let turn = active_previews()
        .lock()
        .unwrap()
        .get(job_id)
        .cloned()
        .ok_or_else(|| HarnessError::new("预览已切换，请在原会话中打开对应的看板。"))?;
    turn.check_scope(project_id, session_id, document_id)?;
    Ok(turn)
}
