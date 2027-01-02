import assert from "node:assert/strict";
import test from "node:test";
import { registerDiscordVoiceCommands } from "./register-commands.js";

const token = "a".repeat(60);

test("registers missing /join and /leave globally and skips existing commands", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const logs: string[] = [];
  await registerDiscordVoiceCommands({
    botToken: token,
    applicationId: "1560955381314883684",
    log: (message) => logs.push(message),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method === "GET") {
        return new Response(JSON.stringify([{ name: "join" }]), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "1", name: "leave" }), { status: 200 });
    },
  });
  assert.deepEqual(calls, [
    { url: "https://discord.com/api/v10/applications/1560955381314883684/commands", method: "GET" },
    { url: "https://discord.com/api/v10/applications/1560955381314883684/commands", method: "POST" },
  ]);
  assert.equal(logs.some((line) => line.includes("/join already registered")), true);
  assert.equal(logs.some((line) => line.includes("Registered Discord /leave")), true);
});

test("registers guild commands when a guild id is configured", async () => {
  const urls: string[] = [];
  await registerDiscordVoiceCommands({
    botToken: token,
    applicationId: "1560955381314883684",
    guildId: "1560960016104562749",
    log: () => undefined,
    fetchImpl: async (input, init) => {
      urls.push((init?.method ?? "GET") + " " + String(input));
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ id: "2" }), { status: 201 });
    },
  });
  assert.equal(urls.every((item) => item.includes("/guilds/1560960016104562749/commands")), true);
  assert.equal(urls.filter((item) => item.startsWith("POST ")).length, 2);
});

test("resolves the application id from Discord when it is not configured", async () => {
  const urls: string[] = [];
  await registerDiscordVoiceCommands({
    botToken: token,
    log: () => undefined,
    fetchImpl: async (input, init) => {
      urls.push(String(input));
      if (String(input).endsWith("/oauth2/applications/@me")) {
        return new Response(JSON.stringify({ id: "1560955381314883684" }), { status: 200 });
      }
      if ((init?.method ?? "GET") === "GET") return new Response(JSON.stringify([{ name: "join" }, { name: "leave" }]), { status: 200 });
      throw new Error("should not create existing commands");
    },
  });
  assert.equal(urls[0], "https://discord.com/api/v10/oauth2/applications/@me");
});
