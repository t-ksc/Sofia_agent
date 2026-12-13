# Autonomous repository development sandbox

Sofia's autonomous GitHub development host is disabled unless
`SOFIA_AUTONOMY_ENABLED=true` is explicitly configured.

## Sandbox image

Build this image from the repository root so the lockfile is used:

```sh
docker build -f docker/autonomy-sandbox/Dockerfile -t your-registry/sofia-autonomy-sandbox:node22 .
docker push your-registry/sofia-autonomy-sandbox:node22
docker image inspect your-registry/sofia-autonomy-sandbox:node22 --format '{{index .RepoDigests 0}}'
```

Set `SOFIA_SANDBOX_IMAGE` to the complete immutable digest returned by the final command,
for example `registry.example/sofia-autonomy-sandbox@sha256:<64-hex-digest>`.
Do not use a mutable tag in the runtime setting.

The image includes Node.js, npm, Git, and the npm cache populated from the exact `package-lock.json`.
The isolated verifier runs `npm ci --offline --ignore-scripts`, then typecheck,
tests and build, inside a read-only, no-network, capability-dropped Docker container.
The task checkout is mounted as the only writable project directory.

## Runtime environment

Required to enable the feature:

- `SOFIA_AUTONOMY_ENABLED=true`
- `SOFIA_SANDBOX_MODE=docker` (required so Brain tools never execute repository commands on the API host)
- `SOFIA_GITHUB_TOKEN`: fine-grained token for the target repository
- `SOFIA_SANDBOX_IMAGE`: immutable image reference pinned by SHA-256
- A working Docker CLI and Docker daemon accessible to the Sofia API process

Optional:

- `SOFIA_AUTONOMY_REPOSITORY` (default: `t-ksc/Sofia_agent`)
- `SOFIA_AUTONOMY_BASE_BRANCH` (default: repository default branch)
- `SOFIA_AUTONOMY_COMMAND_TIMEOUT_MS` (default: `120000`, range 1000–600000)

The GitHub token needs repository metadata read, contents read/write, issues read,
checks read, and pull requests read/write. Store it as a Railway secret; never commit it.

## Safety and deployment notes

- The host starts only when explicitly enabled; construction alone does not start cycles.
- It polls at a 60-second interval.
- It can create task branches and verified Draft PRs only. Merge and production deployment
  are hard-disabled in the policy.
- Verification fails closed if Docker or the pinned image is unavailable.
- Railway must provide a usable Docker daemon to the API container. A normal Railway
  service should not be assumed to have nested Docker available. If that prerequisite
  is unavailable, leave autonomy disabled and run the sandbox on a separate trusted
  Docker worker before enabling this setting.
