from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from sofia_runtime.development_patch_applier import (
    IsolatedPatchApplier,
    IsolatedPatchApplyError,
)
from sofia_runtime.development_patches import PatchProposalValidator


def test_applies_create_update_delete_only_in_disposable_copy(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "keep.py").write_text("VALUE = 1\n", encoding="utf-8")
    (source / "remove.py").write_text("REMOVE = True\n", encoding="utf-8")
    expected = hashlib.sha256(b"VALUE = 1\n").hexdigest()
    expected_remove = hashlib.sha256(b"REMOVE = True\n").hexdigest()
    applier = IsolatedPatchApplier()
    result = applier.apply(source, {"edits": [
        {"operation": "update", "path": "keep.py", "expected_sha256": expected,
         "content": "VALUE = 2\n"},
        {"operation": "create", "path": "new.py", "content": "NEW = True\n"},
        {"operation": "delete", "path": "remove.py", "expected_sha256": expected_remove},
    ]}, workspace_parent=tmp_path)

    workspace = Path(result["workspace"])
    assert result["applied"] is True
    assert result["source_modified"] is False
    assert (workspace / "keep.py").read_text(encoding="utf-8") == "VALUE = 2\n"
    assert (workspace / "new.py").read_text(encoding="utf-8") == "NEW = True\n"
    assert not (workspace / "remove.py").exists()
    assert (source / "keep.py").read_text(encoding="utf-8") == "VALUE = 1\n"
    assert (source / "remove.py").exists()
    assert "--- a/keep.py" in result["diff"]
    applier.cleanup(result)
    assert not workspace.exists()


def test_rejects_stale_hash_and_cleans_failed_workspace(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "app.py").write_text("old\n", encoding="utf-8")
    applier = IsolatedPatchApplier()
    with pytest.raises(IsolatedPatchApplyError, match="Stale file hash"):
        applier.apply(source, {"edits": [
            {"operation": "update", "path": "app.py", "expected_sha256": "0" * 64,
             "content": "new\n"},
        ]}, workspace_parent=tmp_path)
    assert (source / "app.py").read_text(encoding="utf-8") == "old\n"
    assert not list(tmp_path.glob("sofia-patch-*"))


def test_rejects_create_overwrite_and_symlink_target(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "exists.py").write_text("x", encoding="utf-8")
    (source / "real.py").write_text("safe", encoding="utf-8")
    (source / "link.py").symlink_to(source / "real.py")
    applier = IsolatedPatchApplier()

    with pytest.raises(IsolatedPatchApplyError, match="already exists"):
        applier.apply(source, {"edits": [
            {"operation": "create", "path": "exists.py", "content": "y"},
        ]}, workspace_parent=tmp_path)

    # Symlinks are omitted from the snapshot, so an update cannot resolve to one.
    with pytest.raises(IsolatedPatchApplyError, match="existing regular file"):
        applier.apply(source, {"edits": [
            {"operation": "update", "path": "link.py",
             "expected_sha256": hashlib.sha256(b"safe").hexdigest(), "content": "changed"},
        ]}, workspace_parent=tmp_path)


def test_rejects_workspace_parent_inside_source(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    nested = source / "tmp"
    nested.mkdir()
    with pytest.raises(IsolatedPatchApplyError, match="inside source"):
        IsolatedPatchApplier().apply(
            source,
            {"edits": [{"operation": "create", "path": "new.py", "content": "x"}]},
            workspace_parent=nested,
        )


def test_enforces_source_snapshot_and_diff_limits(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "large.py").write_text("x" * 20, encoding="utf-8")
    with pytest.raises(IsolatedPatchApplyError, match="snapshot"):
        IsolatedPatchApplier(max_source_bytes=5).apply(
            source, {"edits": [{"operation": "create", "path": "new.py", "content": "x"}]},
            workspace_parent=tmp_path,
        )

    small_source = tmp_path / "small"
    small_source.mkdir()
    with pytest.raises(IsolatedPatchApplyError, match="diff"):
        IsolatedPatchApplier(max_diff_bytes=1).apply(
            small_source,
            {"edits": [{"operation": "create", "path": "new.py", "content": "long content"}]},
            workspace_parent=tmp_path,
        )
    assert not list(tmp_path.glob("sofia-patch-*"))


def test_snapshot_excludes_secret_files(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "safe.py").write_text("SAFE = True\n", encoding="utf-8")
    (source / ".env.production").write_text("TOKEN=secret\n", encoding="utf-8")
    (source / "credentials.json").write_text("{}\n", encoding="utf-8")
    (source / "private.pem").write_text("PRIVATE KEY\n", encoding="utf-8")
    secret_dir = source / ".env.production"
    secret_dir.mkdir()
    (secret_dir / "runtime.json").write_text('{"token":"secret"}', encoding="utf-8")
    result = IsolatedPatchApplier().apply(
        source, {"edits": [{"operation": "create", "path": "added.py", "content": "x"}]},
        workspace_parent=tmp_path,
    )
    workspace = Path(result["workspace"])
    assert (workspace / "safe.py").exists()
    assert not (workspace / ".env.production").exists()
    assert not (workspace / "credentials.json").exists()
    assert not (workspace / "private.pem").exists()
    assert not (workspace / ".env.production").exists()
    IsolatedPatchApplier.cleanup(result)


def test_apply_approved_verifies_owner_and_cleans_workspace(tmp_path):
    import asyncio

    source = tmp_path / "source-approved"
    source.mkdir()
    (source / "app.py").write_text("before\\n", encoding="utf-8")
    expected = hashlib.sha256(b"before\\n").hexdigest()
    observed = {}

    async def verify(owner_id, task_id, approved_by):
        observed["approval"] = (owner_id, task_id, approved_by)
        return owner_id == "owner-1" and task_id == "task-1" and approved_by == "owner-1"

    async def validate(workspace):
        observed["workspace_exists_during_validation"] = workspace.is_dir()
        observed["patched_content"] = (workspace / "app.py").read_text(encoding="utf-8")
        return {"passed": True, "commands": [{"return_code": 0}]}

    result = asyncio.run(IsolatedPatchApplier().apply_approved(
        source,
        {"edits": [{"operation": "update", "path": "app.py",
                    "expected_sha256": expected, "content": "after\\n"}]},
        owner_id="owner-1", task_id="task-1", approved_by="owner-1",
        approval_verifier=verify, validation_runner=validate, workspace_parent=tmp_path,
    ))
    assert result["approval_verified"] is True
    assert result["passed"] is True
    assert result["persisted"] is False
    assert result["source_modified"] is False
    assert observed["patched_content"] == "after\\n"
    assert observed["workspace_exists_during_validation"] is True
    assert (source / "app.py").read_text(encoding="utf-8") == "before\\n"
    assert not list(tmp_path.glob("sofia-patch-*"))


def test_apply_approved_rejects_missing_owner_approval(tmp_path):
    import asyncio

    source = tmp_path / "source-no-approval"
    source.mkdir()
    with pytest.raises(IsolatedPatchApplyError, match="approval"):
        asyncio.run(IsolatedPatchApplier().apply_approved(
            source,
            {"edits": [{"operation": "create", "path": "new.py", "content": "x"}]},
            owner_id="owner-1", task_id="task-1", approved_by="other",
            approval_verifier=lambda *_: False,
            validation_runner=lambda _workspace: {"passed": True},
            workspace_parent=tmp_path,
        ))
    assert not list(tmp_path.glob("sofia-patch-*"))


def test_apply_approved_cleans_workspace_when_validation_fails(tmp_path):
    import asyncio

    source = tmp_path / "source-validation-failure"
    source.mkdir()

    def fail_validation(_workspace):
        raise RuntimeError("validation unavailable")

    with pytest.raises(RuntimeError, match="validation unavailable"):
        asyncio.run(IsolatedPatchApplier().apply_approved(
            source,
            {"edits": [{"operation": "create", "path": "new.py", "content": "x"}]},
            owner_id="owner-1", task_id="task-2", approved_by="owner-1",
            approval_verifier=lambda *_: True,
            validation_runner=fail_validation,
            workspace_parent=tmp_path,
        ))
    assert not list(tmp_path.glob("sofia-patch-*"))
    assert not (source / "new.py").exists()


@pytest.mark.asyncio
async def test_apply_from_ledger_uses_owner_approval_and_workspace_validator(tmp_path):
    from sofia_runtime.development import DevelopmentTaskStore

    source = tmp_path / "ledger-source"
    source.mkdir()
    (source / "module.py").write_text("VALUE = 1\\n", encoding="utf-8")
    store = DevelopmentTaskStore(str(tmp_path / "ledger.sqlite3"))
    expected = hashlib.sha256(b"VALUE = 1\\n").hexdigest()
    artifact = {"edits": [{
        "operation": "update", "path": "module.py",
        "expected_sha256": expected, "content": "VALUE = 2\\n",
    }]}
    artifact_digest = PatchProposalValidator().digest(artifact)
    task = await store.propose(
        owner_id="owner-1",
        source="patch-proposal",
        title="Update module",
        description="Apply a structured patch in a disposable copy.",
    )
    await store.bind_patch_proposal(
        task["id"], owner_id="owner-1", artifact_sha256=artifact_digest,
    )
    await store.approve(task["id"], owner_id="owner-1", approved_by="owner-1")
    observed = {}

    class ValidationExecutor:
        async def validate_workspace(self, workspace, *, task_id, timeout_seconds):
            observed["task_id"] = task_id
            observed["content"] = (workspace / "module.py").read_text(encoding="utf-8")
            observed["timeout"] = timeout_seconds
            return {"passed": True, "network": "disabled"}

    result = await IsolatedPatchApplier().apply_from_ledger(
        source,
        artifact,
        task_store=store,
        validation_executor=ValidationExecutor(),
        owner_id="owner-1",
        task_id=task["id"],
        approved_by="owner-1",
        workspace_parent=tmp_path,
    )
    assert result["approval_verified"] is True
    assert result["passed"] is True
    assert result["persisted"] is False
    assert observed["task_id"] == task["id"]
    assert observed["content"] == "VALUE = 2\\n"
    assert (source / "module.py").read_text(encoding="utf-8") == "VALUE = 1\\n"
    assert not list(tmp_path.glob("sofia-patch-*"))


@pytest.mark.asyncio
async def test_apply_from_ledger_rejects_unapproved_task(tmp_path):
    from sofia_runtime.development import DevelopmentTaskStore

    source = tmp_path / "ledger-source-unapproved"
    source.mkdir()
    store = DevelopmentTaskStore(str(tmp_path / "ledger.sqlite3"))
    task = await store.propose(
        owner_id="owner-1",
        source="patch-proposal",
        title="Unapproved patch",
        description="Must not be applied.",
    )

    class NeverRunValidator:
        async def validate_workspace(self, *_args, **_kwargs):
            raise AssertionError("Validation must not run without approval")

    with pytest.raises(IsolatedPatchApplyError, match="approval"):
        await IsolatedPatchApplier().apply_from_ledger(
            source,
            {"edits": [{"operation": "create", "path": "new.py", "content": "x"}]},
            task_store=store,
            validation_executor=NeverRunValidator(),
            owner_id="owner-1",
            task_id=task["id"],
            approved_by="owner-1",
            workspace_parent=tmp_path,
        )
    assert not list(tmp_path.glob("sofia-patch-*"))


@pytest.mark.asyncio
async def test_apply_from_ledger_rejects_artifact_changed_after_approval(tmp_path):
    from sofia_runtime.development import DevelopmentTaskStore

    source = tmp_path / "ledger-source-tampered"
    source.mkdir()
    store = DevelopmentTaskStore(str(tmp_path / "ledger-tampered.sqlite3"))
    artifact = {"edits": [
        {"operation": "create", "path": "safe.py", "content": "VALUE = 1"},
    ]}
    digest = PatchProposalValidator().digest(artifact)
    task = await store.propose(
        owner_id="owner-1",
        source="patch-proposal",
        title="Approved patch",
        description="Exact artifact is approved.",
    )
    await store.bind_patch_proposal(
        task["id"], owner_id="owner-1", artifact_sha256=digest,
    )
    await store.approve(task["id"], owner_id="owner-1", approved_by="owner-1")
    tampered = {"edits": [
        {"operation": "create", "path": "safe.py", "content": "VALUE = 999"},
    ]}

    class NeverRunValidator:
        async def validate_workspace(self, *_args, **_kwargs):
            raise AssertionError("Validation must not run for a changed artifact")

    with pytest.raises(IsolatedPatchApplyError, match="approval"):
        await IsolatedPatchApplier().apply_from_ledger(
            source,
            tampered,
            task_store=store,
            validation_executor=NeverRunValidator(),
            owner_id="owner-1",
            task_id=task["id"],
            approved_by="owner-1",
            workspace_parent=tmp_path,
        )
    assert not list(tmp_path.glob("sofia-patch-*"))
