# Durable Agent Message Replay Protection

Sofia's default `ReplayProtector` in `src/security/agent-message.ts` is process-local. It prevents duplicate nonces only within one Node.js process and loses state on restart.

`SqliteReplayProtector` provides a durable adapter with the same synchronous `accept(nonce, now?)` contract, so it can be passed to `verifyAgentMessage(..., replay)` without changing the message verification API.

## Usage

```ts
import { SqliteReplayProtector } from "./security/sqlite-replay-protector.js";
import { verifyAgentMessage } from "./security/agent-message.js";

const replay = await SqliteReplayProtector.open({
  filePath: "/var/lib/sofia/security.sqlite",
  namespace: "agent-army:owner-id",
  ttlMs: 120_000,
  maxEntries: 100_000,
});

const accepted = verifyAgentMessage(message, secret, 120_000, expectedAgentId, replay);
// Close during graceful shutdown.
replay.close();
```

## Operational constraints

- All workers that must share replay state must open the same SQLite database on a persistent volume that supports SQLite locking. SQLite on a single host/shared local volume is supported; separate Railway instances with independent local disks are **not** coordinated by this adapter.
- For workers on separate hosts, use a shared transactional backend (for example PostgreSQL with a unique constraint and atomic insert) before enabling distributed Agent Army message dispatch.
- Nonces are SHA-256 hashed before persistence. The table is namespaced to isolate owners/tenants.
- Database and SQLite sidecar files are restricted to owner-only POSIX permissions. Existing parent directory permissions are not changed.
- Storage errors and capacity exhaustion throw; callers must reject the message rather than fall back to the in-memory protector.
- The adapter does not itself verify signatures or grant capabilities. Keep `verifyAgentMessage` and the existing authorization gateway in the message receive path.
- The current Army execution path is not automatically wired to this adapter. Composition and production configuration remain a separate integration step.
