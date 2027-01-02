import assert from "node:assert/strict";
import test from "node:test";
import { assessAction } from "./guard.js";
import { loadExecutionPolicyFromEnv } from "./policy.js";
import {
  browserHostIsAllowed,
  isUnrestrictedHostList,
  loadBrowserAllowedHostsFromEnv,
  networkHostIsAllowed,
  parseHostList,
} from "./host-policy.js";

test("star, any, empty, and whitespace host lists are unrestricted", () => {
  assert.deepEqual(parseHostList(undefined), []);
  assert.deepEqual(parseHostList(""), []);
  assert.deepEqual(parseHostList("  "), []);
  assert.deepEqual(parseHostList("*"), ["*"]);
  assert.deepEqual(parseHostList("ANY"), ["any"]);
  assert.equal(isUnrestrictedHostList([]), true);
  assert.equal(isUnrestrictedHostList(["*"]), true);
  assert.equal(isUnrestrictedHostList(["any"]), true);
  assert.equal(browserHostIsAllowed("google.com", []), true);
  assert.equal(browserHostIsAllowed("google.com", ["*"]), true);
  assert.equal(browserHostIsAllowed("google.com", ["any"]), true);
  assert.equal(browserHostIsAllowed("google.com", ["example.com"]), false);
  assert.equal(networkHostIsAllowed("google.com", []), false);
  assert.equal(networkHostIsAllowed("google.com", ["*"]), true);
  assert.equal(networkHostIsAllowed("api.trusted.example", ["trusted.example"]), true);
});

test("browser.goto to google.com ignores generic SOFIA_ALLOWED_HOSTS", () => {
  for (const allowedHosts of [[], ["*"], ["any"], ["sofiaagent-production.up.railway.app"], ["example.com"]]) {
    const decision = assessAction(
      { runId: "r", toolName: "browser.goto", input: { pageId: "page-1", url: "https://google.com/" }, effects: ["browser", "read"] },
      [],
      allowedHosts,
      [],
    );
    assert.equal(decision.allowed, true, "google.com should be allowed for browser with generic list " + JSON.stringify(allowedHosts));
  }
});

test("browser navigation is restricted only by SOFIA_BROWSER_ALLOWED_HOSTS", () => {
  const blocked = assessAction(
    { runId: "r", toolName: "browser.goto", input: { pageId: "page-1", url: "https://google.com/" }, effects: ["browser", "read"] },
    [],
    ["google.com"],
    ["example.com"],
  );
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason ?? "", /SOFIA_BROWSER_ALLOWED_HOSTS/);

  const allowed = assessAction(
    { runId: "r", toolName: "browser.open", input: { url: "https://docs.example.com/" }, effects: ["browser"] },
    [],
    [],
    ["example.com"],
  );
  assert.equal(allowed.allowed, true);
});

test("browser SSRF protections still block localhost, private, and metadata destinations", () => {
  for (const url of [
    "http://localhost/",
    "http://127.0.0.1/",
    "http://10.0.0.8/",
    "http://192.168.1.10/",
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/",
    "http://service.internal/",
    "file:///etc/passwd",
  ]) {
    const decision = assessAction(
      { runId: "r", toolName: "browser.goto", input: { pageId: "page-1", url }, effects: ["browser", "read"] },
      [],
      [],
      [],
    );
    assert.equal(decision.allowed, false, url);
  }
});

test("policy loader keeps browser hosts independent from generic network hosts", () => {
  const previous = {
    allowed: process.env.SOFIA_ALLOWED_HOSTS,
    browser: process.env.SOFIA_BROWSER_ALLOWED_HOSTS,
  };
  try {
    process.env.SOFIA_ALLOWED_HOSTS = "sofiaagent-production.up.railway.app";
    delete process.env.SOFIA_BROWSER_ALLOWED_HOSTS;
    const policy = loadExecutionPolicyFromEnv();
    assert.deepEqual(policy.allowedHosts, ["sofiaagent-production.up.railway.app"]);
    assert.deepEqual(policy.browserAllowedHosts, []);
    assert.deepEqual(loadBrowserAllowedHostsFromEnv({ SOFIA_BROWSER_ALLOWED_HOSTS: " * " }), []);
    assert.deepEqual(loadBrowserAllowedHostsFromEnv({ SOFIA_BROWSER_ALLOWED_HOSTS: "example.com, *" }), []);
  } finally {
    if (previous.allowed === undefined) delete process.env.SOFIA_ALLOWED_HOSTS;
    else process.env.SOFIA_ALLOWED_HOSTS = previous.allowed;
    if (previous.browser === undefined) delete process.env.SOFIA_BROWSER_ALLOWED_HOSTS;
    else process.env.SOFIA_BROWSER_ALLOWED_HOSTS = previous.browser;
  }
});
