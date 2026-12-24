# Advanced Cryptographic Security Architecture

Status: Phase 1 foundation; integration into every persistence/transport boundary is staged, not yet complete.

## Design goals

Extend the existing Sofia Agent repository. Keep the current TypeScript API, Python runtime, Brain, Memory, ToolGateway, Browser, Desktop, messaging adapters, and Agent Army. Python owns orchestration, authorization policy, key lifecycle metadata, and integration adapters. Rust owns cryptographic primitives through the existing `sofia-core` PyO3 extension.

## Cryptographic baseline

- Authenticated encryption: IETF ChaCha20-Poly1305 (RFC 8439), 256-bit keys, 96-bit nonces, 128-bit tags.
- Key derivation: HKDF-SHA-256 (RFC 5869), with explicit domain-separated purpose strings.
- Message integrity/authentication: HMAC-SHA-256 (RFC 2104); use Ed25519 signatures for independently verifiable identities in a later phase.
- Randomness: operating-system CSPRNG via Rust `getrandom`.
- Hashing: SHA-256 for identifiers/checksums only; never treat a bare hash as authentication.
- Post-quantum readiness: define a versioned crypto-suite/envelope boundary now. Add standardized ML-KEM-768 (FIPS 203) key establishment and ML-DSA-65 (FIPS 204) signatures only after a reviewed, maintained implementation and interoperability tests are selected. Do not invent algorithms or claim the current suite is post-quantum.

## Envelope format

Every encrypted record stores `version`, `algorithm`, `key_id`, `nonce`, and `ciphertext` (base64url). The application must bind tenant/principal, record type, and schema version into the purpose/AAD string. AAD is authenticated but not encrypted. Never reuse a nonce with the same key. The Rust API generates a fresh 96-bit nonce for each encryption.

## Key management and rotation

- Generate independent 256-bit data-encryption keys with the OS CSPRNG.
- Keep master/wrapping keys in Railway Variables or a dedicated KMS/secret manager; never commit them, log them, or place them in user-controlled config.
- Derive purpose-specific keys with HKDF and unique salts; do not reuse provider API keys, capability secrets, or audit secrets as encryption keys.
- Store only key IDs with encrypted records. Maintain old keys as decrypt-only during rotation; make the new key active for writes; re-encrypt records in a controlled migration before retiring old keys.
- Back up key material separately from ciphertext. Loss of keys means data loss; compromised keys require rotation and incident response.
- Python immutable bytes and some native cipher internals cannot guarantee complete zeroization; minimize key lifetime and use a KMS/HSM boundary for high-assurance deployments.

## Platform integration map

| Boundary | Protection target | Required integration |
|---|---|---|
| API | bearer credentials, sessions, request context | TLS, hashed/token-vault credentials, owner-bound scopes |
| Brain | checkpoints, plans, traces | encrypt persisted sensitive fields; authenticate owner/run in AAD |
| Memory | project/user/agent memories | per-owner or per-tenant keys; encrypt at rest |
| Agent Army | inter-agent messages and identity | authenticated envelopes, sender/recipient binding, replay protection |
| Tools | tool credentials and execution evidence | secret references, signed audit records, no secret-bearing logs |
| Browser | cookies, profiles, session state | per-profile encryption, strict owner binding |
| Desktop | pairing tokens, device credentials, command queue | envelope encryption, request signatures, replay defense |
| Messaging | Discord/Telegram tokens and private reports | secret manager, owner-scoped routing, TLS |
| Jobs/Events | durable events, queues, snapshots | authenticated encryption plus idempotency/replay checks |
| Backups | database/state snapshots | envelope encryption and independent key custody |

## Operational invariants

1. Authentication and authorization remain separate from encryption.
2. Unknown tools remain privileged by default; cryptography never bypasses ToolGateway, approvals, or execution policy.
3. Fail closed on authentication-tag failure, unknown key ID, unsupported envelope version, or missing Rust native core.
4. Never silently fall back to plaintext or weaker crypto.
5. Never log plaintext secrets, keys, nonces alongside key material, or decrypted payloads.
6. Key rotation must support decrypt-old/write-new and be observable/auditable.
7. TLS remains mandatory for network transport; application-level encryption does not replace TLS.
8. Tenant/principal identifiers must be verified by the server, never trusted solely from client-supplied AAD.

## Current implementation in Phase 1

- Rust native core: OS CSPRNG, ChaCha20-Poly1305 AEAD, HKDF-SHA-256, HMAC-SHA-256, SHA-256, and PyO3 exports.
- Python facade: versioned encrypted envelopes, purpose-bound AAD, key IDs, key-ring rotation semantics, and constant-time HMAC verification.
- Tests: tampering, wrong key/context, rotation compatibility, and native primitive round trips.
- Encrypted blob storage: owner- and namespace-bound records, hashed filesystem identifiers, atomic private-file writes, authenticated reads, and key-ring rotation support.
- Encrypted user-memory adapter: drop-in implementation of the existing memory-store interface; legacy plaintext files trigger an explicit migration error rather than being silently hidden or overwritten.
- Brain durable checkpoints: opt-in AES-256-GCM file encryption with checkpoint/namespace/key-ID AAD binding, private file permissions, key-ring decrypt-old/write-new rotation, strict UUID record IDs, and explicit rejection of legacy plaintext checkpoints when encryption is enabled.
- Persistent security audit sink: encrypted per-event AES-256-GCM records, namespace/event/key-ID AAD binding, redaction before encryption, atomic no-overwrite writes, private permissions, and multi-key decrypt-old/write-new rotation.
- Agent-to-agent message identity: HMAC-SHA-256 signed envelopes bound to sender, audience, message ID, payload, and validity interval; verification uses constant-time comparison and a bounded replay guard that fails closed at capacity.
- Python SQLite jobs: opt-in ChaCha20-Poly1305 encryption for task, payload, result, and error details; purpose binding includes job ID and principal ID; encrypted rows fail closed without the matching keyring.
- Python Brain run events: opt-in ChaCha20-Poly1305 encryption for event payloads; purpose binding includes run ID, principal ID, and sequence; existing redaction and owner-scoped queries remain in place.
- SQLite file hardening: database files are created/restricted to owner-only permissions on POSIX, newly created parent directories use mode 0700, and SQLite WAL/SHM sidecars are tightened without changing permissions on pre-existing parent directories.
- Tests: storage plaintext absence, owner/namespace isolation, tampering, rotation, and legacy-memory migration guard.

## Remaining phases

- Phase 2 (in progress): encrypted blob storage, opt-in encrypted user memory, encrypted Brain checkpoints, encrypted Python job/event payloads, and encrypted audit persistence are implemented as opt-in adapters. Remaining integrations: Browser profiles, Desktop pairing/device vault, TypeScript run/job snapshots, production key-provider interfaces, and reviewed plaintext-to-encrypted migration tooling.
- Phase 3: integrate TypeScript API and Agent Army message signing with interoperable envelope contracts, identity binding, and distributed replay protection.
- Phase 4: production KMS/secret-manager adapter, key rotation jobs, encrypted backups, incident response and restore drills.
- Phase 5: evaluate and adopt FIPS 203 ML-KEM / FIPS 204 ML-DSA implementations; interoperability, downgrade prevention, hybrid key establishment, and crypto agility testing.

## Build and test

```bash
cargo test --manifest-path rust/sofia_core/Cargo.toml
maturin develop --manifest-path rust/sofia_core/Cargo.toml --features python
pytest python/tests
npm run typecheck
npm test
npm run build
```

This phase adds primitives and a facade. It does not claim that every existing store or transport is encrypted until the relevant adapters in Phases 2–4 are implemented and verified.


## TypeScript Brain checkpoint encryption

Set `SOFIA_CHECKPOINT_KEYRING` to a JSON object mapping key IDs to canonical base64-encoded 32-byte keys, and `SOFIA_CHECKPOINT_ACTIVE_KEY_ID` to the key ID used for new checkpoints. Keep this JSON in Railway secret variables or an external secret manager; never commit it.

Example shape (placeholder only; do not use this value as a real key):

```json
{"checkpoint-2026-01":"<base64-encoded-32-byte-secret>","checkpoint-2026-02":"<base64-encoded-32-byte-secret>"}
```

During rotation, retain old key IDs in the keyring and switch the active ID to the new key. Reads select the key ID stored in each envelope. When encryption is enabled, legacy plaintext checkpoint files are rejected explicitly; perform a reviewed migration or clear disposable checkpoint state before enabling it. When the keyring is not configured, the existing legacy storage mode remains active for backward compatibility.


## Encrypted audit persistence

Use `EncryptedFileSecurityAuditSink` with a namespace and a keyring whose entries are 32-byte keys. The active key is used for new events; previous key IDs must remain available to read historical records. Audit records are redacted before encryption and stored as individually authenticated AES-256-GCM envelopes with private directory/file permissions. Duplicate event IDs are rejected. This sink is additive and must be explicitly composed with the existing `SecurityAuditSink`; it is not automatically enabled by this PR.

## Agent message identity

`signAgentMessage` and `verifyAgentMessage` provide an HMAC-authenticated envelope for agent-to-agent messages. Provision each agent's key through a trusted secret manager; do not embed shared secrets in agent definitions or user-supplied task data. Verification binds sender, audience, payload, message ID, and timestamps, and rejects expired, wrong-audience, tampered, or replayed messages. The included replay guard is bounded and in-memory; production multi-process deployments must replace it with a shared durable atomic replay store before relying on replay protection across workers. These helpers do not grant tool permissions: the existing Brain Tool Gateway and authorization policy remain mandatory.


## Runtime audit configuration

For the stronger per-event encrypted audit sink, configure `SOFIA_AUDIT_KEYRING` as a JSON object mapping key IDs to canonical base64-encoded 32-byte keys and `SOFIA_AUDIT_ACTIVE_KEY_ID` as the active key ID. Keep old key IDs in the keyring while historical audit records need to remain readable. Sofia composes this sink with the existing in-memory audit sink. If these variables are absent, the previous optional `SOFIA_AUDIT_SECRET` compatibility sink remains available; migrate deliberately rather than changing or deleting the old secret before verifying retained audit history.


## Python SQLite job and event encryption

The Python API loads an optional shared keyring from `SOFIA_SQLITE_KEYRING` (JSON object of key IDs to canonical base64-encoded 32-byte keys) and `SOFIA_SQLITE_ACTIVE_KEY_ID` (active write key ID). Keep all retained old keys in the keyring during rotation; new writes use the active key and reads resolve each envelope's key ID. The Rust native extension must be installed; encrypted mode fails closed when it is unavailable.

When enabled, job task text, payload JSON, result JSON, and error details are encrypted. Run-event payload JSON is encrypted after the existing bounded-field redaction. Owner IDs, run/job IDs, status, timestamps, worker leases, sequence numbers, and reconciliation metadata remain visible to SQLite because they are required for indexed scheduling, ownership filtering, and recovery. POSIX database files and WAL/SHM sidecars are restricted to owner-only permissions.

**Do not enable the keyring on a database containing legacy plaintext rows without a migration plan.** Existing plaintext rows raise an explicit migration error when read in encrypted mode; the stores do not silently overwrite, discard, or auto-convert them. Keep a verified backup and run a reviewed offline migration before switching production traffic. Removing the keyring from an encrypted database is also rejected for encrypted rows; restore the correct keyring instead.
