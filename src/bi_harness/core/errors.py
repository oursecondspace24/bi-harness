"""Structured exception hierarchy for BI Harness Studio."""

from __future__ import annotations

from typing import Any


class HarnessError(Exception):
    """Base error with machine-readable code and optional details."""

    code: str = "HARNESS_ERROR"
    status_code: int = 400

    def __init__(self, message: str, *, code: str | None = None, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        if code:
            self.code = code
        self.details: dict[str, Any] = details or {}

    def to_dict(self) -> dict[str, Any]:
        return {
            "error": True,
            "code": self.code,
            "message": str(self),
            "details": self.details,
        }


class NotFoundError(HarnessError):
    code = "NOT_FOUND"
    status_code = 404


class PhaseGateLockedError(HarnessError):
    code = "PHASE_GATE_LOCKED"
    status_code = 409


class ScopeLockViolationError(HarnessError):
    code = "SCOPE_LOCK_VIOLATION"
    status_code = 423


class ContractViolationError(HarnessError):
    code = "VIEW_CONTRACT_VIOLATION"
    status_code = 422


class StaticContractError(HarnessError):
    code = "STATIC_CONTRACT_VIOLATION"
    status_code = 422


class SandboxViolationError(HarnessError):
    code = "SANDBOX_VIOLATION"
    status_code = 403


class PIIGuardError(HarnessError):
    code = "PII_GUARD_BLOCKED"
    status_code = 422


class SizeCircuitBreakerError(HarnessError):
    code = "EXPORT_SIZE_EXCEEDED"
    status_code = 422
