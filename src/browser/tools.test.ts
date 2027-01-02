import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrowserProfileStore } from "./profile-store.js";
import { BrowserProfileSessionManager } from "./profile-sessions.js";
import { createBrowserTools } from "./tools.js";
import type { BrowserPage, BrowserRuntime, BrowserSession } from "./runtime.js";

function setup() {
  let launchCount = 0;
  let sessionCloseCount = 0;
  let pageCloseCount = 0;
  let pageCounter = 0;
  const makePage = (id: string) => {
    let currentUrl = "about:blank";
    let pageText = "";
    return {
    id,
    url: async () => currentUrl,
    title: async () => "",
    content: async () => pageText,
    state: async () => ({ url: currentUrl, title: "", text: pageText, elements: [] }),
    goto: async (url: string) => { currentUrl = url; },
    click: async () => { pageText = "Action completed"; },
    type: async () => {},
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async () => {},
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => "",
    close: async () => { pageCloseCount++; },
  } satisfies BrowserPage;
  };
  const runtime = {
    launch: async () => {
      launchCount++;
      return {
        id: "session-1",
        newPage: async () => makePage("page-" + (++pageCounter)),
        close: async () => { sessionCloseCount++; },
      } satisfies BrowserSession;
    },
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime);
  const tool = (name: string) => {
    const found = tools.find((item) => item.name === name);
    assert.ok(found, "missing browser tool " + name);
    return found;
  };
  return {
    tool,
    counts: () => ({ launchCount, sessionCloseCount, pageCloseCount }),
  };
}

test("browser.open accepts url and navigates with goto semantics", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({ url: "https://google.com/" }, {} as never) as { pageId: string; url: string };
  assert.equal(opened.url, "https://google.com/");
  const viaHref = await harness.tool("browser.open").execute({ href: "https://example.com/" }, {} as never) as { url: string };
  assert.equal(viaHref.url, "https://example.com/");
});

test("browser.click returns settled post-action page evidence", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({ url: "https://example.com/" }, {} as never) as { pageId: string };
  const clicked = await harness.tool("browser.click").execute({ pageId: opened.pageId, selector: "button" }, {} as never) as { content: string; url: string };
  assert.equal(clicked.url, "https://example.com/");
  assert.match(clicked.content, /Action completed/);
});

test("browser.goto and browser.navigate accept snake-case page_id", async () => {
  for (const name of ["browser.goto", "browser.navigate"]) {
    const harness = setup();
    const opened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
    const result = await harness.tool(name).execute({ page_id: opened.pageId, url: "https://example.com/" }, {} as never) as { url: string };
    assert.equal(result.url, "https://example.com/");
  }
});

test("browser.observe and other page tools accept snake-case page_id", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
  await harness.tool("browser.goto").execute({ pageId: opened.pageId, url: "https://example.com/" }, {} as never);
  const observed = await harness.tool("browser.observe").execute({ page_id: opened.pageId }, {} as never) as { url: string };
  assert.equal(observed.url, "https://example.com/");
  await harness.tool("browser.click").execute({ page_id: opened.pageId, selector: "button" }, {} as never);
  await harness.tool("browser.close").execute({ page_id: opened.pageId }, {} as never);
});

test("browser page tools accept page_id for click, type, action, screenshot, observe, goto and close", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
  await harness.tool("browser.goto").execute({ page_id: opened.pageId, url: "https://example.com/" }, {} as never);
  await harness.tool("browser.click").execute({ page_id: opened.pageId, selector: "button" }, {} as never);
  await harness.tool("browser.type").execute({ page_id: opened.pageId, selector: "input", text: "hello" }, {} as never);
  await harness.tool("browser.action").execute({ page_id: opened.pageId, action: "reload" }, {} as never);
  const shot = await harness.tool("browser.screenshot").execute({ page_id: opened.pageId }, {} as never) as { imageBase64: string };
  assert.equal(typeof shot.imageBase64, "string");
  const observed = await harness.tool("browser.observe").execute({ page_id: opened.pageId }, {} as never) as { url: string };
  assert.equal(observed.url, "https://example.com/");
  const closed = await harness.tool("browser.close").execute({ page_id: opened.pageId }, {} as never);
  assert.deepEqual(closed, { ok: true, closed: "page", pageId: opened.pageId });
});

test("browser tools report missing page, selector and closed session errors", async () => {
  const harness = setup();
  const clicked = await harness.tool("browser.click").execute({ selector: "button" }, {} as never) as { ok: boolean; pageId: string };
  assert.equal(clicked.ok, true);
  assert.equal(typeof clicked.pageId, "string");
  const opened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
  await assert.rejects(harness.tool("browser.click").execute({ pageId: opened.pageId }, {} as never), /non-empty selector/);
  const fallback = await harness.tool("browser.observe").execute({ pageId: "missing-page" }, {} as never) as { pageId: string };
  assert.equal(fallback.pageId, opened.pageId);
  const templated = await harness.tool("browser.observe").execute({ pageId: "{{steps.open-google.pageId}}" }, {} as never) as { pageId: string };
  assert.equal(templated.pageId, opened.pageId);
  await harness.tool("browser.close").execute({}, {} as never);
  await assert.rejects(harness.tool("browser.observe").execute({ pageId: opened.pageId }, {} as never), /session is closed/);
});

test("page-scoped browser tools default to the active page when pageId is omitted", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({ url: "https://example.com/" }, {} as never) as { pageId: string };
  const typed = await harness.tool("browser.type").execute({ selector: "input", text: "weather in Rayong" }, {} as never) as { pageId: string };
  assert.equal(typed.pageId, opened.pageId);
  const observed = await harness.tool("browser.observe").execute({}, {} as never) as { pageId: string; url: string };
  assert.equal(observed.pageId, opened.pageId);
  const navigated = await harness.tool("browser.goto").execute({ url: "https://example.com/search" }, {} as never) as { pageId: string; url: string };
  assert.equal(navigated.pageId, opened.pageId);
  assert.equal(navigated.url, "https://example.com/search");
});

test("concurrent browser.open calls launch a single session", async () => {
  let launchCount = 0;
  let pageCounter = 0;
  const runtime = {
    launch: async () => {
      launchCount++;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        id: "session-concurrent",
        newPage: async () => ({
          id: "page-" + (++pageCounter),
          url: async () => "about:blank",
          title: async () => "",
          content: async () => "",
          goto: async () => {},
          click: async () => {},
          type: async () => {},
          select: async () => {},
          scroll: async () => {},
          wait: async () => {},
          press: async () => {},
          back: async () => {},
          forward: async () => {},
          reload: async () => {},
          screenshot: async () => "",
          close: async () => {},
        } satisfies BrowserPage),
        close: async () => {},
      } satisfies BrowserSession;
    },
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime);
  const open = tools.find((item) => item.name === "browser.open")!;
  const opened = await Promise.all([
    open.execute({}, {} as never),
    open.execute({}, {} as never),
  ]) as Array<{ pageId: string }>;
  const first = opened[0];
  const second = opened[1];
  assert.ok(first);
  assert.ok(second);
  assert.equal(launchCount, 1);
  assert.notEqual(first.pageId, second.pageId);
});

test("browser.open relaunches after the previous session disconnects", async () => {
  let launches = 0;
  let closed = false;
  const runtime = {
    launch: async () => {
      launches++;
      closed = false;
      const id = "session-" + launches;
      return {
        id,
        isClosed: () => closed,
        newPage: async () => ({
          id: "page-" + launches,
          url: async () => "about:blank",
          title: async () => "",
          content: async () => "",
          goto: async () => {},
          click: async () => {},
          type: async () => {},
          select: async () => {},
          scroll: async () => {},
          wait: async () => {},
          press: async () => {},
          back: async () => {},
          forward: async () => {},
          reload: async () => {},
          screenshot: async () => "",
          close: async () => {},
        } satisfies BrowserPage),
        close: async () => { closed = true; },
      } satisfies BrowserSession;
    },
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime);
  const open = tools.find((item) => item.name === "browser.open")!;
  const observe = tools.find((item) => item.name === "browser.observe")!;
  const first = await open.execute({}, {} as never) as { pageId: string };
  closed = true;
  await assert.rejects(observe.execute({ pageId: first.pageId }, {} as never), /session is closed/);
  const second = await open.execute({}, {} as never) as { pageId: string };
  assert.equal(launches, 2);
  assert.notEqual(second.pageId, first.pageId);
});

test("browser.close closes only the requested page when pageId is provided", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
  const result = await harness.tool("browser.close").execute({ pageId: opened.pageId }, {} as never);
  assert.deepEqual(result, { ok: true, closed: "page", pageId: opened.pageId });
  assert.deepEqual(harness.counts(), { launchCount: 1, sessionCloseCount: 0, pageCloseCount: 1 });
});

test("browser.close without pageId closes the session and resets it for reuse", async () => {
  const harness = setup();
  const opened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
  const result = await harness.tool("browser.close").execute({}, {} as never);
  assert.deepEqual(result, { ok: true, closed: "session" });
  assert.deepEqual(harness.counts(), { launchCount: 1, sessionCloseCount: 1, pageCloseCount: 0 });
  const reopened = await harness.tool("browser.open").execute({}, {} as never) as { pageId: string };
  assert.notEqual(reopened.pageId, opened.pageId);
  assert.equal(harness.counts().launchCount, 2);
});


test("browser.close removes a page handle even when the runtime close fails", async () => {
  const runtime = {
    launch: async () => ({
      id: "session-failure",
      newPage: async () => ({
        id: "page-failure",
        url: async () => "about:blank",
        title: async () => "",
        content: async () => "",
        goto: async () => {},
        click: async () => {},
        type: async () => {},
        select: async () => {},
        scroll: async () => {},
        wait: async () => {},
        press: async () => {},
        back: async () => {},
        forward: async () => {},
        reload: async () => {},
        screenshot: async () => "",
        close: async () => { throw new Error("page close failed"); },
      } satisfies BrowserPage),
      close: async () => {},
    } satisfies BrowserSession),
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime);
  const open = tools.find((item) => item.name === "browser.open")!;
  const close = tools.find((item) => item.name === "browser.close")!;
  const observe = tools.find((item) => item.name === "browser.observe")!;
  await open.execute({}, {} as never);
  await assert.rejects(close.execute({ pageId: "page-failure" }, {} as never), /page close failed/);
  const observed = await observe.execute({}, {} as never) as { pageId: string };
  assert.equal(typeof observed.pageId, "string");
});

test("browser.close clears a broken session handle even when session close fails", async () => {
  let launches = 0;
  const runtime = {
    launch: async () => {
      launches++;
      return {
        id: "session-" + launches,
        newPage: async () => ({
          id: "page-" + launches,
          url: async () => "about:blank",
          title: async () => "",
          content: async () => "",
          goto: async () => {},
          click: async () => {},
          type: async () => {},
          select: async () => {},
          scroll: async () => {},
          wait: async () => {},
          press: async () => {},
          back: async () => {},
          forward: async () => {},
          reload: async () => {},
          screenshot: async () => "",
          close: async () => {},
        } satisfies BrowserPage),
        close: async () => { if (launches === 1) throw new Error("session close failed"); },
      } satisfies BrowserSession;
    },
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime);
  const open = tools.find((item) => item.name === "browser.open")!;
  const close = tools.find((item) => item.name === "browser.close")!;
  await open.execute({}, {} as never);
  await assert.rejects(close.execute({}, {} as never), /session close failed/);
  await open.execute({}, {} as never);
  assert.equal(launches, 2);
});


test("run-scoped browser cleanup closes the session even when the model never calls browser.close", async () => {
  let cleanup: (() => Promise<void>) | undefined;
  let launches = 0;
  let closes = 0;
  const runtime = {
    launch: async () => {
      launches++;
      return {
        id: "cleanup-session",
        newPage: async () => ({
          id: "cleanup-page",
          url: async () => "about:blank",
          title: async () => "",
          content: async () => "",
          goto: async () => {},
          click: async () => {},
          type: async () => {},
          select: async () => {},
          scroll: async () => {},
          wait: async () => {},
          press: async () => {},
          back: async () => {},
          forward: async () => {},
          reload: async () => {},
          screenshot: async () => "",
          close: async () => {},
        } satisfies BrowserPage),
        close: async () => { closes++; },
      } satisfies BrowserSession;
    },
  } satisfies BrowserRuntime;
  const tools = createBrowserTools(runtime, (dispose) => { cleanup = dispose; });
  await tools.find((item) => item.name === "browser.open")!.execute({}, {} as never);
  assert.equal(launches, 1);
  assert.ok(cleanup);
  await cleanup!();
  assert.equal(closes, 1);
  // Cleanup is idempotent and must not close the same browser twice.
  await cleanup!();
  assert.equal(closes, 1);
});

test("browser.login keeps the authenticated session available across Brain runs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-browser-login-"));
  try {
    const store = new BrowserProfileStore(root);
    const launchOptions: Array<{ profileDirectory?: string; headless?: boolean } | undefined> = [];
    let closeCount = 0;
    const runtime: BrowserRuntime = {
      launch: async (options) => {
        launchOptions.push(options);
        return {
          id: "persistent-session",
          newPage: async () => ({
            id: "persistent-page",
            url: async () => "https://example.com/",
            title: async () => "Example",
            content: async () => "",
            goto: async () => {},
            click: async () => {},
            type: async () => {},
            select: async () => {},
            scroll: async () => {},
            wait: async () => {},
            press: async () => {},
            back: async () => {},
            forward: async () => {},
            reload: async () => {},
            screenshot: async () => "",
            close: async () => {},
          }),
          close: async () => { closeCount++; },
        };
      },
    };
    const manager = new BrowserProfileSessionManager(store, () => runtime);
    let cleanup: (() => Promise<void>) | undefined;
    const firstRun = createBrowserTools(runtime, (dispose) => { cleanup = dispose; }, { profileSessions: manager, ownerId: "principal-a", allowLogin: true });
    const tool = (tools: typeof firstRun, name: string) => {
      const found = tools.find((item) => item.name === name);
      assert.ok(found, "missing browser tool " + name);
      return found;
    };
    const result = await tool(firstRun, "browser.login").execute({ url: "https://example.com/login" }, {} as never) as {
      profileId: string; loginHandoff: string;
    };
    assert.ok(result.profileId);
    assert.match(result.loginHandoff, /visible browser window/);
    assert.equal(launchOptions.length, 1);
    assert.equal(launchOptions[0]?.headless, false);
    assert.ok(launchOptions[0]?.profileDirectory);
    const listed = await tool(firstRun, "browser.profile.list").execute({}, {} as never) as { profiles: Array<Record<string, unknown>> };
    assert.equal(listed.profiles.length, 1);
    assert.equal("directory" in listed.profiles[0]!, false);

    // Brain run cleanup must not close a user-owned persistent login window.
    await cleanup!();
    assert.equal(closeCount, 0);

    // A later Brain run reuses the same authenticated context instead of
    // launching a second Chromium process against the locked profile directory.
    const secondRun = createBrowserTools(runtime, undefined, { profileSessions: manager, ownerId: "principal-a", allowLogin: true });
    await tool(secondRun, "browser.open").execute({ profileId: result.profileId }, {} as never);
    assert.equal(launchOptions.length, 1);
    await assert.rejects(tool(createBrowserTools(runtime, undefined, { profileSessions: manager, ownerId: "principal-b", allowLogin: true }), "browser.open").execute({ profileId: result.profileId }, {} as never));
    await tool(secondRun, "browser.profile.revoke").execute({ profileId: result.profileId }, {} as never);
    assert.equal(closeCount, 1);
    await assert.rejects(store.get("principal-a", result.profileId));
    await manager.closeAll();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("browser.type pressEnter submits after filling and browser.search types then presses Enter", async () => {
  const calls: string[] = [];
  const page = {
    id: "page-search",
    url: async () => "https://google.com/",
    title: async () => "Google",
    content: async () => "",
    goto: async () => {},
    click: async () => {},
    type: async (selector: string, text: string) => { calls.push("type:" + selector + ":" + text); },
    fill: async (selector: string, text: string) => { calls.push("fill:" + selector + ":" + text); },
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async (selector: string, key: string) => { calls.push("press:" + selector + ":" + key); },
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => "",
    close: async () => {},
  };
  const tools = createBrowserTools({
    launch: async () => ({
      id: "session-search",
      newPage: async () => page,
      close: async () => {},
    }),
  });
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  await tool("browser.open").execute({}, {} as never);
  await tool("browser.type").execute({ selector: "textarea[name=q]", text: "weather in Rayong", pressEnter: true }, {} as never);
  await tool("browser.search").execute({ query: "weather in Rayong" }, {} as never);
  assert.equal(calls.some((item) => item.startsWith("type:textarea[name=q]:weather in Rayong")), true);
  assert.equal(calls.filter((item) => item.endsWith(":Enter")).length >= 2, true);
});
