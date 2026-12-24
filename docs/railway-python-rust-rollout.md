# Railway Python + Rust rollout runbook

This runbook is intentionally staged before changing the live Railway service.

## Current observed service state

- Railway service: `Sofia_agent`
- Current source: `t-ksc/Sofia_agent`, branch `main`
- Current builder: Railpack
- Current deployment: one live replica
- Current environment: production
- Persistent volumes: none attached
- The service currently exposes port 8080.
- The Python runtime is additive; TypeScript remains in the repository until parity gates pass.

## Required rollout order

1. Create a separate Railway staging environment from the dashboard. The connected Railway API currently exposes environment inventory but no environment-creation operation.
2. Create and attach a persistent volume to the staging service at `/var/lib/sofia`. Keep the SQLite queue, approval inbox, audit chain, run events, and agent-army definitions on that persistent mount.
3. Deploy this Dockerfile to staging only. Confirm the image builds and `/health` returns 200.
4. Verify the container runs as non-root and that `bwrap` and `prlimit` are present. Then test whether Railway permits the required user, mount, PID, and network namespaces. A successful image build does not prove Bubblewrap is usable.
5. Configure Python runtime variables in staging. Python accepts the canonical names and the established TypeScript aliases, with canonical names taking precedence:
   - API caller authentication: `SOFIA_API_BEARER_TOKEN` or legacy `SOFIA_API_KEY`.
   - OpenAI-compatible provider URL: `SOFIA_MODEL_BASE_URL` or `SOFIA_BASE_URL`.
   - Provider credential: `SOFIA_MODEL_API_KEY` or `SOFIA_PROVIDER_API_KEY`.
   - Model name: `SOFIA_MODEL_NAME` or `SOFIA_MODEL`.
   Keep the caller token and provider credential separate. In particular, `SOFIA_API_KEY` is never silently reused as the provider key by the Python runtime.
6. Keep `SOFIA_SANDBOX_ENABLED=false` and `SOFIA_ALLOW_SHELL=false` until the sandbox smoke tests pass. Do not grant network access to `terminal.run`.
7. Verify `/ready`, authenticated run/job APIs, worker restart recovery, approval expiry/one-time use, audit-chain verification, and persistent data after a staging redeploy.
8. Only after staging parity and explicit approval should production be migrated.

## Production safety gates

- Do not attach a new volume to production as part of this PR: mounting an empty volume hides existing image contents at that path and triggers a redeploy.
- Do not enable the durable SQLite worker on multiple replicas or multiple hosts. The current SQLite queue is single-host only.
- Do not enable shell execution on an unverified Railway sandbox host.
- Keep the existing TypeScript service available until Python runtime parity is demonstrated.
- A `/health` success is liveness only. Use `/ready` to verify execution dependencies.
