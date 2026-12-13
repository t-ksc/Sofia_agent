import { test } from "node:test";
import assert from "node:assert/strict";
import { AutonomousDevelopmentCoordinator } from "./autonomous-development-coordinator.js";
import { AutonomousDevelopmentService } from "./autonomous-development-service.js";

function coordinator(enabled = false) {
  return new AutonomousDevelopmentCoordinator({
    observe: async () => { throw new Error("observe should not run"); },
    chooseTask: async () => null,
    plan: async task => ({ ...task, steps: [], rollback: "revert" }),
    implement: async () => { throw new Error("not expected"); },
    verify: async () => { throw new Error("not expected"); },
    repair: async () => { throw new Error("not expected"); },
    publishDraft: async () => { throw new Error("not expected"); },
    recordOutcome: async () => undefined,
  }, {
    enabled, maxRepairAttempts: 0, maxFilesChanged: 1, allowedRisk: "low",
    requireDraftPullRequest: true, allowMerge: false, allowProductionDeploy: false,
  });
}

test("disabled service does not start a cycle", async () => {
  let called = false;
  const service = new AutonomousDevelopmentService(coordinator(), {
    enabled: false, intervalMs: 60_000, onCycle: async () => { called = true; },
  });
  service.start();
  await service.stop();
  assert.equal(called, false);
  assert.equal(service.status().stopped, true);
});

test("enabled service executes one cycle and stops without rescheduling", async () => {
  const cycleDone = new Promise(resolve => {
    const service = new AutonomousDevelopmentService(coordinator(false), {
      enabled: true, intervalMs: 60_000, onCycle: async result => {
        resolve(result);
        await service.stop("test complete");
      },
    });
    service.start();
  });
  const result = await cycleDone;
  assert.equal(result.status, "blocked"); // Coordinator policy disabled; no external adapters invoked.
});

test("service rejects intervals outside safe bounds", () => {
  assert.throws(() => new AutonomousDevelopmentService(coordinator(), { enabled: true, intervalMs: 999 }), /intervalMs/);
  assert.throws(() => new AutonomousDevelopmentService(coordinator(), { enabled: true, intervalMs: 60_000, maxConsecutiveFailures: 0 }), /maxConsecutiveFailures/);
});
