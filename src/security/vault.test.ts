import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CredentialVault, handleVaultCommand } from "./vault.js";

test("vault never leaks saved passwords in list, chat replies, or ciphertext", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-vault-"));
  const previous = process.env.SOFIA_VAULT_KEY;
  process.env.SOFIA_VAULT_KEY = "test-vault-key-32-bytes-long!!";
  try {
    const vault = new CredentialVault("discord:owner", root, process.env.SOFIA_VAULT_KEY);
    const secret = "super-secret-password-xyz";
    await vault.save("https://accounts.example.com/login", "owner", secret);
    const listed = await vault.list();
    assert.equal(listed[0]?.username, "owner");
    assert.equal(JSON.stringify(listed).includes(secret), false);
    const reply = await handleVaultCommand("discord:owner", "/vault save https://mail.example.com owner " + secret, vault);
    assert.ok(reply);
    assert.equal(reply.includes(secret), false);
    const files = await readFile(path.join(root, (await import("node:crypto")).createHash("sha256").update("discord:owner").digest("hex") + ".json"), "utf8");
    assert.equal(files.includes(secret), false);
    const filled = await vault.credentialsForOrigin("https://accounts.example.com/other");
    assert.equal(filled?.password, secret);
    const mismatch = await vault.credentialsForOrigin("https://evil.example.com/");
    assert.equal(mismatch, undefined);
  } finally {
    if (previous === undefined) delete process.env.SOFIA_VAULT_KEY;
    else process.env.SOFIA_VAULT_KEY = previous;
    await rm(root, { recursive: true, force: true });
  }
});
