import pytest

from sofia_runtime.recovery import EffectState, RecoveryAction, RecoveryAdvisor


def test_unknown_effect_state_never_proposes_retry_or_reassignment():
    proposal = RecoveryAdvisor().advise(
        job_id="job-unknown",
        error="worker process disappeared",
        effect_state=EffectState.UNKNOWN,
        retry_safe=True,
        failed_agent_unavailable=True,
    )
    assert proposal.action is RecoveryAction.RECONCILE_EXTERNAL_STATE
    assert proposal.requires_owner_approval
    assert not proposal.safe_to_execute_automatically


def test_confirmed_effects_resume_only_from_verified_checkpoint():
    advisor = RecoveryAdvisor()
    resumable = advisor.advise(
        job_id="job-checkpoint", error="worker stopped",
        effect_state=EffectState.EFFECTS_CONFIRMED,
        retry_safe=True, checkpoint_available=True,
    )
    review = advisor.advise(
        job_id="job-partial", error="worker stopped",
        effect_state=EffectState.EFFECTS_CONFIRMED,
        retry_safe=True, checkpoint_available=False,
    )
    assert resumable.action is RecoveryAction.RESUME_FROM_CHECKPOINT
    assert review.action is RecoveryAction.REQUIRE_OWNER_REVIEW


def test_safe_transient_failure_can_propose_bounded_retry():
    proposal = RecoveryAdvisor().advise(
        job_id="job-transient",
        error="service temporarily unavailable",
        effect_state=EffectState.NONE_CONFIRMED,
        retry_safe=True,
    )
    assert proposal.action is RecoveryAction.RETRY_SAME_AGENT
    assert proposal.requires_owner_approval


def test_unavailable_agent_can_be_reassigned_only_when_no_effect_and_retry_safe():
    proposal = RecoveryAdvisor().advise(
        job_id="job-reassign",
        error="worker unavailable before execution",
        effect_state=EffectState.NONE_CONFIRMED,
        retry_safe=True,
        failed_agent_unavailable=True,
    )
    assert proposal.action is RecoveryAction.REASSIGN_AGENT
    assert proposal.requires_owner_approval


@pytest.mark.parametrize("error", [
    "permission denied",
    "capability denied",
    "invalid task payload",
    "unsupported operation",
])
def test_permanent_failures_are_not_retried(error):
    proposal = RecoveryAdvisor().advise(
        job_id="job-permanent", error=error,
        effect_state=EffectState.NONE_CONFIRMED, retry_safe=True,
    )
    assert proposal.action is RecoveryAction.DO_NOT_RETRY


def test_unknown_failure_and_non_retry_safe_task_require_review():
    advisor = RecoveryAdvisor()
    unknown = advisor.advise(
        job_id="job-unknown-error", error="unexpected exception",
        effect_state=EffectState.NONE_CONFIRMED, retry_safe=True,
    )
    unsafe = advisor.advise(
        job_id="job-unsafe", error="service temporarily unavailable",
        effect_state=EffectState.NONE_CONFIRMED, retry_safe=False,
    )
    assert unknown.action is RecoveryAction.REQUIRE_OWNER_REVIEW
    assert unsafe.action is RecoveryAction.REQUIRE_OWNER_REVIEW


def test_recovery_advisor_validates_evidence_inputs():
    with pytest.raises(ValueError):
        RecoveryAdvisor().advise(
            job_id="", error="timeout", effect_state=EffectState.UNKNOWN,
            retry_safe=True,
        )
    with pytest.raises(ValueError):
        RecoveryAdvisor().advise(
            job_id="job", error="timeout", effect_state="unknown",
            retry_safe=True,
        )
