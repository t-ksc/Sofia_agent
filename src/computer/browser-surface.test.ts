import assert from "node:assert/strict";
import test from "node:test";
import { scaleComputerCoordinates } from "./browser-surface.js";

test("scales screenshot coordinates to the real browser viewport", () => {
  assert.deepEqual(scaleComputerCoordinates(480, 270, 960, 540, 1366, 768), { x: 683, y: 384 });
});

test("keeps full-size screenshot coordinates unchanged", () => {
  assert.deepEqual(scaleComputerCoordinates(1200, 700, 1366, 768, 1366, 768), { x: 1200, y: 700 });
});

test("clamps screenshot coordinates inside the browser viewport", () => {
  assert.deepEqual(scaleComputerCoordinates(9999, 9999, 960, 540, 1366, 768), { x: 1365, y: 767 });
});
