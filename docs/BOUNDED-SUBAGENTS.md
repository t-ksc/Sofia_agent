# Bounded subagent coordinator

BoundedSubagentCoordinator is an additive orchestration primitive for running independent specialist tasks with bounded concurrency, isolated JSON-cloned context, per-task timeout, parent cancellation propagation, and ordered results.

The runtime factory is called once per child task. The host must use it to create a fresh runtime and enforce a least-privilege tool allowlist for that child. The coordinator does not grant or expand permissions.

This primitive is not automatically wired into SofiaBrain's existing single-subagent repair flow. Integrating it into planning requires a separate change to task decomposition, budgets, and parent verification. Do not treat a batch of child outputs as trusted; validate them through Brain and the existing Tool Gateway before applying side effects.

Defaults: at most 3 concurrent children, 12 tasks per batch, 256 queued + running tasks across all concurrent batches, 60-second per-task timeout, and 32 KiB of JSON context per child. The shared outstanding-task admission limit prevents callers from bypassing resource limits by opening many batches concurrently. Timed-out or cancelled tasks retain their concurrency slot until the underlying runtime actually settles, even if it ignores AbortSignal.


Operator-configurable ceilings: concurrency may be raised up to 64 active children per coordinator and a batch may contain up to 4096 tasks. These are finite resource-protection ceilings, not fixed army sizes; tenant quotas, provider limits, token budgets, and the army's own concurrency policy must still be enforced by the host. The coordinator primitive remains separate from production Army execution until explicitly wired into Brain and the durable job runtime.
