import assert from "node:assert/strict";
import test from "node:test";
import { createOwnerOnlyDevelopmentService } from "./github-development-owner-gate.js";

const result = {
  stage: "rejected" as const, issueId: "42", evidence: [], detail: "test",
};

test("allows only the configured authenticated owner", async () => {
  let runs = 0;
  const service = createOwnerOnlyDevelopmentService({
    ownerSubject: "github:287601351",
    getPrincipal: async () => ({ subject: "github:287601351", authenticated: true }),
    runtime: { run: async () => { runs++; return result; } },
  });
  assert.equal(await service.run({ issueId: "42" }, new AbortController().signal), result);
  assert.equal(runs, 1);
});

test("rejects regular users before invoking the development runtime", async () => {
  let runs = 0;
  const service = createOwnerOnlyDevelopmentService({
    ownerSubject: "github:287601351",
    getPrincipal: async () => ({ subject: "github:999999", authenticated: true }),
    runtime: { run: async () => { runs++; return result; } },
  });
  await assert.rejects(service.run({ issueId: "42" }, new AbortController().signal), /owner-only/);
  assert.equal(runs, 0);
});

test("rejects missing or unverified principals", async () => {
  const service = createOwnerOnlyDevelopmentService({
    ownerSubject: "github:287601351",
    getPrincipal: async () => null,
    runtime: { run: async () => result },
  });
  await assert.rejects(service.run({ issueId: "42" }, new AbortController().signal), /owner-only/);
});

test("validates identifiers before calling runtime", async () => {
  let runs = 0;
  const service = createOwnerOnlyDevelopmentService({
    ownerSubject: "owner",
    getPrincipal: async () => ({ subject: "owner", authenticated: true }),
    runtime: { run: async () => { runs++; return result; } },
  });
  await assert.rejects(service.run({ issueId: "../main" }, new AbortController().signal), /Invalid/);
  assert.equal(runs, 0);
});
