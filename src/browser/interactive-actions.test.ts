import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserTools } from "./tools.js";
import type { BrowserPage, BrowserRuntime, BrowserSession } from "./runtime.js";
import { isBrowserHostAllowed } from "./runtime.js";

function setup() {
  const calls: string[] = [];
  const page: BrowserPage = {
    id: "page-1",
    url: async () => "https://example.com/",
    title: async () => "Example",
    content: async () => "<html><body>Hello</body></html>",
    goto: async () => {},
    click: async (selector) => { calls.push("click:" + selector); },
    type: async (selector, text) => { calls.push("type:" + selector + ":" + text); },
    fill: async (selector, text) => { calls.push("fill:" + selector + ":" + text); },
    hover: async (target) => { calls.push("hover:" + (target.selector ?? target.text ?? "xy")); },
    clickTarget: async (target) => { calls.push("clickTarget:" + (target.selector ?? target.text ?? `${target.x},${target.y}`)); },
    typeTarget: async (target, text) => { calls.push("typeTarget:" + (target.selector ?? "") + ":" + text); },
    select: async () => { calls.push("select"); },
    scroll: async () => { calls.push("scroll"); },
    wait: async () => { calls.push("wait"); },
    press: async () => { calls.push("press"); },
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => "",
    close: async () => {},
    state: async () => ({ url: "https://example.com/", title: "Example", text: "Hello", elements: ["Hello"] }),
    setDialogAction: (action) => { calls.push("dialog:" + action); },
  };
  const runtime = {
    launch: async () => ({
      id: "session-1",
      newPage: async () => page,
      close: async () => {},
      pages: () => [page],
    } satisfies BrowserSession),
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime);
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  return { calls, tool };
}

test("browser tools support fill, hover, coordinate click, dialogs and return page state", async () => {
  const h = setup();
  await h.tool("browser.open").execute({}, {} as never);
  const filled = await h.tool("browser.fill").execute({ pageId: "page-1", selector: "#email", text: "a@example.com" }, {} as never) as { url: string; title: string };
  assert.equal(filled.url, "https://example.com/");
  assert.equal(filled.title, "Example");
  await h.tool("browser.hover").execute({ pageId: "page-1", selector: "button" }, {} as never);
  await h.tool("browser.click").execute({ pageId: "page-1", x: 12, y: 34 }, {} as never);
  await h.tool("browser.action").execute({ pageId: "page-1", action: "dialog", value: "accept" }, {} as never);
  await h.tool("browser.action").execute({ pageId: "page-1", action: "press", value: "Enter" }, {} as never);
  assert.deepEqual(h.calls, [
    "fill:#email:a@example.com",
    "hover:button",
    "clickTarget:12,34",
    "dialog:accept",
    "press",
  ]);
});

test("empty SOFIA_ALLOWED_HOSTS still allows any public host", () => {
  assert.equal(isBrowserHostAllowed("example.com", []), true);
  assert.equal(isBrowserHostAllowed("google.com", ["*"]), true);
  assert.equal(isBrowserHostAllowed("google.com", ["any"]), true);
  assert.equal(isBrowserHostAllowed("cdn.example.com", ["example.com"]), true);
  assert.equal(isBrowserHostAllowed("evil.test", ["example.com"]), false);
});
