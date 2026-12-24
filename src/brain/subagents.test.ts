import assert from "node:assert/strict";
import test from "node:test";
import { createSubagentRuntime, roleForTask, runSubagentTeam, type SubagentRuntime, type SubagentResult } from "./subagents.js";

test("subagent routing", async (t) => {
  await t.test("routes coding failures to debugger", () => {
    assert.equal(roleForTask("fix the broken TypeScript build", "type_error"), "debugger");
  });
  await t.test("routes security work internally", () => {
    assert.equal(roleForTask("review authentication and token handling"), "security");
  });
  await t.test("routes verification work to tester", () => {
    assert.equal(roleForTask("verify the regression tests"), "tester");
  });
});

test("subagent runtime executes a bounded internal role without exposing model selection", async () => {
  const runtime = createSubagentRuntime({
    async prepare() {
      return {
        inputTokens: 10,
        async invoke() {
          return {
            value: { finding: "inspect package boundaries" },
            usage: { inputTokens: 10, outputTokens: 20 },
          };
        },
      };
    },
  });
  const result = await runtime.run({
    role: "explorer",
    task: "inspect this project",
    signal: new AbortController().signal,
  });
  assert.equal(result.role, "explorer");
  assert.deepEqual(result.output, { finding: "inspect package boundaries" });
});


test("subagent team runs independent specialists within the configured concurrency cap", async () => {
  let active = 0;
  let maximum = 0;
  const seen: string[] = [];
  const runtime: SubagentRuntime = {
    async run(request) {
      active += 1;
      maximum = Math.max(maximum, active);
      seen.push(request.role);
      await Promise.resolve();
      active -= 1;
      return { role: request.role, summary: request.role, output: { role: request.role } };
    },
  };
  const results = await runSubagentTeam(runtime, {
    role: "debugger", task: "diagnose failure", signal: new AbortController().signal,
  }, ["debugger", "security", "tester"], 2);
  assert.equal(results.length, 2);
  assert.equal(maximum, 2);
  assert.deepEqual(seen, ["debugger", "security"]);
});

test("subagent team aborts sibling work when one specialist fails", async () => {
  let siblingAborted = false;
  const runtime: SubagentRuntime = {
    async run(request) {
      if (request.role === "debugger") throw new Error("specialist failed");
      return await new Promise<SubagentResult>((resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          siblingAborted = true;
          reject(request.signal.reason ?? new Error("aborted"));
        }, { once: true });
      });
    },
  };
  await assert.rejects(
    runSubagentTeam(runtime, {
      role: "debugger", task: "diagnose failure", signal: new AbortController().signal,
    }, ["debugger", "security"], 2),
    /specialist failed/,
  );
  assert.equal(siblingAborted, true);
});

test("subagent team rejects unsafe or unbounded concurrency settings", async () => {
  const runtime: SubagentRuntime = { async run(request) {
    return { role: request.role, summary: "ok", output: null };
  } };
  await assert.rejects(runSubagentTeam(runtime, {
    role: "explorer", task: "inspect", signal: new AbortController().signal,
  }, ["explorer"], 0), /between 1 and 8/);
});
