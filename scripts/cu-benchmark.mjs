#!/usr/bin/env node
/**
 * Local fixture benchmark comparing a one-action screenshot loop with the
 * batched live computer-use loop. Uses a scripted planner so results measure
 * loop overhead rather than a remote model.
 */
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = path.join(root, "bench", "computer");
const MODEL_DELAY_MS = Number(process.env.SOFIA_CU_BENCH_MODEL_DELAY_MS ?? 40);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function serveFixtures() {
  const server = createServer(async (req, res) => {
    const name = (req.url ?? "/").split("?")[0]?.replace(/^\//, "") || "index.html";
    try {
      const body = await readFile(path.join(fixtureDir, name === "" ? "index.html" : name));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("missing");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, base: "http://127.0.0.1:" + address.port };
}

async function oldLoop(page, base) {
  const started = performance.now();
  let modelCalls = 0;
  let steps = 0;
  const script = [
    { type: "goto", url: base + "/index.html" },
    { type: "click", selector: "#start" },
    { type: "type", selector: "#name", text: "Sofia" },
    { type: "click", selector: "#save" },
  ];
  for (const action of script) {
    await page.screenshot({ type: "jpeg", quality: 50 });
    await delay(MODEL_DELAY_MS);
    modelCalls += 1;
    await apply(page, action);
    steps += 1;
  }
  await page.screenshot({ type: "jpeg", quality: 50 });
  modelCalls += 1;
  return { steps, modelCalls, wallTimeMs: Math.round(performance.now() - started), title: await page.title() };
}

async function batchedLoop(page, base) {
  const started = performance.now();
  let modelCalls = 0;
  let steps = 0;
  const batches = [
    [
      { type: "goto", url: base + "/index.html" },
      { type: "click", selector: "#start" },
    ],
    [
      { type: "type", selector: "#name", text: "Sofia" },
      { type: "click", selector: "#save" },
    ],
  ];
  for (const batch of batches) {
    await page.screenshot({ type: "jpeg", quality: 40 });
    await delay(MODEL_DELAY_MS);
    modelCalls += 1;
    for (const action of batch) {
      await apply(page, action);
      steps += 1;
    }
  }
  return { steps, modelCalls, wallTimeMs: Math.round(performance.now() - started), title: await page.title() };
}

async function apply(page, action) {
  if (action.type === "goto") await page.goto(action.url, { waitUntil: "domcontentloaded" });
  else if (action.type === "click") await page.click(action.selector);
  else if (action.type === "type") await page.fill(action.selector, action.text);
}

const fixtures = await serveFixtures();
let playwright;
try {
  playwright = await import("playwright");
} catch (error) {
  fixtures.server.close();
  console.error("Playwright is required for the computer-use benchmark.");
  throw error;
}

const executablePath = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  playwright.chromium.executablePath?.(),
  "/usr/local/bin/google-chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((candidate) => candidate && existsSync(candidate));
const browser = await playwright.chromium.launch({
  headless: true,
  args: ["--no-sandbox"],
  ...(executablePath ? { executablePath } : {}),
});
try {
  const oldPage = await browser.newPage();
  const newPage = await browser.newPage();
  const oldResult = await oldLoop(oldPage, fixtures.base);
  const batched = await batchedLoop(newPage, fixtures.base);
  const report = {
    fixture: "bench/computer",
    modelDelayMs: MODEL_DELAY_MS,
    oldLoop: oldResult,
    batchedLoop: batched,
    speedup: Number((oldResult.wallTimeMs / Math.max(1, batched.wallTimeMs)).toFixed(2)),
    passed: oldResult.title === "Sofia CU fixture: done" && batched.title === "Sofia CU fixture: done",
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
} finally {
  await browser.close();
  fixtures.server.close();
}
