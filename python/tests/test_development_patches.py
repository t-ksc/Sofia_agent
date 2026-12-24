from __future__ import annotations

import hashlib

import pytest

from sofia_runtime.development_patches import (
    PatchProposalError,
    PatchProposalValidator,
)


def test_validates_and_normalizes_structured_edits():
    validator = PatchProposalValidator()
    expected = hashlib.sha256(b"old").hexdigest()
    result = validator.validate({
        "edits": [
            {"operation": "create", "path": "src/new.py", "content": "VALUE = 1\n"},
            {"operation": "update", "path": "src/old.py", "expected_sha256": expected,
             "content": "VALUE = 2\n"},
            {"operation": "delete", "path": "src/remove.py", "expected_sha256": expected},
        ],
    })

    assert result["validated"] is True
    assert result["applied"] is False
    assert result["file_count"] == 3
    assert result["edits"][1]["content_sha256"] == hashlib.sha256(
        b"VALUE = 2\n"
    ).hexdigest()


@pytest.mark.parametrize("path", [
    "../escape.py", "/etc/passwd", "src//bad.py", "src/./bad.py",
    r"src\\bad.py", ".git/config", ".ssh/id_rsa",
    ".env.production", "src/private.pem", ".github/workflows/release.yml",
    "secrets/token.py", ".env.production/runtime.json", ".aws/config",
    "pyproject.toml", "railway.json",
])
def test_rejects_unsafe_or_protected_paths(path):
    with pytest.raises(PatchProposalError):
        PatchProposalValidator().validate({
            "edits": [{"operation": "create", "path": path, "content": "x"}],
        })


def test_update_and_delete_require_content_hash_precondition():
    validator = PatchProposalValidator()
    for operation in ("update", "delete"):
        with pytest.raises(PatchProposalError, match="SHA-256"):
            validator.validate({
                "edits": [{"operation": operation, "path": "src/app.py",
                           "content": "x" if operation == "update" else None}],
            })


def test_create_rejects_existing_file_precondition_and_delete_rejects_content():
    validator = PatchProposalValidator()
    with pytest.raises(PatchProposalError, match="Create edits"):
        validator.validate({
            "edits": [{"operation": "create", "path": "src/a.py",
                       "expected_sha256": "0" * 64, "content": "x"}],
        })
    with pytest.raises(PatchProposalError, match="Delete edits"):
        validator.validate({
            "edits": [{"operation": "delete", "path": "src/a.py",
                       "expected_sha256": "0" * 64, "content": "x"}],
        })


def test_rejects_duplicate_paths_and_resource_limit_overruns():
    with pytest.raises(PatchProposalError, match="only once"):
        PatchProposalValidator().validate({"edits": [
            {"operation": "create", "path": "src/a.py", "content": "1"},
            {"operation": "create", "path": "src/a.py", "content": "2"},
        ]})
    with pytest.raises(PatchProposalError, match="file count"):
        PatchProposalValidator(max_files=1).validate({"edits": [
            {"operation": "create", "path": "a.py", "content": "1"},
            {"operation": "create", "path": "b.py", "content": "2"},
        ]})
    with pytest.raises(PatchProposalError, match="size limit"):
        PatchProposalValidator(max_file_bytes=2).validate({"edits": [
            {"operation": "create", "path": "a.py", "content": "long"},
        ]})


def test_rejects_non_text_content_and_unknown_operations():
    validator = PatchProposalValidator()
    with pytest.raises(PatchProposalError, match="NUL"):
        validator.validate({"edits": [
            {"operation": "create", "path": "a.py", "content": chr(0)},
        ]})
    with pytest.raises(PatchProposalError, match="Unsupported"):
        validator.validate({"edits": [
            {"operation": "chmod", "path": "a.py", "content": "x"},
        ]})


def test_rejects_total_content_limit_and_malformed_operation():
    with pytest.raises(PatchProposalError, match="total content"):
        PatchProposalValidator(max_total_bytes=3).validate({"edits": [
            {"operation": "create", "path": "a.py", "content": "12"},
            {"operation": "create", "path": "b.py", "content": "34"},
        ]})
    with pytest.raises(PatchProposalError, match="Unsupported"):
        PatchProposalValidator().validate({"edits": [
            {"operation": [], "path": "a.py", "content": "x"},
        ]})


def test_patch_digest_is_stable_and_content_sensitive():
    validator = PatchProposalValidator()
    first = {"edits": [
        {"operation": "create", "path": "src/new.py", "content": "VALUE = 1\\n"},
    ]}
    reordered_equivalent = {"edits": [
        {"content": "VALUE = 1\\n", "path": "src/new.py", "operation": "create"},
    ]}
    changed = {"edits": [
        {"operation": "create", "path": "src/new.py", "content": "VALUE = 2\\n"},
    ]}
    assert validator.digest(first) == validator.digest(reordered_equivalent)
    assert validator.digest(first) != validator.digest(changed)
