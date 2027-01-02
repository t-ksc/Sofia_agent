import assert from "node:assert/strict";
import test from "node:test";

import { MODEL_OUTPUT_EXHAUSTED_MESSAGE, userFacingBrainFailure } from "./user-facing-error.js";

test("empty length failures become a single bilingual user-facing message", () => {
  const friendly = userFacingBrainFailure("model_call_failed: provider_empty_content_finish_length");
  assert.equal(friendly, MODEL_OUTPUT_EXHAUSTED_MESSAGE);
  assert.match(friendly, /Please try again/);
  assert.match(friendly, /กรุณาลองอีกครั้ง/);
  assert.equal(userFacingBrainFailure(friendly), MODEL_OUTPUT_EXHAUSTED_MESSAGE);
  assert.doesNotMatch(friendly, /provider_empty_content_finish_length/);
});

test("unrelated failures keep their original diagnostic text", () => {
  assert.equal(
    userFacingBrainFailure("model_call_failed: provider_http_401_authentication_failed"),
    "model_call_failed: provider_http_401_authentication_failed",
  );
});

test("owner budget exhaustion becomes a bilingual user-facing message", async () => {
  const { OWNER_BUDGET_EXHAUSTED_MESSAGE } = await import("./user-facing-error.js");
  const friendly = userFacingBrainFailure("no_available_budget: owner_budget_exhausted");
  assert.equal(friendly, OWNER_BUDGET_EXHAUSTED_MESSAGE);
  assert.match(friendly, /owner-configured token or cost budget/);
  assert.match(friendly, /งบโทเค็นหรือค่าใช้จ่าย/);
});

test("policy host blocks become a bilingual user-facing message", async () => {
  const { POLICY_BLOCKED_MESSAGE } = await import("./user-facing-error.js");
  const friendly = userFacingBrainFailure("Network host is not allowlisted.");
  assert.match(friendly, /security policy blocked/);
  assert.match(friendly, /นโยบายความปลอดภัย/);
  assert.equal(friendly.startsWith(POLICY_BLOCKED_MESSAGE), true);
});
