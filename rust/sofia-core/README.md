# Sofia Rust Core (experimental)

This crate is an **additive, isolated foundation** for Sofia Agent. It leaves the
existing TypeScript/Python implementation and its deployment path untouched.

## Current scope

- Deterministic validation of agent execution requests.
- Bounded step count, timeout, objective size, and JSON argument payload.
- Tool-name syntax checks and allowlist enforcement.
- JSON stdin/stdout CLI contract, suitable for a future TypeScript subprocess bridge.

## Memory retrieval module (experimental)

`src/memory.rs` provides an in-process bounded lexical index with upsert/remove,
IDF-weighted search, deterministic tie-breaking, and query/input limits. It uses
caller-provided records only; it is not durable storage, semantic embedding search,
or connected to Sofia's existing memory provider yet. Unit tests cover retrieval,
replacement, deletion, stable ordering, tag search, and invalid bounds.

## Explicit non-goals (initial milestone)

- Does not run tools or shell commands.
- Does not connect to Sofia Brain, Memory, browser, or Railway.
- Does not replace any existing TypeScript module.
- Validation is not a sandbox and is not a guarantee that an allowlisted tool is safe.

## Build and test

From this directory:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo run --quiet < request.json
```

## Request shape

```json
{
  "task_id": "run-001",
  "objective": "Summarize a document",
  "max_steps": 3,
  "timeout_ms": 30000,
  "allowed_tools": ["file.read", "text.summarize"],
  "steps": [
    {"tool": "file.read", "arguments": {"path": "workspace/report.txt"}},
    {"tool": "text.summarize", "arguments": {"style": "brief"}}
  ]
}
```

The response is a JSON `ValidationReport`. Non-valid requests return a non-zero
process exit code. The caller must still enforce Sofia's existing authorization,
tool gateway, and execution policies.
