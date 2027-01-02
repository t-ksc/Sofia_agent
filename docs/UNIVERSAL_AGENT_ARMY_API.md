# Universal Agent Army API

The Army API is an additive management layer over the existing Sofia API. It does not grant agents tool permissions and does not bypass Brain, RegistryToolGateway, security policy, approvals, or audit.

## Enable access

The default API key scopes include Army read/write/execute access. Set `SOFIA_API_SCOPES` explicitly when you need to restrict those permissions:

- `army:read` — list and read the caller's armies.
- `army:write` — create, update, and archive the caller's armies.
- `army:execute` — submit and cancel the caller's Army runs. This scope is separate and must be granted explicitly.

The owner identity is derived from the authenticated API key. Clients must not submit an owner ID.

## Endpoints

- `GET /v1/armies` — list active armies owned by the caller.
- `POST /v1/armies` — create an army.
- `GET /v1/armies/:id` — read one army.
- `PATCH /v1/armies/:id` — update an army; request body must include `expectedVersion`.
- `DELETE /v1/armies/:id` — soft-archive an army; request body must include `expectedVersion`.
- `POST /v1/armies/:id/execute` — enqueue an Army run and return `202` with its run ID. Body: `{ "task": "..." }`.
- `GET /v1/army-runs` — list the caller's Army runs.
- `GET /v1/army-runs/:id` — read run status and completed member reports.
- `DELETE /v1/army-runs/:id` — cancel the parent run and request cancellation of all active child jobs.
- `GET /v1/armies/:id/messages?agentId=:agentId` — list messages visible to a selected member (omit `agentId` for the Army transcript).
- `POST /v1/armies/:id/messages` — send a member-to-member or Army broadcast message. Body: `{ "senderAgentId": "...", "recipientAgentId": "...", "body": "..." }`; omit `recipientAgentId` for broadcast.
- `POST /v1/armies/:id/messages/:messageId/ack` — acknowledge a delivered message. Body: `{ "agentId": "..." }`.
- `GET /v1/armies/:id/memory` — read Army-scoped shared memory.
- `PUT /v1/armies/:id/memory` — create or replace a shared-memory key. Body: `{ "key": "...", "value": "...", "authorAgentId": "..." }`.

Create body:

```json
{
  "id": "research-army",
  "name": "Research Army",
  "description": "Investigates assigned topics",
  "commanderAgentId": "lead",
  "agents": [
    {
      "id": "lead",
      "role": "commander",
      "name": "Research Lead",
      "objective": "Coordinate research",
      "capabilityLabels": ["planning"]
    },
    {
      "id": "analyst",
      "role": "analyst",
      "name": "Evidence Analyst",
      "objective": "Analyze supplied evidence",
      "capabilityLabels": ["research", "analysis"]
    }
  ],
  "childArmyIds": []
}
```

Capability labels and role names are descriptive metadata only. They never grant permissions or authorize tools. Execution creates one durable Job Runtime job per Army member, using the authenticated API principal. Child jobs pass through the existing Brain and RegistryToolGateway policy and approval path; role labels do not create independent permission sets. The API consumes the caller's run quota when the parent run is accepted. Execution expands nested child Armies into an immutable plan, starts each Army commander first, and honors explicit same-Army agent dependencies. Up to four dependency-ready non-commander members in the active Army can be dispatched concurrently. Nested Army phases remain ordered after the parent Army phase. Execution is limited to 1,000 expanded members per run, four active child jobs per parent run, and four concurrent parent runs per API process. It stops after the first failed member and requests cancellation of sibling jobs to avoid continuing against uncertain workspace state.

The parent run stores an immutable Army-definition snapshot, completed member indexes, and active child job IDs keyed by execution-plan index. A stable per-run/per-member session key lets recovery locate a child job if the process stops after child submission but before the parent checkpoint is updated. On startup, pending Army runs are recovered and persisted queued child jobs are re-dispatched. `DELETE` marks the parent cancelled and requests cancellation of every active child job.

## Persistence and deployment

The entrypoint uses `SOFIA_ARMY_STORE_DIR` and `SOFIA_ARMY_RUN_STORE_DIR` when set; otherwise it stores both under `sofiaStateDirectory()` (derived from `SOFIA_STATE_DIR`). Set `SOFIA_STATE_DIR` to the Railway persistent-volume mount so Army definitions and run checkpoints survive container replacement. Definitions support up to 10,000 agents and 10,000 child references per Army, subject to the request and record byte limits.

The collaboration store uses `SOFIA_ARMY_COLLABORATION_STORE_DIR` when set; otherwise it is stored under `sofiaStateDirectory("army-collaboration")`. Message bodies and memory values are limited to 8,000 characters; each Army is limited to 20,000 messages and 1,000 shared-memory keys. Sender, recipient, memory author, and acknowledgement actor must be current members of that owner's Army. `army:read` is required to read messages/memory; `army:write` is required to send, acknowledge, or update memory. Broadcast messages omit `recipientAgentId`.

The current filesystem adapters are intended for a single API process on one host. They use hashed owner/run path segments, private file permissions, atomic file publication/replacement, and version checks. Do not share these adapters between multiple API replicas; use a transactional database repository with cross-process compare-and-swap and worker leases before scaling horizontally.

Archiving retains the record with an `archivedAt` marker. Archived records are hidden from normal get/list operations and their IDs remain reserved.
