import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { connect as connectTcp } from "node:net";
import test from "node:test";
import {
  assertSafeBrowserUrl,
  BROWSER_DISCONNECTED_MESSAGE,
  chromiumContainerLaunchArgs,
  clickWithFallback,
  fillWithFallback,
  pressWithFallback,
  createBrowserEgressProxy,
  createBrowserRouteHandler,
  isBrowserHostAllowed,
  PlaywrightBrowserRuntime,
  resolvePublicHostAddress,
  type PlaywrightLocatorHandle,
  type PlaywrightModule,
  type PlaywrightPageHandle,
} from "./runtime.js";

test("browser URL policy allows public HTTP(S) destinations", () => {
  assert.equal(assertSafeBrowserUrl("https://example.com/path").hostname, "example.com");
  assert.equal(assertSafeBrowserUrl("http://8.8.8.8/").hostname, "8.8.8.8");
  assert.equal(assertSafeBrowserUrl("http://[2606:4700:4700::1111]/").hostname, "[2606:4700:4700::1111]");
});

test("browser URL policy rejects non-web schemes and URL credentials", () => {
  for (const url of ["file:///etc/passwd", "data:text/html,hello", "javascript:alert(1)", "https://user:pass@example.com"]) {
    assert.throws(() => assertSafeBrowserUrl(url), /only supports HTTP and HTTPS|embedded URL credentials/);
  }
});

test("browser URL policy rejects local, private and metadata destinations", () => {
  for (const url of [
    "http://localhost", "http://service.local", "http://api.internal",
    "http://127.0.0.1", "http://10.1.2.3", "http://172.16.0.1",
    "http://192.0.0.1", "http://192.0.0.9", "http://192.0.0.10", "http://192.0.0.255", "http://192.31.196.1", "http://192.52.193.1",
    "http://192.168.1.1", "http://192.88.99.1", "http://192.175.48.1", "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1", "http://2130706433", "http://0x7f000001", "http://0177.0.0.1",
    "http://[::1]", "http://[fd00::1]",
    "http://[64:ff9b::a00:1]", "http://[64:ff9b:1::a00:1]",
    "http://metadata.google.internal", "http://metadata",
    "http://host.test", "http://host.example", "http://host.invalid",
    "http://[2001:0::1]", "http://[2001:100::1]", "http://[2002:c0a8:101::1]", "http://[3fff::1]",
  ]) {
    assert.throws(() => assertSafeBrowserUrl(url), /local or internal|private or non-public/);
  }
});


test("browser URL policy rejects non-standard web ports", () => {
  for (const url of ["http://example.com:8080/", "https://example.com:8443/", "http://example.com:443/"]) {
    assert.throws(() => assertSafeBrowserUrl(url), /standard HTTP port 80 and HTTPS port 443/);
  }
});

test("pinned browser resolver rejects private literals and preserves public IP literals", async () => {
  await assert.rejects(() => resolvePublicHostAddress("127.0.0.1"), /private or non-public IP/);
  await assert.rejects(() => resolvePublicHostAddress("169.254.169.254"), /private or non-public IP/);
  assert.equal(await resolvePublicHostAddress("8.8.8.8"), "8.8.8.8");
});

test("browser egress proxy blocks HTTP requests to private IP literals", async () => {
  const proxy = await createBrowserEgressProxy();
  const address = new URL(proxy.url);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest({
        host: address.hostname,
        port: Number(address.port),
        method: "GET",
        path: "http://127.0.0.1/",
        headers: { host: "127.0.0.1" },
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      });
      request.once("error", reject);
      request.end();
    });
    assert.equal(status, 403);
  } finally {
    await proxy.close();
  }
});

test("browser egress proxy blocks CONNECT requests to private IP literals", async () => {
  const proxy = await createBrowserEgressProxy();
  const address = new URL(proxy.url);
  try {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connectTcp(Number(address.port), address.hostname);
      let output = "";
      const timer = setTimeout(() => socket.destroy(new Error("Timed out waiting for proxy policy response.")), 3000);
      socket.once("connect", () => socket.write("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n"));
      socket.on("data", (chunk) => {
        output += chunk.toString("utf8");
        if (output.includes("\r\n\r\n")) {
          clearTimeout(timer);
          socket.destroy();
          resolve(output);
        }
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    assert.match(response, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await proxy.close();
  }
});

test("browser host allowlist matches exact hosts and subdomains only", () => {
  assert.equal(isBrowserHostAllowed("example.com", []), true);
  assert.equal(isBrowserHostAllowed("example.com", ["example.com"]), true);
  assert.equal(isBrowserHostAllowed("www.example.com", ["example.com"]), true);
  assert.equal(isBrowserHostAllowed("example.com", ["www.example.com"]), false);
  assert.equal(isBrowserHostAllowed("notexample.com", ["example.com"]), false);
  assert.equal(isBrowserHostAllowed("example.com.evil.test", ["example.com"]), false);
  assert.equal(isBrowserHostAllowed("8.8.8.8", ["8.8.8.8"]), true);
  assert.equal(isBrowserHostAllowed("1.8.8.8", ["8.8.8.8"]), false);
});

test("chromium container launch args avoid /dev/shm crashes and only drop sandbox as root", () => {
  assert.deepEqual(chromiumContainerLaunchArgs(1000), [
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-dev-shm-usage",
  ]);
  assert.equal(chromiumContainerLaunchArgs(0).includes("--no-sandbox"), true);
  assert.equal(chromiumContainerLaunchArgs(1000).includes("--no-sandbox"), false);
});

async function proxyHttp(proxyUrl: string, targetUrl: string): Promise<{ status: number; body: string }> {
  const address = new URL(proxyUrl);
  return await new Promise((resolve, reject) => {
    const request = httpRequest({
      host: address.hostname,
      port: Number(address.port),
      method: "GET",
      path: targetUrl,
      headers: { host: new URL(targetUrl).host },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      response.once("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.setTimeout(1500, () => request.destroy(new Error("Timed out waiting for HTTP proxy response.")));
    request.once("error", reject);
    request.end();
  });
}

async function proxyConnect(proxyUrl: string, hostPort: string): Promise<string> {
  const address = new URL(proxyUrl);
  return await new Promise((resolve, reject) => {
    const socket = connectTcp(Number(address.port), address.hostname);
    let output = "";
    const timer = setTimeout(() => {
      socket.destroy();
      if (output) resolve(output);
      else reject(new Error("Timed out waiting for CONNECT proxy response."));
    }, 4000);
    socket.once("connect", () => socket.write("CONNECT " + hostPort + " HTTP/1.1\r\nHost: " + hostPort + "\r\n\r\n"));
    socket.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (output.includes("\r\n\r\n")) {
        clearTimeout(timer);
        socket.destroy();
        resolve(output);
      }
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test("browser egress proxy enforces allowedHosts on HTTP requests", async () => {
  const proxy = await createBrowserEgressProxy(["example.com"]);
  try {
    const blocked = await proxyHttp(proxy.url, "http://8.8.8.8/");
    assert.equal(blocked.status, 403);
    assert.match(blocked.body, /not allowlisted/);
  } finally {
    await proxy.close();
  }

  const openProxy = await createBrowserEgressProxy(["8.8.8.8"]);
  try {
    const allowed = await proxyHttp(openProxy.url, "http://8.8.8.8/").catch((error: unknown) => ({
      status: 0,
      body: error instanceof Error ? error.message : String(error),
    }));
    assert.notEqual(allowed.status, 403);
    assert.doesNotMatch(allowed.body, /not allowlisted/);
  } finally {
    await openProxy.close();
  }

  const privateProxy = await createBrowserEgressProxy(["127.0.0.1"]);
  try {
    const blockedPrivate = await proxyHttp(privateProxy.url, "http://127.0.0.1/");
    assert.equal(blockedPrivate.status, 403);
    assert.match(blockedPrivate.body, /local or internal|private or non-public/);
  } finally {
    await privateProxy.close();
  }
});

test("browser egress proxy enforces allowedHosts on HTTPS CONNECT", async () => {
  const proxy = await createBrowserEgressProxy(["example.com"]);
  try {
    const blocked = await proxyConnect(proxy.url, "8.8.8.8:443");
    assert.match(blocked, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await proxy.close();
  }

  const openProxy = await createBrowserEgressProxy(["8.8.8.8"]);
  try {
    const allowed = await proxyConnect(openProxy.url, "8.8.8.8:443").catch((error: unknown) => error instanceof Error ? error.message : String(error));
    assert.doesNotMatch(allowed, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await openProxy.close();
  }

  const privateProxy = await createBrowserEgressProxy(["127.0.0.1"]);
  try {
    const blockedPrivate = await proxyConnect(privateProxy.url, "127.0.0.1:443");
    assert.match(blockedPrivate, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await privateProxy.close();
  }
});

test("browser context.route enforces allowedHosts and keeps SSRF blocking", async () => {
  const invoke = async (allowedHosts: string[], url: string) => {
    let continued = false;
    let aborted = false;
    await createBrowserRouteHandler(allowedHosts)({
      request: () => ({ url: () => url }),
      continue: async () => { continued = true; },
      abort: async () => { aborted = true; },
    });
    return { continued, aborted };
  };

  assert.deepEqual(await invoke(["example.com"], "https://8.8.8.8/"), { continued: false, aborted: true });
  assert.deepEqual(await invoke(["8.8.8.8"], "https://8.8.8.8/"), { continued: true, aborted: false });
  assert.deepEqual(await invoke([], "https://8.8.8.8/"), { continued: true, aborted: false });
  assert.deepEqual(await invoke(["127.0.0.1"], "http://127.0.0.1/"), { continued: false, aborted: true });
});

function createMockPlaywright(options: { hangGoto?: boolean } = {}) {
  let launches = 0;
  const disconnectListeners: Array<() => void> = [];
  const page = {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    url: () => "https://example.com/",
    title: async () => "Example",
    content: async () => "<html></html>",
    goto: async () => {
      if (options.hangGoto) await new Promise(() => undefined);
    },
    locator: () => ({
      click: async () => {},
      fill: async () => {},
      selectOption: async () => [],
      press: async () => {},
    }),
    mouse: { wheel: async () => {} },
    waitForTimeout: async () => {},
    goBack: async () => undefined,
    goForward: async () => undefined,
    reload: async () => undefined,
    screenshot: async () => Buffer.from("png"),
    close: async () => {},
  };
  const context = {
    browser: () => browser,
    newPage: async () => page,
    route: async () => {},
    close: async () => {},
  };
  const browser = {
    on: (event: "disconnected", listener: () => void) => {
      if (event === "disconnected") disconnectListeners.push(listener);
    },
    newContext: async () => context,
    close: async () => {
      for (const listener of disconnectListeners) listener();
    },
  };
  const playwright: PlaywrightModule = {
    chromium: {
      launch: async () => {
        launches++;
        return browser;
      },
      launchPersistentContext: async () => context,
    },
  };
  return {
    playwright,
    launches: () => launches,
    disconnect: () => {
      for (const listener of disconnectListeners) listener();
    },
  };
}

test("disconnected browser fails in-flight work and the next launch starts cleanly", async () => {
  const first = createMockPlaywright({ hangGoto: true });
  const runtime = new PlaywrightBrowserRuntime({
    loadPlaywright: async () => first.playwright,
  });
  const session = await runtime.launch();
  const page = await session.newPage();
  const hanging = page.goto("https://example.com/");
  first.disconnect();
  await assert.rejects(hanging, new RegExp(BROWSER_DISCONNECTED_MESSAGE));
  assert.equal(session.isClosed?.(), true);
  await assert.rejects(session.newPage(), /disconnected unexpectedly|session is closed/);

  const second = createMockPlaywright();
  const relaunched = new PlaywrightBrowserRuntime({
    loadPlaywright: async () => second.playwright,
  });
  const next = await relaunched.launch();
  const nextPage = await next.newPage();
  await nextPage.goto("https://example.com/");
  assert.equal(await nextPage.url(), "https://example.com/");
  await next.close();
  assert.equal(second.launches(), 1);
});

test("browser egress proxy CONNECT tunnel survives ECONNRESET without crashing", async () => {
  const proxy = await createBrowserEgressProxy();
  const address = new URL(proxy.url);
  const crashes: unknown[] = [];
  const onCrash = (error: unknown) => { crashes.push(error); };
  process.on("uncaughtException", onCrash);
  process.on("unhandledRejection", onCrash);
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = connectTcp(Number(address.port), address.hostname);
      const timer = setTimeout(() => {
        socket.destroy();
        resolve();
      }, 2500);
      socket.once("connect", () => {
        socket.write("CONNECT 8.8.8.8:443 HTTP/1.1\r\nHost: 8.8.8.8:443\r\n\r\n");
      });
      socket.on("data", () => {
        socket.resetAndDestroy();
      });
      socket.once("error", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("timeout", () => reject(new Error("proxy CONNECT timed out")));
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    assert.equal(crashes.length, 0, "proxy CONNECT reset must not crash the process");
    const blocked = await proxyConnect(proxy.url, "127.0.0.1:443");
    assert.match(blocked, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    process.removeListener("uncaughtException", onCrash);
    process.removeListener("unhandledRejection", onCrash);
    await proxy.close();
  }
});

function strictSearchLocator(actions: string[]): PlaywrightLocatorHandle {
  const visible: PlaywrightLocatorHandle = {
    click: async () => { actions.push("click-visible"); },
    fill: async (text: string) => { actions.push("fill-visible:" + text); },
    press: async (key: string) => { actions.push("press-visible:" + key); },
    isVisible: async () => true,
    isEnabled: async () => true,
  };
  return {
    click: async () => {
      throw new Error("locator.click: Error: strict mode violation: locator resolved to 2 elements");
    },
    fill: async () => {
      throw new Error("locator.fill: Error: strict mode violation: locator(\"textarea[name='q'], input[name='q'], input[type='search'], input[name='search'], input[type='text']\") resolved to 2 elements");
    },
    press: async () => {
      throw new Error("locator.press: Error: strict mode violation: locator(\"textarea[name='q'], input[name='q'], input[type='search'], input[name='search'], input[type='text']\") resolved to 2 elements");
    },
    filter: () => ({
      ...visible,
      first: () => visible,
    }),
    first: () => visible,
  };
}

test("fill and press fall back to the first visible enabled search box after a strict mode violation", async () => {
  const actions: string[] = [];
  const locator = strictSearchLocator(actions);
  const searchbox: PlaywrightLocatorHandle = {
    click: async () => { actions.push("click-searchbox"); },
    fill: async (text: string) => { actions.push("fill-searchbox:" + text); },
    press: async (key: string) => { actions.push("press-searchbox:" + key); },
    isVisible: async () => true,
    isEnabled: async () => true,
  };
  const page = {
    locator: () => locator,
    getByRole: (role: string) => role === "searchbox" || role === "combobox"
      ? { ...searchbox, first: () => searchbox, filter: () => ({ ...searchbox, first: () => searchbox }) }
      : locator,
    mouse: { wheel: async () => {} },
  } as unknown as PlaywrightPageHandle;

  const selector = "textarea[name='q'], input[name='q'], input[type='search'], input[name='search'], input[type='text']";
  await fillWithFallback(page, { selector }, "__nichchaphxt", (handle, target) => handle.locator(target.selector || "body"));
  await pressWithFallback(page, selector, "Enter");
  assert.deepEqual(actions, ["fill-searchbox:__nichchaphxt", "press-searchbox:Enter"]);
});

test("ambiguous non-search fields are not filled or pressed by guessing", async () => {
  const actions: string[] = [];
  const locator: PlaywrightLocatorHandle = {
    click: async () => { throw new Error("strict mode violation: locator resolved to 2 elements"); },
    fill: async () => { throw new Error("strict mode violation: locator resolved to 2 elements"); },
    press: async () => { throw new Error("strict mode violation: locator resolved to 2 elements"); },
    isVisible: async () => true,
    isEnabled: async () => true,
    first: () => locator,
    filter: () => locator,
  };
  const page = {
    locator: () => locator,
    getByRole: () => locator,
    mouse: { wheel: async () => {} },
  } as unknown as PlaywrightPageHandle;
  const selector = "input[type='text']";
  await assert.rejects(
    fillWithFallback(page, { selector }, "wrong-field", (handle, target) => handle.locator(target.selector || "body")),
    /strict mode violation/,
  );
  await assert.rejects(pressWithFallback(page, selector, "Enter"), /strict mode violation/);
  assert.deepEqual(actions, []);
});

test("click recovery does not choose an arbitrary visible match after a strict mode violation", async () => {
  const clicks: string[] = [];
  const locator: PlaywrightLocatorHandle = {
    click: async () => { throw new Error("strict mode violation: locator resolved to 2 elements"); },
    fill: async () => {},
    press: async () => {},
    count: async () => 2,
    nth: () => ({ click: async () => { clicks.push("wrong"); }, fill: async () => {}, press: async () => {} }),
  };
  const page = { locator: () => locator, mouse: { wheel: async () => {} } } as unknown as PlaywrightPageHandle;
  await assert.rejects(
    () => clickWithFallback(page, { selector: 'input[name="btnK"]' }, (handle, target) => handle.locator(target.selector || "body")),
    /strict mode violation/,
  );
  assert.deepEqual(clicks, []);
});

test("click recovery re-identifies a stale selector by one exact semantic match", async () => {
  const actions: string[] = [];
  const stale: PlaywrightLocatorHandle = { click: async () => { throw new Error("element is not attached to the DOM"); }, fill: async () => {}, press: async () => {} };
  const fresh: PlaywrightLocatorHandle = {
    click: async () => { actions.push("fresh-semantic-click"); }, fill: async () => {}, press: async () => {},
    count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
  };
  const page = {
    locator: () => stale,
    getByRole: (_role: string, options?: Record<string, unknown>) => { assert.deepEqual(options, { name: "Continue", exact: true }); return fresh; },
    mouse: { wheel: async () => {} },
  } as unknown as PlaywrightPageHandle;
  await clickWithFallback(page, { selector: "#old-button", role: "button", name: "Continue" }, (handle, target) => handle.locator(target.selector || "body"));
  assert.deepEqual(actions, ["fresh-semantic-click"]);
});

test("click recovery refuses ambiguous semantic matches after a page change", async () => {
  const actions: string[] = [];
  const stale: PlaywrightLocatorHandle = { click: async () => { throw new Error("element is not attached to the DOM"); }, fill: async () => {}, press: async () => {} };
  const ambiguous: PlaywrightLocatorHandle = {
    click: async () => { actions.push("wrong-click"); }, fill: async () => {}, press: async () => {},
    count: async () => 2, isVisible: async () => true, isEnabled: async () => true,
  };
  const page = { locator: () => stale, getByRole: () => ambiguous, mouse: { wheel: async () => {} } } as unknown as PlaywrightPageHandle;
  await assert.rejects(
    () => clickWithFallback(page, { selector: "#old-button", role: "button", name: "Continue" }, (handle, target) => handle.locator(target.selector || "body")),
    /not attached to the DOM/,
  );
  assert.deepEqual(actions, []);
});


test("click recovery never force-clicks or presses Enter after a non-submit target fails", async () => {
  const actions: string[] = [];
  const locator: PlaywrightLocatorHandle = {
    click: async (options?: Record<string, unknown>) => {
      actions.push(options?.force === true ? "force-click" : "click");
      throw new Error("element is covered by another element");
    },
    fill: async () => {},
    press: async () => { actions.push("enter"); },
  };
  const page = {
    locator: () => locator,
    mouse: { wheel: async () => {} },
  } as unknown as PlaywrightPageHandle;

  await assert.rejects(
    () => clickWithFallback(page, { selector: "#menu-item" }, (handle, target) => handle.locator(target.selector || "body")),
    /covered by another element/,
  );
  assert.deepEqual(actions, ["click"]);
});

test("click recovery uses Enter only for a submit-like target after click failure", async () => {
  const actions: string[] = [];
  const locator: PlaywrightLocatorHandle = {
    click: async () => { throw new Error("element is covered by another element"); },
    fill: async () => {},
    press: async (key: string) => { actions.push("press:" + key); },
  };
  const page = {
    locator: () => locator,
    mouse: { wheel: async () => {} },
  } as unknown as PlaywrightPageHandle;

  await clickWithFallback(page, { selector: "button[type='submit']" }, (handle, target) => handle.locator(target.selector || "body"));
  assert.deepEqual(actions, ["press:Enter"]);
});
