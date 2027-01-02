import assert from "node:assert/strict";
import test from "node:test";
import { parseComputerAction } from "./actions.js";

test("parses a zero-based tab switch", () => {
  assert.deepEqual(parseComputerAction({ type: "tab_switch", index: 2 }), { type: "tab_switch", index: 2 });
});

test("rejects invalid tab indexes", () => {
  assert.equal(parseComputerAction({ type: "tab_switch", index: -1 }), undefined);
  assert.equal(parseComputerAction({ type: "tab_switch", index: 1.5 }), undefined);
  assert.equal(parseComputerAction({ type: "tab_switch", index: 50 }), undefined);
});

test("parses closing the active tab or an explicit tab", () => {
  assert.deepEqual(parseComputerAction({ type: "tab_close" }), { type: "tab_close" });
  assert.deepEqual(parseComputerAction({ type: "tab_close", index: 1 }), { type: "tab_close", index: 1 });
  assert.equal(parseComputerAction({ type: "tab_close", index: -1 }), undefined);
});
