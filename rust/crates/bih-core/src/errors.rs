//! Structured error hierarchy mirroring `bi_harness.core.errors`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

pub type HarnessResult<T> = Result<T, HarnessError>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorPayload {
    pub error: bool,
    pub code: String,
    pub message: String,
    pub details: Map<String, Value>,
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct HarnessError {
    pub code: String,
    pub status_code: u16,
    pub message: String,
    pub details: Map<String, Value>,
}

impl HarnessError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            code: "HARNESS_ERROR".into(),
            status_code: 400,
            message: message.into(),
            details: Map::new(),
        }
    }

    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = code.into();
        self
    }

    pub fn with_status(mut self, status_code: u16) -> Self {
        self.status_code = status_code;
        self
    }

    pub fn with_details(mut self, details: Map<String, Value>) -> Self {
        self.details = details;
        self
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(message).with_code("NOT_FOUND").with_status(404)
    }

    pub fn revision_conflict(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("REVISION_CONFLICT")
            .with_status(409)
    }

    pub fn phase_gate_locked(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("PHASE_GATE_LOCKED")
            .with_status(409)
    }

    pub fn scope_lock_violation(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("SCOPE_LOCK_VIOLATION")
            .with_status(423)
    }

    pub fn contract_violation(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("VIEW_CONTRACT_VIOLATION")
            .with_status(422)
    }

    pub fn sandbox_violation(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("SANDBOX_VIOLATION")
            .with_status(403)
    }

    pub fn pii_blocked(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("PII_GUARD_BLOCKED")
            .with_status(422)
    }

    pub fn static_contract(message: impl Into<String>) -> Self {
        Self::new(message)
            .with_code("STATIC_CONTRACT_ERROR")
            .with_status(422)
    }

    pub fn to_payload(&self) -> ErrorPayload {
        ErrorPayload {
            error: true,
            code: self.code.clone(),
            message: self.message.clone(),
            details: self.details.clone(),
        }
    }
}

impl From<std::io::Error> for HarnessError {
    fn from(err: std::io::Error) -> Self {
        Self::new(err.to_string()).with_status(500)
    }
}

impl From<serde_json::Error> for HarnessError {
    fn from(err: serde_json::Error) -> Self {
        Self::new(format!("JSON 解析或序列化失败: {err}"))
    }
}
