import assert from "node:assert/strict";
import test from "node:test";
import { isStableClickSelector, scaleComputerCoordinates } from "./browser-surface.js";

test("click memory accepts stable selectors and rejects positional selectors", () => {
  assert.equal(isStableClickSelector("#continue"), true);
  assert.equal(isStableClickSelector('[data-testid="continue"]'), true);
  assert.equal(isStableClickSelector('[role="button"][aria-label="Continue"]'), true);
  assert.equal(isStableClickSelector("button:nth-of-type(3)"), false);
  assert.equal(isStableClickSelector(""), false);
});

test("scales screenshot coordinates to the real browser viewport", () => {
  assert.deepEqual(scaleComputerCoordinates(480, 270, 960, 540, 1366, 768), { x: 683, y: 384 });
});

test("keeps full-size screenshot coordinates unchanged", () => {
  assert.deepEqual(scaleComputerCoordinates(1200, 700, 1366, 768, 1366, 768), { x: 1200, y: 700 });
});

test("clamps screenshot coordinates inside the browser viewport", () => {
  assert.deepEqual(scaleComputerCoordinates(9999, 9999, 960, 540, 1366, 768), { x: 1365, y: 767 });
});

import { BrowserComputerSurface } from "./browser-surface.js";
import type { ComputerUseConfig } from "./config.js";

function testConfig(): ComputerUseConfig {
  return {
    enabled: true, desktopEnabled: false, heavyApps: false, speed: "fastest",
    fps: 12, frameMaxWidth: 640, jpegQuality: 50, batchSize: 1,
    verifyEachAction: true, maxSteps: 5, liveViewTtlMs: 60_000,
    publicBaseUrl: "http://localhost:3000", display: "",
    screen: { width: 800, height: 600 },
  };
}

function mockPage(name: string) {
  const listeners = new Map<string, (page?: any) => void>();
  let closed = false;
  return {
    name,
    url: () => "https://" + name + ".example/",
    title: async () => name,
    content: async () => name,
    goto: async () => undefined,
    click: async () => undefined,
    mouse: { click: async () => undefined, wheel: async () => undefined },
    locator: () => ({ innerText: async () => name, click: async () => undefined }),
    screenshot: async () => Buffer.from(name),
    waitForTimeout: async () => undefined,
    close: async () => { closed = true; listeners.get("close")?.(); },
    isClosed: () => closed,
    bringToFront: async () => undefined,
    on: (event: string, listener: (page?: any) => void) => { listeners.set(event, listener); },
  };
}

test("tab switch changes the page used by Live View capture and observation", async () => {
  const first = mockPage("first");
  const second = mockPage("second");
  const context = {
    newPage: async () => first,
    pages: () => [first, second],
    on: () => undefined,
    close: async () => undefined,
  };
  const browser = { newContext: async () => context, close: async () => undefined };
  const surface = new BrowserComputerSurface(testConfig(), async () => ({
    chromium: { launch: async () => browser },
  }) as never);
  await surface.start();
  const liveFrames: string[] = [];
  const stopCast = await surface.startScreencast((frame) => {
    liveFrames.push(Buffer.from(frame.bytes).toString());
  });
  await surface.execute({ type: "tab_switch", index: 0 });
  const frame = await surface.capture();
  assert.equal(Buffer.from(frame.bytes).toString(), "first");
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(liveFrames.at(-1), "first");
  const observed = await surface.observeTree();
  assert.equal(observed.url, "https://first.example/");
  assert.match(observed.tree, /OPEN TABS/);
  assert.match(observed.tree, /"active":true/);
  await stopCast();
  await surface.stop();
});

test("tab close refuses to close the last tab and switches capture to remaining tab", async () => {
  const first = mockPage("first");
  const second = mockPage("second");
  let open = [first, second];
  const context = {
    newPage: async () => first,
    pages: () => open.filter((page) => !page.isClosed()),
    on: () => undefined,
    close: async () => undefined,
  };
  const browser = { newContext: async () => context, close: async () => undefined };
  const surface = new BrowserComputerSurface(testConfig(), async () => ({
    chromium: { launch: async () => browser },
  }) as never);
  await surface.start();
  await surface.execute({ type: "tab_switch", index: 1 });
  await surface.execute({ type: "tab_close" });
  assert.equal(Buffer.from((await surface.capture()).bytes).toString(), "first");
  await assert.rejects(surface.execute({ type: "tab_close" }), /last browser tab/);
  await surface.stop();
});
