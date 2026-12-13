# Rust Core bridge

Sofia's existing TypeScript runtime remains the orchestrator. The Rust Core is an
optional, isolated subprocess used for deterministic validation, capability
authorization decisions, and bounded source review. It does not execute tools.

## Build the executable

From the repository root, with a stable Rust toolchain installed:

```sh
cargo build --release --manifest-path rust/sofia-core/Cargo.toml
```

The default bridge path is
`rust/sofia-core/target/release/sofia-core` (or `sofia-core.exe` on Windows).
Set `binaryPath` to an absolute path when packaging the binary elsewhere.

## TypeScript API

```ts
import { createRustCoreBridge } from "./rust-core/index.js";

const rustCore = createRustCoreBridge({
  timeoutMs: 5_000,
  maxInputBytes: 1_048_576,
  maxOutputBytes: 1_048_576,
});

// Each operation returns { command, result, exitCode }.
const validation = await rustCore.validate(request, abortSignal);
const authorization = await rustCore.authorize(policyRequest, abortSignal);
const analysis = await rustCore.analyze(sourceText, abortSignal);
```

The adapter starts a fixed executable with a fixed command argument, never uses a
shell, sends one JSON document on stdin, enforces time/output bounds, supports
AbortSignal, and parses one JSON response. A non-zero exit code is preserved in
the response because validation failures and authorization denials are expected
structured outcomes; callers must inspect both the report and exitCode.

## Integration boundary

This bridge is an explicit opt-in API. It is not wired into Brain's production
ToolGateway or memory provider yet. Until a caller deliberately supplies the
bridge and handles its structured result, Sofia's existing TypeScript execution
path is unchanged. Keep existing TypeScript authorization and approval checks
authoritative; Rust output is an additional policy signal, not a bypass.

The Rust memory index is currently in-process and not durable. Do not treat it
as a replacement for the existing persistent project-memory store.
