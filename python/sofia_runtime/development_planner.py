"""Deterministic planning layer between repository inventory and the task ledger."""
from __future__ import annotations

import hashlib
from typing import Any


class RepositoryDevelopmentPlanner:
    """Convert scanner signals into bounded, deduplicated, approval-gated work plans.

    This component is intentionally deterministic: it does not call an LLM, execute code,
    or mutate the repository. A later reasoning layer can enrich these candidates while
    preserving the same approval and idempotency boundary.
    """

    def plan(
        self, inventory: dict[str, Any], *, max_proposals: int = 25
    ) -> dict[str, Any]:
        if not 1 <= max_proposals <= 50:
            raise ValueError("max_proposals must be between 1 and 50")

        candidates: list[dict[str, Any]] = [
            {"kind": "marker", **finding} for finding in inventory.get("findings", [])
        ]
        if inventory.get("source_files", 0) > 0 and inventory.get("test_files", 0) == 0:
            candidates.append({
                "kind": "test-coverage",
                "summary": (
                    "No conventional automated test files were detected in the bounded scan."
                ),
            })

        plans: list[dict[str, Any]] = []
        for candidate in candidates[:max_proposals]:
            if candidate["kind"] == "test-coverage":
                fingerprint = hashlib.sha256(
                    f"{inventory['root_name']}:no-test-files-detected".encode("utf-8")
                ).hexdigest()
                plans.append({
                    "source": "repository-intelligence",
                    "title": "Assess automated test coverage",
                    "description": (
                        "The repository scan found source files but no conventional test files. "
                        "Verify the project's test conventions, identify critical untested paths, "
                        "and propose focused regression tests. This is a heuristic, not proof that "
                        "the project has no tests."
                    ),
                    "risk": "medium",
                    "idempotency_key": f"repo-test-coverage:{fingerprint}",
                })
                continue

            kind = str(candidate["kind"]).upper()
            relative_path = str(candidate["path"])
            line_number = int(candidate["line"])
            summary = str(candidate.get("summary", ""))[:240]
            fingerprint = hashlib.sha256(
                f"{inventory['root_name']}:{relative_path}:{line_number}:{kind}:{summary}".encode(
                    "utf-8"
                )
            ).hexdigest()
            plans.append({
                "source": "repository-intelligence",
                "title": f"Review {kind} in {relative_path}:{line_number}",
                "description": (
                    f"Repository marker {kind} at {relative_path}:{line_number}. "
                    f"Context: {summary or 'No additional context.'} "
                    "Inspect the surrounding code, propose a minimal change, and add regression tests."
                ),
                "risk": "high" if kind == "HACK" else "medium",
                "idempotency_key": f"repo-marker:{fingerprint}",
            })

        return {
            "plans": plans,
            "truncated": bool(inventory.get("truncated")) or len(candidates) > max_proposals,
            "candidate_count": len(candidates),
        }
