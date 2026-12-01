import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const binPath = pkg.bin?.sofia;
const startScript = pkg.scripts?.start;
const startMatch = typeof startScript === "string"
  ? startScript.match(/^node\s+(\S+)$/)
  : null;

assert.equal(typeof binPath, "string", "package.json must define the sofia CLI bin");
assert.ok(binPath.startsWith("./"), "CLI bin path must be relative to the package root");
assert.ok(existsSync(path.resolve(root, binPath)), `CLI bin target does not exist after build: ${binPath}`);
assert.ok(startMatch, "start script must execute a Node entrypoint");
assert.ok(existsSync(path.resolve(root, startMatch[1])), `start target does not exist after build: ${startMatch[1]}`);

console.log("Build entrypoints verified: CLI and API start target exist.");
