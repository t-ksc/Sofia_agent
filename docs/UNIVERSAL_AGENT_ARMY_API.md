# Universal Agent Army API

The Army API is an additive management layer over the existing Sofia API. It does not grant agents tool permissions and does not bypass Brain, RegistryToolGateway, security policy, approvals, or audit.

## Enable access

Grant the API key these scopes explicitly:

- `army:read` — list and read the caller's armies.
- `army:write` — create, update, and archive the caller's armies.

The owner identity is derived from the authenticated API key. Clients must not submit an owner ID.

## Endpoints

- `GET /v1/armies` — list active armies owned by the caller.
- `POST /v1/armies` — create an army.
- `GET /v1/armies/:id` — read one army.
- `PATCH /v1/armies/:id` — update an army; request body must include `expectedVersion`.
- `DELETE /v1/armies/:id` — soft-archive an army; request body must include `expectedVersion`.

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

Capability labels and role names are descriptive metadata only. They never grant permissions or authorize tools. A future execution adapter must map user-defined roles to bounded profiles and route every proposed action through the existing Brain and RegistryToolGateway.

## Persistence and deployment

The entrypoint uses `SOFIA_ARMY_STORE_DIR` when set; otherwise it stores records under `.sofia/armies` inside the configured workspace. Set this to a persistent mounted directory in production if Army definitions must survive container replacement.

The current filesystem adapter is intended for a single API process. It uses hashed owner/army path segments, private file permissions, atomic file publication/replacement, and version checks. Do not share this filesystem adapter between multiple API replicas; use a transactional database repository with cross-process compare-and-swap before scaling horizontally.

Archiving retains the record with an `archivedAt` marker. Archived records are hidden from normal get/list operations and their IDs remain reserved.
