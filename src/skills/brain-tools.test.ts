import test from "node:test";
import assert from "node:assert/strict";
import { createAdvancedSkillRegistry } from "./advanced-skill-registry.js";
import { createBrainSkillTools } from "./brain-tools.js";

test("Brain exposes only verified read-only research and analysis skills", () => {
  const tools = createBrainSkillTools(createAdvancedSkillRegistry());
  assert.equal(tools.length, 10);
  assert.ok(tools.some((tool) => tool.name === "sofia.skill.analysis.01"));
  assert.ok(tools.some((tool) => tool.name === "sofia.skill.research.01"));
  assert.ok(tools.every((tool) => tool.effects?.length === 0));
});

test("Brain skill tool dispatches structured arguments through guarded registry", async () => {
  const tools = createBrainSkillTools(createAdvancedSkillRegistry());
  const tool = tools.find((item) => item.name === "sofia.skill.analysis.03");
  assert.ok(tool);
  const result = await tool.execute({
    input: { scenarios: [
      { id: "upside", probability: 0.75, impact: 8 },
      { id: "downside", probability: 0.25, impact: -4 },
    ] },
  }, {
    runtime: {} as never,
    principalId: "owner",
    signal: new AbortController().signal,
  }) as { expectedImpact: number; forecast: boolean };
  assert.equal(result.expectedImpact, 5);
  assert.equal(result.forecast, false);
});

test("Brain skill tools reject malformed input before dispatch", async () => {
  const tools = createBrainSkillTools(createAdvancedSkillRegistry());
  const tool = tools.find((item) => item.name === "sofia.skill.analysis.01");
  assert.ok(tool);
  await assert.rejects(
    tool.execute({ input: [] }, { runtime: {} as never, signal: new AbortController().signal }),
    /input must be an object/,
  );
});
