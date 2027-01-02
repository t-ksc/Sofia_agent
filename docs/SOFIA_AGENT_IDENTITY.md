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
