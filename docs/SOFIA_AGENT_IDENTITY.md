# Sofia Agent Identity and Owner Authentication

## Agent identity

Sofia supports a cryptographic Ed25519 identity document and challenge-response proof through `src/security/agent-identity.ts`.

- Generate an Ed25519 key pair once for each deployment identity (for example, `sofia:production` and `sofia:staging`).
- Keep the PKCS#8 private key in a secret manager or protected persistent secret mount. Never commit it, print it in logs, or send it to users.
- Pin the corresponding SPKI public key in each trusted verifier. A self-signed identity document is not trusted until its public key is pinned through a trusted provisioning channel.
- Verify the signed identity document, expected agent ID, key fingerprint, and expiry before trusting the identity.
- For live authentication, issue a random one-time challenge and verify a signed proof bound to the expected audience. The challenge store rejects replay.

The identity primitives are intentionally separate from user authorization: proving that a process is Sofia does not grant that process owner privileges.

## Explicit owner identities

Owner principals are loaded from explicit owner settings:

- `SOFIA_OWNER_PRINCIPALS`: comma-separated canonical principal IDs.
- `SOFIA_OWNER_DISCORD_USER_IDS`: Discord user IDs that are owners.
- `SOFIA_OWNER_TELEGRAM_USER_IDS` or `SOFIA_OWNER_TELEGRAM_USER_ID`: Telegram user IDs that are owners.
- `SOFIA_OWNER_API_KEY`: dedicated owner API credential. It is hashed before being used as a principal.

`DISCORD_ALLOWED_USER_IDS` and `TELEGRAM_ALLOWED_USER_IDS` are ordinary-user allowlists and must not implicitly confer owner privileges. Do not reuse a general user API key as an owner key.

For broad owner tool access, `SOFIA_OWNER_FULL_ACCESS=true` remains a separate, explicit policy switch. Keep owner credentials in Railway secrets, not source control. Rotate them if exposed.

## Security boundaries

Owner status is not permission to bypass third-party authentication, CAPTCHA, bot checks, payment confirmation, or access controls. Sofia can pause for owner-assisted verification and resume after the authorized person completes it. Irreversible actions should still require an explicit confirmation flow and be recorded in the security audit trail.

## Integration status

The identity primitives and owner-principal hardening are implemented in the computer-action PR. They must be wired into the API/agent handshake and provisioned with pinned public keys before a deployment can claim end-to-end cryptographic Sofia authentication. This document does not claim that Railway has been configured or deployed.

## API identity handshake

The API exposes an optional authenticated identity handshake when both key secrets are configured:

- `GET /v1/identity` returns the signed identity document.
- `POST /v1/identity/proof` accepts `{ "audience": "...", "challenge": "..." }` and returns an Ed25519 proof signed by Sofia's private key. The verifier must create a cryptographically random, short-lived challenge, bind it to its expected audience, and reject replay.
- `GET /v1/identity/challenge` returns an API-issued challenge bound to the caller's API-key identity.
- `POST /v1/identity/verify` verifies a proof for that API-issued challenge. This endpoint requires the proof's audience to match the challenge response.

All endpoints require an API bearer key. Read/proof endpoints require `agent:read` or `agent:run`; verify requires `agent:run`.

Configure these Railway secrets (do not put PEM keys in Git):

- `SOFIA_AGENT_ID`: stable identity such as `sofia:production`.
- `SOFIA_AGENT_IDENTITY_PRIVATE_KEY`: Ed25519 PKCS#8 PEM private key.
- `SOFIA_AGENT_IDENTITY_PUBLIC_KEY`: matching Ed25519 SPKI PEM public key.
- `SOFIA_AGENT_IDENTITY_AUDIENCE`: optional default audience label (default `sofia-api`).

The API validates the configured key pair at startup and fails closed if the pair does not match. The API-issued challenge cache is process-local and short-lived; when running multiple API replicas, route a challenge/verify exchange to the same replica or replace the in-memory store with a shared atomic TTL store. Consumers must pin the public key through a separate trusted provisioning channel; a public key returned by the same untrusted connection is not, by itself, a trust anchor.

## Live browser tab and screencast behavior

The browser computer surface treats the selected Playwright page as the single source of truth for action execution, DOM observation, screenshots, and Live View frames.

- Tab indexes are zero-based and listed in the planner observation with an explicit active marker.
- `tab_switch` changes the active page and keeps that selection stable across later observations; newly opened popup pages can still become active.
- `tab_close` closes the requested tab (or the active tab when no index is supplied) and refuses to close the final browser tab.
- Live View/Screencast captures from the currently selected page rather than a CDP session permanently attached to the page that was active when the session started.

This is a Playwright browser-surface implementation. Desktop surface tab management and real Railway browser smoke verification remain separate validation items.

## Owner autonomy and approval policy

Computer control and interactive browser actions use the same explicit owner-principal registry as the rest of Sofia. Ordinary Telegram/Discord allowlists never grant owner privileges. Explicit owner IDs are supported through the owner variables above.

For a verified owner, routine reversible browser actions and other non-shell, non-destructive tool actions are auto-approved by default and recorded in the security audit trail. The Brain tool gateway and Live Computer approval broker use the same `SOFIA_OWNER_AUTO_APPROVE` policy. Set `SOFIA_OWNER_AUTO_APPROVE=off` to restore per-action prompts. Sensitive credential fields still require review unless the separately configured sensitive-auto-approve policy is enabled. Sending messages, purchases/payments, permanent deletion, CAPTCHA, bot challenges, and third-party authentication/access-control checks are not auto-approved or bypassed. Sofia should observe, execute, verify, and recover independently for ordinary tasks; it must not grant itself new owner identities or expand its own policy.

### Automatic owner operation

The API entrypoint loads the same explicit owner registry for computer sessions and chat approvals. `DISCORD_ALLOWED_USER_IDS` and `TELEGRAM_ALLOWED_USER_IDS` authorize normal bot use only; use `SOFIA_OWNER_DISCORD_USER_IDS`, `SOFIA_OWNER_TELEGRAM_USER_IDS`, or `SOFIA_OWNER_PRINCIPALS` for owner identity. For API calls, the authenticated API key's hashed principal must also be explicitly present in `SOFIA_OWNER_PRINCIPALS` (or be covered by the separately enabled owner-full-access / legacy owner-auto-approve mode). Do not assume that a general API key is an owner identity.

Routine reversible browser interactions and non-shell, non-destructive Brain tool actions for verified owners are automatically approved by default and written to the security audit log. `SOFIA_OWNER_AUTO_APPROVE=off` disables that convenience; the legacy `SOFIA_BROWSER_AUTO_APPROVE` remains supported by the chat approval broker. This policy does not grant owner identity. Shell execution and destructive operations remain outside routine auto-approval; irreversible actions, sensitive credential entry, and computer safety challenges retain their separate safeguards.
