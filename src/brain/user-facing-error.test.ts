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
