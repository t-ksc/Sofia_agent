import assert from "node:assert/strict";
import test from "node:test";
import { clickWithFallback, type PlaywrightPageHandle } from "./runtime.js";

test("coordinate click is used when role and text targeting fail", async () => {
  const clicks: Array<{ x: number; y: number }> = [];
  const page = {
    locator: () => ({
      click: async () => { throw new Error("no selector match"); },
      fill: async () => {},
      press: async () => {},
    }),
    mouse: {
      wheel: async () => {},
      click: async (x: number, y: number) => { clicks.push({ x, y }); },
    },
  } as unknown as PlaywrightPageHandle;
  await clickWithFallback(
    page,
    { selector: "button.missing", x: 120, y: 240 },
    () => page.locator("button"),
  );
  assert.deepEqual(clicks, [{ x: 120, y: 240 }]);
});
