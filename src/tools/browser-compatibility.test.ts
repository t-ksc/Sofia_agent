import assert from "node:assert/strict";
import test from "node:test";
import { MapToolRegistry, type SofiaTool } from "./types.js";
import { classifyToolEffects, effectiveToolEffects } from "../security/policy.js";

test("browser.navigate is advertised as a compatibility alias for browser.goto", () => {
  const goto: SofiaTool = {
    name: "browser.goto",
    description: "Navigate a browser page",
    inputSchema: {
      type: "object",
      properties: { pageId: { type: "string" }, url: { type: "string" } },
      required: ["pageId", "url"],
      additionalProperties: false,
    },
    async execute() { return { ok: true }; },
  };
  const registry = new MapToolRegistry([goto]);
  assert.ok(registry.list().some((tool) => tool.name === "browser.navigate"));
  assert.equal(registry.get("browser.navigate"), goto);
});

test("browser.navigate keeps the same browser-read policy as browser.goto", () => {
  assert.deepEqual(classifyToolEffects("browser.goto"), ["browser", "read"]);
  assert.deepEqual(classifyToolEffects("browser.navigate"), ["browser", "read"]);
  assert.deepEqual(classifyToolEffects("browser.navigate"), classifyToolEffects("browser.goto"));
  assert.deepEqual(
    effectiveToolEffects("browser.navigate", ["browser", "read"]),
    ["browser", "read"],
  );
  assert.deepEqual(effectiveToolEffects("browser.navigate"), ["browser", "read"]);
  assert.equal(effectiveToolEffects("browser.navigate", ["read"]).includes("browser"), true);
});
