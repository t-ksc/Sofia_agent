# Rattle workstream for Sofia Universal Agent Army

Status: experimental source/specification workstream; not a production dependency.

Rattle is the Rust-like, dependently typed language published by Anthropic. Its contracts and proofs are written in AnTT. The upstream project currently describes itself as a research preview, not maintained/not accepting contributions, not security-audited, x86-64 Linux only, and incomplete in language and standard-library coverage.

## Integration boundary

- Rust remains the production runtime and fail-closed enforcement layer.
- Rattle is developed in an isolated x86-64 Linux environment.
- Rattle source must not be described as verified until the upstream compiler and AnTT checker complete successfully for the exact commit and target.
- Rattle proof results are evidence about stated contracts under stated assumptions; they do not prove external services, database behavior, model outputs, or the whole distributed platform.
- Do not expose a Rattle executable or proof worker to untrusted source code in production.

## Planned proof targets

1. Stable identity and non-empty identifiers.
2. Commander membership.
3. Tenant-consistent parent/child army relationships.
4. Acyclic army hierarchy.
5. Valid state transitions for tasks.
6. Monotonic budget accounting and concurrency bounds.

## Toolchain gate

Before adding a Rattle CI job, pin an upstream commit and document reproducible setup. The upstream bootstrap currently has substantial x86-64 Linux build prerequisites and long build times. Do not make ordinary application CI depend on a multi-hour research toolchain bootstrap. A dedicated, pinned, isolated proof workflow can be added after reproducibility is demonstrated.

Upstream: https://github.com/anthropics/rattle
