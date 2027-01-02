import assert from "node:assert/strict";
import test from "node:test";
import { restartRecoveryNotice } from "./job-recovery-notice.js";
import type { JobRecord } from "./job-runtime.js";

function job(overrides: Partial<JobRecord>): JobRecord {
  return {
    id: "1129e37a-2363-423e-8926-bd5f61d9d0a2",
    status: "failed",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    task: "search weather",
    ...overrides,
  };
}

test("restart recovery notices are bilingual and describe auto-resume", () => {
  const continuing = restartRecoveryNotice(job({ status: "running", autoResumeAttempts: 1, snapshot: { runId: "r" } as JobRecord["snapshot"] }));
  assert.match(continuing ?? "", /continuing job/);
  assert.match(continuing ?? "", /กำลังทำงานต่อ/);
  const reconciling = restartRecoveryNotice(job({ status: "reconciling", snapshot: { runId: "r" } as JobRecord["snapshot"] }));
  assert.match(reconciling ?? "", /\/resume/);
  assert.match(reconciling ?? "", /ตรวจหน้า/);
});
