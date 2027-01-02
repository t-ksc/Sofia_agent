import assert from "node:assert/strict";
import test from "node:test";
import { annotateGuideFrame, guideStepsFromPlan } from "./guide.js";
import { MemoryComputerSurface } from "./memory-surface.js";
import { decodePng } from "./png.js";

test("guide-mode annotation draws a circle on the target without mutating the original size", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  const frame = await surface.capture();
  const annotated = annotateGuideFrame(frame, [{ x: 20, y: 16, kind: "circle" }]);
  const before = decodePng(frame.bytes);
  const after = decodePng(annotated);
  assert.equal(after.width, before.width);
  assert.equal(after.height, before.height);
  let changed = 0;
  for (let i = 0; i < before.data.length; i += 1) {
    if (before.data[i] !== after.data[i]) changed += 1;
  }
  assert.equal(changed > 20, true);
});

test("guideStepsFromPlan returns one annotated screenshot per instruction", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  const frame = await surface.capture();
  const steps = guideStepsFromPlan(frame, {
    actions: [],
    guide: [
      { instruction: "Click Settings", x: 12, y: 10, kind: "circle" },
      { instruction: "Then open Display", x: 30, y: 18, kind: "arrow" },
    ],
  });
  assert.equal(steps.length, 2);
  assert.match(steps[0]?.instruction ?? "", /Settings/);
  assert.equal(steps[0]?.mimeType, "image/png");
  assert.notEqual(Buffer.from(steps[0]!.image).equals(Buffer.from(frame.bytes)), true);
});
