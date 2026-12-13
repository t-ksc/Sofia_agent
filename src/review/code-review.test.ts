import assert from "node:assert/strict";
import test from "node:test";
import { reviewCodeChange, reviewCodeChangeWithRust } from "./code-review.js";

const verification = [{
  criterionId: "typecheck",
  passed: true,
  detail: "Typecheck passed",
  evidenceIds: ["e1"],
  workspaceRevision: "r1",
}];

test("code review approves verified changes", () => {
  const result = reviewCodeChange({
    task: "Implement the feature",
    changedFiles: ["src/feature.ts"],
    verification,
    diff: "+export function feature() {}",
  });
  assert.equal(result.approved, true);
  assert.equal(result.findings.length, 0);
});

test("code review rejects failed verification", () => {
  const result = reviewCodeChange({
    task: "Fix the feature",
    changedFiles: ["src/feature.ts"],
    verification: [{ ...verification[0]!, passed: false, detail: "Tests failed" }],
  });
  assert.equal(result.approved, false);
  assert.equal(result.repairCategory, "incomplete_solution");
});

test("code review detects secrets in the diff", () => {
  const result = reviewCodeChange({
    task: "Add configuration",
    changedFiles: ["src/config.ts"],
    verification,
    diff: '+const apiKey = "super-secret-value";',
  });
  assert.equal(result.approved, false);
  assert.equal(result.findings.some((item) => item.category === "security"), true);
});

test("code review rejects a coding task with no observed changes", () => {
  const result = reviewCodeChange({
    task: "Implement the feature",
    changedFiles: [],
    verification,
  });
  assert.equal(result.approved, false);
  assert.equal(result.findings.some((item) => item.category === "scope"), true);
});


test("Rust Core review integration preserves the standard reviewer when disabled", async () => {
  const previous = process.env.SOFIA_RUST_CORE_ENABLED;
  process.env.SOFIA_RUST_CORE_ENABLED = "false";
  try {
    const input = {
      task: "Implement the feature",
      changedFiles: ["src/feature.ts"],
      verification,
      diff: "+export function feature() {}",
    };
    const standard = reviewCodeChange(input);
    const integrated = await reviewCodeChangeWithRust(input);
    assert.deepEqual(integrated, standard);
  } finally {
    if (previous === undefined) delete process.env.SOFIA_RUST_CORE_ENABLED;
    else process.env.SOFIA_RUST_CORE_ENABLED = previous;
  }
});


test("Rust Core diagnostics are advisory and validated before being added", async () => {
  const previous = process.env.SOFIA_RUST_CORE_ENABLED;
  process.env.SOFIA_RUST_CORE_ENABLED = "true";
  try {
    const input = {
      task: "Review the implementation",
      changedFiles: ["src/feature.ts"],
      verification,
      diff: "const value = maybe.unwrap();",
    };
    const analyzer = {
      async analyze<T>() {
        return {
          result: {
            analyzed_lines: 1,
            diagnostic_count: 1,
            truncated: false,
            diagnostics: [{
              line: 1,
              rule: "ERR001",
              severity: "high",
              message: "unwrap may panic",
            }],
          } as T,
        };
      },
    };
    const result = await reviewCodeChangeWithRust(input, undefined, analyzer);
    assert.equal(result.approved, true);
    assert.equal(result.findings.some((finding) =>
      finding.evidence === "rust-core:ERR001:1" && finding.severity === "warning"
    ), true);
  } finally {
    if (previous === undefined) delete process.env.SOFIA_RUST_CORE_ENABLED;
    else process.env.SOFIA_RUST_CORE_ENABLED = previous;
  }
});

test("Rust Core rejects out-of-range diagnostics without blocking standard review", async () => {
  const previous = process.env.SOFIA_RUST_CORE_ENABLED;
  process.env.SOFIA_RUST_CORE_ENABLED = "true";
  try {
    const input = {
      task: "Review the implementation",
      changedFiles: ["src/feature.ts"],
      verification,
      diff: "const value = 1;",
    };
    const analyzer = {
      async analyze<T>() {
        return {
          result: {
            analyzed_lines: 1,
            diagnostic_count: 1,
            truncated: false,
            diagnostics: [{
              line: 999,
              rule: "ERR001",
              severity: "high",
              message: "invalid line",
            }],
          } as T,
        };
      },
    };
    const result = await reviewCodeChangeWithRust(input, undefined, analyzer);
    assert.equal(result.approved, true);
    assert.equal(result.findings.some((finding) =>
      finding.message.includes("invalid or out-of-bounds")
    ), true);
    assert.equal(result.findings.some((finding) => finding.evidence === "rust-core:ERR001:999"), false);
  } finally {
    if (previous === undefined) delete process.env.SOFIA_RUST_CORE_ENABLED;
    else process.env.SOFIA_RUST_CORE_ENABLED = previous;
  }
});
