import assert from "node:assert/strict";
import test from "node:test";
import { navigationCandidates, navigateRobustly, type NavigationPage } from "./navigation.js";

test("navigation candidates retry www and protocol variants", () => {
  const candidates = navigationCandidates("https://www.moe.go.th/");
  assert.ok(candidates.includes("https://www.moe.go.th/"));
  assert.ok(candidates.includes("https://moe.go.th/"));
  assert.ok(candidates.includes("http://www.moe.go.th/"));
});

test("slow sites continue after a domcontentloaded timeout when content exists", async () => {
  const calls: string[] = [];
  const page: NavigationPage = {
    url: () => "https://www.moe.go.th/",
    title: async () => "กระทรวงศึกษาธิการ",
    content: async () => "<html><body>Ministry of Education Thailand homepage content</body></html>",
    innerText: async () => "Ministry of Education Thailand homepage content",
    goto: async (_url, options) => {
      calls.push(String(options?.waitUntil ?? ""));
      if (options?.waitUntil === "commit") return { status: () => 200 };
      throw new Error("page.goto: Timeout 30000ms exceeded");
    },
    waitForLoadState: async (state) => {
      calls.push("wait:" + state);
      if (state === "domcontentloaded") throw new Error("page.goto: Timeout 30000ms exceeded");
    },
  };
  const result = await navigateRobustly(page, "https://www.moe.go.th/");
  assert.equal(result.partial, true);
  assert.equal(result.url, "https://www.moe.go.th/");
  assert.ok(calls.includes("commit"));
});
