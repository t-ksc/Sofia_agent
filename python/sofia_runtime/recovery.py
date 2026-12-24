"""Deterministic, side-effect-aware recovery advice for Sofia jobs.

This module produces a bounded recovery proposal. It never executes retries,
reassignments, compensating actions, or external effects by itself.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any


class EffectState(str, Enum):
    """What is known about side effects from the failed execution."""

    NONE_CONFIRMED = "none_confirmed"
    EFFECTS_CONFIRMED = "effects_confirmed"
    UNKNOWN = "unknown"


class RecoveryAction(str, Enum):
    """Advisory next steps; callers must enforce owner approval."""

    RETRY_SAME_AGENT = "retry_same_agent"
    REASSIGN_AGENT = "reassign_agent"
    RESUME_FROM_CHECKPOINT = "resume_from_checkpoint"
    RECONCILE_EXTERNAL_STATE = "reconcile_external_state"
    REQUIRE_OWNER_REVIEW = "require_owner_review"
    DO_NOT_RETRY = "do_not_retry"


@dataclass(frozen=True, slots=True)
class RecoveryProposal:
    job_id: str
    action: RecoveryAction
    reason_code: str
    explanation: str
    requires_owner_approval: bool
    safe_to_execute_automatically: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "action": self.action.value,
            "reason_code": self.reason_code,
            "explanation": self.explanation,
            "requires_owner_approval": self.requires_owner_approval,
            "safe_to_execute_automatically": self.safe_to_execute_automatically,
        }


class RecoveryAdvisor:
    """Create conservative recovery proposals from explicit execution evidence."""

    _TRANSIENT_MARKERS = (
        "temporarily unavailable",
        "rate limit",
        "timeout before execution",
        "connection refused before execution",
        "worker unavailable before execution",
    )
    _PERMANENT_MARKERS = (
        "permission denied",
        "capability denied",
        "invalid task",
        "validation error",
        "unsupported operation",
    )

    def advise(
        self,
        *,
        job_id: str,
        error: str,
        effect_state: EffectState,
        retry_safe: bool,
        checkpoint_available: bool = False,
        failed_agent_unavailable: bool = False,
    ) -> RecoveryProposal:
        if not isinstance(job_id, str) or not job_id.strip():
            raise ValueError("job_id is required")
        if not isinstance(error, str) or not error.strip():
            raise ValueError("error is required")
        if not isinstance(effect_state, EffectState):
            raise ValueError("effect_state must be an EffectState")
        if not isinstance(retry_safe, bool) or not isinstance(checkpoint_available, bool):
            raise ValueError("retry and checkpoint flags must be booleans")
        if not isinstance(failed_agent_unavailable, bool):
            raise ValueError("failed_agent_unavailable must be a boolean")

        normalized = error.casefold()
        if effect_state is EffectState.UNKNOWN:
            return RecoveryProposal(
                job_id, RecoveryAction.RECONCILE_EXTERNAL_STATE, "effect_state_unknown",
                "Execution may have produced external effects. Reconcile the target system before any retry or reassignment.",
                True,
            )

        if effect_state is EffectState.EFFECTS_CONFIRMED:
            if checkpoint_available:
                return RecoveryProposal(
                    job_id, RecoveryAction.RESUME_FROM_CHECKPOINT, "effects_and_checkpoint_confirmed",
                    "Effects already occurred. Continue only from a verified checkpoint with idempotency and output validation.",
                    True,
                )
            return RecoveryProposal(
                job_id, RecoveryAction.REQUIRE_OWNER_REVIEW, "effects_confirmed_without_checkpoint",
                "Effects already occurred and no verified checkpoint is available. Review the partial result and choose a compensating or continuation plan.",
                True,
            )

        if any(marker in normalized for marker in self._PERMANENT_MARKERS):
            return RecoveryProposal(
                job_id, RecoveryAction.DO_NOT_RETRY, "non_transient_failure",
                "The failure indicates a task, validation, or authorization problem. Fix the cause rather than repeating the same execution.",
                True,
            )

        transient = any(marker in normalized for marker in self._TRANSIENT_MARKERS)
        if not retry_safe:
            return RecoveryProposal(
                job_id, RecoveryAction.REQUIRE_OWNER_REVIEW, "retry_not_declared_safe",
                "No side effect is confirmed, but this task was not declared retry-safe. Review its operation semantics before replay.",
                True,
            )

        if failed_agent_unavailable:
            return RecoveryProposal(
                job_id, RecoveryAction.REASSIGN_AGENT, "agent_unavailable_no_effect",
                "No side effect is confirmed and the assigned agent is unavailable. Select another agent with equivalent delegated capabilities.",
                True,
            )

        if transient:
            return RecoveryProposal(
                job_id, RecoveryAction.RETRY_SAME_AGENT, "transient_failure_no_effect",
                "A transient pre-execution failure was reported and no side effect is confirmed. Retry only under the job's existing bounded attempt policy.",
                True,
            )

        return RecoveryProposal(
            job_id, RecoveryAction.REQUIRE_OWNER_REVIEW, "failure_not_classified",
            "The failure is not confidently classified. Inspect logs and execution evidence before choosing a recovery action.",
            True,
        )
