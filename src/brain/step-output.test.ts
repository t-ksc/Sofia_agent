import assert from "node:assert/strict";
import test from "node:test";
import { interpolateStepInputs, looksLikeUnresolvedStepReference } from "./step-output.js";

test("interpolates planner step output templates including nested fields", () => {
  const outputs = new Map<string, unknown>([
    ["open-google", { pageId: "page-1", url: "https://google.com/" }],
    ["search-weather-rayong", { pageId: "page-1", nested: { title: "Weather" } }],
  ]);
  assert.equal(interpolateStepInputs("{{steps.open-google.pageId}}", outputs), "page-1");
  assert.equal(interpolateStepInputs("$steps.open-google.pageId", outputs), "page-1");
  assert.equal(interpolateStepInputs("${steps.open-google.pageId}", outputs), "page-1");
  assert.equal(interpolateStepInputs("steps.open-google.pageId", outputs), "page-1");
  assert.deepEqual(
    interpolateStepInputs({ pageId: "{{steps.search-weather-rayong.pageId}}", extra: { title: "steps.search-weather-rayong.nested.title" } }, outputs),
    { pageId: "page-1", extra: { title: "Weather" } },
  );
  assert.equal(looksLikeUnresolvedStepReference("{{steps.missing.pageId}}"), true);
});
