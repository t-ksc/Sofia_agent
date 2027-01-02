import assert from "node:assert/strict";
import test from "node:test";
import {
  dedupeDiagnosticText,
  isIdempotentRetryableCall,
  navigationObserveAccepts,
  reconcilingChatMessage,
} from "./tool-retry.js";

test("idempotent browser actions and search submits are retry-safe while payment clicks are not", () => {
  assert.equal(isIdempotentRetryableCall("browser.goto", { url: "https://google.com" }, ["browser", "read"]), true);
  assert.equal(isIdempotentRetryableCall("browser.open", {}, ["browser"]), true);
  assert.equal(isIdempotentRetryableCall("browser.screenshot", { pageId: "page-1" }, ["browser"]), true);
  assert.equal(isIdempotentRetryableCall("browser.action", { action: "scroll" }, ["browser"]), true);
  assert.equal(isIdempotentRetryableCall("browser.click", { selector: "button[type=submit]" }, ["browser"]), true);
  assert.equal(isIdempotentRetryableCall("browser.click", { selector: "button.pay", textTarget: "Purchase" }, ["browser"]), false);
  assert.equal(isIdempotentRetryableCall("browser.search", { query: "weather" }, ["browser"]), true);
  assert.equal(isIdempotentRetryableCall("workspace.write_file", { path: "a.txt" }, ["write"]), false);
  assert.equal(isIdempotentRetryableCall("workspace.read_file", { path: "a.txt" }, ["read"]), true);
});

test("navigation observe accepts redirects and committed pages but not about:blank", () => {
  assert.equal(navigationObserveAccepts("https://google.com", "https://www.google.com/"), true);
  assert.equal(navigationObserveAccepts("http://google.com", "https://www.google.com/"), true);
  assert.equal(navigationObserveAccepts("https://google.com", "https://consent.google.com/"), true);
  assert.equal(navigationObserveAccepts("https://google.com", "about:blank"), false);
});

test("diagnostic text is deduped across nested repeated errors", () => {
  const repeated = dedupeDiagnosticText([
    "Uncertain side effects require reconciliation before this job can continue (goto-google). Automatic retry is blocked. Brain execution failed: A tool step may have started but its outcome was not durably confirmed (goto-google).",
    "Brain execution failed: A tool step may have started but its outcome was not durably confirmed (goto-google).",
    "A tool step may have started but its outcome was not durably confirmed (goto-google).",
    "A tool step may have started but its outcome was not durably confirmed (goto-google).",
  ]);
  assert.equal(repeated.split("A tool step may have started").length - 1, 1);
});

test("reconciling chat copy is bilingual and includes a resume command", () => {
  const message = reconcilingChatMessage("fe748d16-70ec-4f27-8516-7b9c67f92fea");
  assert.match(message, /\/resume fe748d16-70ec-4f27-8516-7b9c67f92fea/);
  assert.match(message, /This job paused/);
  assert.match(message, /งานนี้หยุดชั่วคราว/);
});
