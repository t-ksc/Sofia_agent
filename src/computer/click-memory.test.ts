import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ClickMemoryStore } from "./click-memory.js";

test("click memory survives store recreation and is scoped to the site origin", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sofia-click-memory-"));
  const filePath = path.join(directory, "memory.json");
  try {
    const first = new ClickMemoryStore("owner-a", filePath);
    await first.remember({
      key: "semantic:button:Continue",
      origin: "https://example.com",
      selector: "#continue",
    });

    const restarted = new ClickMemoryStore("owner-a", filePath);
    assert.deepEqual(await restarted.list("https://example.com"), [{
      key: "semantic:button:Continue",
      origin: "https://example.com",
      selector: "#continue",
    }]);
    assert.deepEqual(await restarted.list("https://other.example"), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("click memory is isolated by owner", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sofia-click-memory-"));
  const filePath = path.join(directory, "memory.json");
  try {
    await new ClickMemoryStore("owner-a", filePath).remember({
      key: "selector:#submit",
      origin: "https://example.com",
      selector: "#submit",
    });
    assert.deepEqual(await new ClickMemoryStore("owner-b", filePath).list("https://example.com"), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("click memory rejects malformed selectors and keys", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sofia-click-memory-"));
  try {
    const store = new ClickMemoryStore("owner-a", path.join(directory, "memory.json"));
    await assert.rejects(() => store.remember({
      key: "",
      origin: "https://example.com",
      selector: "#submit",
    }), /Invalid learned click target/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
