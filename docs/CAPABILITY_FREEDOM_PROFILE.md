# Sofia Agent capability and autonomy profile

This document describes the operator-controlled capability profile. It does not grant
permissions to an API caller or to model-generated plans.

## Runtime parity

- TypeScript execution policy defaults to 50 plan steps and 16 tool calls per step.
- Python execution policy uses the same defaults and ceilings.
- TypeScript Brain defaults to 40 plan steps and 100 tool calls per run.
- Python Brain now uses the same 40-step / 100-call run budget.
- Python allows safe workspace-scoped file writes without a per-write approval UI, matching TypeScript; explicit per-tool approval remains enforceable.
- Python validates explicit outbound HTTP(S) URLs against the configured host allowlist at the tool gateway.
- Python workspace access blocks credential files and private-key formats, including `.env.*`, `.pem`, `.key`, `id_rsa`, and credentials files.
- A run remains bounded by cancellation, per-tool timeouts, total run timeout, model
  budgets, workspace boundaries, capability grants, and audit requirements.

These are operational guardrails, not arbitrary per-turn chat limits. Increase budgets
only through reviewed server-side configuration when a workload requires it.

## Enable capabilities on a trusted deployment

The sample environment remains conservative. For a trusted Sofia instance, an operator
may explicitly enable network and browser access and enumerate the hosts Sofia needs:

```dotenv
SOFIA_ALLOW_TOOLS=true
SOFIA_ALLOW_NETWORK=true
SOFIA_ALLOW_BROWSER=true
SOFIA_ALLOWED_HOSTS=github.com,api.github.com,docs.python.org
SOFIA_ALLOW_FILE_WRITE=true
SOFIA_MAX_STEPS=50
SOFIA_MAX_TOOL_CALLS_PER_STEP=16
```

Use only the hosts required by the deployment. Host allowlists are mandatory in
production whenever network or browser access is enabled. Browser navigation uses the
network permission; browser interaction uses the browser permission.

## Shell and local machine access

Shell execution is opt-in. In production it is rejected unless
`SOFIA_SANDBOX_MODE=docker` and `SOFIA_SANDBOX_IMAGE` references an immutable
image digest (`name@sha256:<64 hex characters>`). The image must be preloaded and
reviewed by the operator. Do not use process mode as a production security boundary.

Desktop capabilities are a separate local-host integration. A cloud service cannot
silently control a user's laptop. The local host must grant the principal the exact
desktop scopes and provide a genuine user approval UI for interactive actions.

## Protected boundaries

- Secrets, credentials, `.git`, dependencies, and configured blocked paths remain
  outside ordinary workspace file access.
- Model input cannot grant itself scopes, alter server policy, or approve its own
  high-impact actions.
- Destructive desktop actions and external side effects remain subject to operator
  policy and approval.
- Python and TypeScript must classify reserved tool namespaces consistently; unknown
  tools remain privileged by default.

## Rollout checklist

1. Configure the server-side environment variables; never commit real secrets.
2. Supply strong `SOFIA_CAPABILITY_SECRET` and `SOFIA_AUDIT_SECRET` values in production.
3. Configure the exact network host allowlist.
4. Configure a digest-pinned sandbox image before enabling production shell.
5. Run Python tests, TypeScript typecheck, tests, and build.
6. Verify the actual Railway deployment environment separately before enabling these
   capabilities in production.


## Bounded specialist teams

- Brain recovery now invokes a small parallel specialist team: the task-specific lead plus security and verification perspectives.
- Team size is capped at three and also by the remaining Brain model-call budget.
- A failed specialist aborts sibling work; all specialists share the run cancellation signal.
- Only the lead specialist may propose an action. The primary Brain checks the live tool catalog and sends the proposal through the normal Tool Gateway.
- This is not an unrestricted Agent Army. User-defined team templates, per-agent token/tool/time budgets, durable shared traces, conflict resolution, and distributed scheduling remain separate implementation work.
