import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileProjectMemoryStore, PersistentSkillLedger, memoryEntryFromConvention, memoryEntryFromRepair } from "./project-memory.js";
import { buildSkillCandidate } from "./learning.js";

test("project memory survives a new store instance", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-test-"));
  const first = new FileProjectMemoryStore("project-a", root);
  await first.save(memoryEntryFromConvention("project-a", "Use strict TypeScript"));
  await first.save(memoryEntryFromRepair("project-a", "type_error", "fix-implementation", "Fixed the failing type"));
  const second = new FileProjectMemoryStore("project-a", root);
  const entries = await second.list();
  assert.equal(entries.length, 2);
  assert.ok((await second.find("TypeScript")).length > 0);
  assert.ok((await second.find("type_error")).length > 0);
});

test("project memory writes valid JSON", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-json-"));
  const store = new FileProjectMemoryStore("project-b", root);
  await store.save(memoryEntryFromConvention("project-b", "Run tests before build"));
  const files = await import("node:fs/promises");
  const names = await files.readdir(root);
  const raw = await readFile(path.join(root, names[0]!), "utf8");
  assert.doesNotThrow(() => JSON.parse(raw));
});


test("project memory files use private permissions on POSIX", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-permissions-"));
  const store = new FileProjectMemoryStore("private-project", root);
  await store.save(memoryEntryFromConvention("private-project", "Do not expose private project context"));
  if (process.platform !== "win32") {
    const names = await readdir(root);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(root, names[0]!))).mode & 0o777, 0o600);
  }
});


test("project memory ranks exact token and phrase matches above substring false positives", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-ranking-"));
  const store = new FileProjectMemoryStore("ranking-project", root);
  const now = new Date().toISOString();
  await store.save({
    id: "substring", project: "ranking-project", kind: "decision",
    content: "The latest delivery contains no testing guidance.",
    confidence: 1, createdAt: now, updatedAt: now, uses: 0,
  });
  await store.save({
    id: "exact", project: "ranking-project", kind: "convention",
    content: "Run tests before every build; TypeScript strict mode is required.",
    confidence: 0.9, createdAt: now, updatedAt: now, uses: 0,
  });

  const results = await store.find("tests before every build");
  assert.equal(results[0]?.id, "exact");
  assert.equal(results.some((entry) => entry.id === "substring"), false);
});

test("project memory returns no results for empty or punctuation-only queries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-empty-query-"));
  const store = new FileProjectMemoryStore("empty-query-project", root);
  await store.save(memoryEntryFromConvention("empty-query-project", "Run tests before build"));
  assert.deepEqual(await store.find("   "), []);
  assert.deepEqual(await store.find("!?..."), []);
});

test("project memory ranks entries matching more query terms ahead of weaker matches", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-multi-term-"));
  const store = new FileProjectMemoryStore("multi-term-project", root);
  const now = new Date().toISOString();
  await store.save({
    id: "weak", project: "multi-term-project", kind: "decision",
    content: "Build pipeline notes", confidence: 1,
    createdAt: now, updatedAt: now, uses: 0,
  });
  await store.save({
    id: "strong", project: "multi-term-project", kind: "convention",
    content: "Build test typecheck before release", confidence: 0.5,
    createdAt: now, updatedAt: now, uses: 0,
  });

  const results = await store.find("build test typecheck");
  assert.equal(results[0]?.id, "strong");
  assert.equal(results.some((entry) => entry.id === "weak"), true);
});


test("falls back to persistent TypeScript memory when optional Rust ranking is unavailable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-rust-fallback-"));
  const store = new FileProjectMemoryStore("rust-fallback-project", root);
  const previousEnabled = process.env.SOFIA_RUST_MEMORY_SEARCH_ENABLED;
  const previousBinary = process.env.SOFIA_RUST_CORE_BINARY;
  process.env.SOFIA_RUST_MEMORY_SEARCH_ENABLED = "true";
  // Pin a deliberately missing binary so the fallback test is deterministic.
  process.env.SOFIA_RUST_CORE_BINARY = path.join(os.tmpdir(), "sofia-rust-core-not-built");
  try {
    await store.save(memoryEntryFromConvention("rust-fallback-project", "Run tests before every release"));
    const results = await store.find("tests before every release");
    assert.equal(results[0]?.content, "Run tests before every release");
  } finally {
    if (previousEnabled === undefined) delete process.env.SOFIA_RUST_MEMORY_SEARCH_ENABLED;
    else process.env.SOFIA_RUST_MEMORY_SEARCH_ENABLED = previousEnabled;
    if (previousBinary === undefined) delete process.env.SOFIA_RUST_CORE_BINARY;
    else process.env.SOFIA_RUST_CORE_BINARY = previousBinary;
  }
});


test("project memory redacts secrets from metadata source as well as content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-memory-redaction-"));
  const store = new FileProjectMemoryStore("redaction-project", root);
  const secret = "sk-12345678901234567890";
  const now = new Date().toISOString();
  await store.save({
    id: "redaction-entry", project: "redaction-project", kind: "decision",
    content: "A safe memory entry", source: "evidence " + secret,
    confidence: 0.8, createdAt: now, updatedAt: now, uses: 0,
  });
  const names = await readdir(root);
  const raw = await readFile(path.join(root, names[0]!), "utf8");
  assert.equal(raw.includes(secret), false);
  const entries = await store.list();
  assert.equal(entries[0]?.source?.includes(secret), false);
});


test("persistent skill ledger sanitizes candidate data before caching and tolerates storage failure", () => {
  const secret = "sk-12345678901234567890";
  const ledger = new PersistentSkillLedger({
    async save() { throw new Error("storage unavailable " + secret); },
    async list() { return []; },
    async find() { return []; },
  });
  const candidate = buildSkillCandidate({
    category: "type_error",
    strategy: "fix-implementation",
    message: "Provider token " + secret,
    evidenceIds: ["verify-" + secret],
  });
  ledger.record(candidate);
  const cached = ledger.list()[0];
  assert.ok(cached);
  assert.equal(cached.trigger.includes(secret), false);
  assert.equal(cached.evidenceIds.some((id) => id.includes(secret)), false);
});

test("persistent skill ledger validates disk-loaded candidates before caching", () => {
  const now = new Date().toISOString();
  const persisted = [
    { name: "bad-enum", trigger: "trigger", category: "not-a-category", strategy: "fix-implementation", procedure: ["step"], verification: ["test"], evidenceIds: ["evidence"] },
    { name: "bad-array", trigger: "trigger", category: "type_error", strategy: "fix-implementation", procedure: [42], verification: ["test"], evidenceIds: ["evidence"] },
    { name: "valid", trigger: "trigger", category: "type_error", strategy: "fix-implementation", procedure: ["inspect"], verification: ["test"], evidenceIds: ["evidence"] },
  ];
  const store = {
    async save() {}, async list() { return []; }, async find() { return []; },
    readSync() { return persisted.map((candidate, index) => ({
      id: String(index), project: "skill", kind: "repair" as const,
      content: JSON.stringify(candidate), confidence: 0.8,
      createdAt: now, updatedAt: now, uses: 0,
    })); },
  };
  const ledger = new PersistentSkillLedger(store);
  assert.deepEqual(ledger.list().map(candidate => candidate.name), ["valid"]);
});
