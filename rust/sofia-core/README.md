# Sofia Rust Core (experimental)

This crate is an **additive, isolated foundation** for Sofia Agent. It leaves the
existing TypeScript/Python implementation and its deployment path untouched.

## Current scope

- Deterministic validation of agent execution requests.
- Bounded step count, timeout, objective size, and JSON argument payload.
- Tool-name syntax checks and allowlist enforcement.
- Bounded JSON stdin/stdout CLI commands for validation, authorization, source analysis, and memory search.
- TypeScript subprocess bridge with time, input/output, and cancellation limits.

## Memory retrieval module (experimental)

`src/memory.rs` provides an in-process bounded lexical index with upsert/remove,
IDF-weighted search, deterministic tie-breaking, and query/input limits. It uses
caller-provided records only; it is not durable storage or semantic embedding
search. Sofia's existing TypeScript Project Memory can optionally send its
filtered records to the `memory-search` command for ranking; TypeScript remains
the persistent source of truth and falls back to its own search if Rust is
unavailable. Unit tests cover retrieval,
replacement, deletion, stable ordering, tag search, and invalid bounds.

## Code analysis module (experimental)

`src/code_analysis.rs` scans source text for review signals including unsafe
blocks, panic-prone calls, unfinished TODO/FIXME markers, and eval-like calls.
The output includes rule IDs, severity, and line numbers. This is deliberately
heuristic—not an AST/compiler analysis and not a security guarantee. It may produce
false positives from comments/strings and miss obfuscated or indirect behavior.
Source and line sizes and diagnostic count are bounded.

## Tool authorization gateway (experimental)

`src/tool_gateway.rs` implements a capability-based authorization gate for
handoff to Sofia's existing executor. It checks tool registration, enabled state,
granted capabilities, explicit approval requirements, identifier syntax, and
serialized argument size. It returns a structured allow/deny decision and never
executes the tool itself. The caller must enforce the decision and retain the
existing audit and policy controls.

## Explicit non-goals (initial milestone)

- Does not run tools or shell commands.
- Does not execute tools or replace the TypeScript Brain, persistent memory store, browser, or Railway runtime.
- Does not replace any existing TypeScript module.
- Validation and heuristic analysis are not a sandbox or proof of safety.

## Build and test

From this directory:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo run --quiet -- validate < request.json
cargo run --quiet -- authorize < authorization.json
cargo run --quiet -- analyze < source.json
cargo run --quiet -- memory-search < memory-search.json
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

The default `validate` command preserves the original JSON request contract and
returns a `ValidationReport`. The `authorize` command accepts an object with
`call`, `policies`, and `context`; the `analyze` command accepts
`{"source":"..."}`. All commands read bounded JSON from stdin and emit JSON to
stdout. Denied/invalid requests return a non-zero exit code. The caller must still
enforce Sofia's existing authorization, tool gateway, and execution policies.

The TypeScript bridge is used only for opt-in advisory review and optional memory
ranking. Rust does not execute tools, and the established TypeScript runtime and
persistent memory store remain authoritative.
