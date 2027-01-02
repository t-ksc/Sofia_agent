import assert from "node:assert/strict";
import test from "node:test";
import { parseDiscordVoiceCommand } from "./commands.js";

test("parses English and Thai Discord voice join/leave commands", () => {
  assert.equal(parseDiscordVoiceCommand("/join"), "join");
  assert.equal(parseDiscordVoiceCommand("/join@Sofia"), "join");
  assert.equal(parseDiscordVoiceCommand("เข้าห้องเสียง"), "join");
  assert.equal(parseDiscordVoiceCommand("มาคุยในห้องเสียง"), "join");
  assert.equal(parseDiscordVoiceCommand("/leave"), "leave");
  assert.equal(parseDiscordVoiceCommand("ออกจากห้องเสียง"), "leave");
  assert.equal(parseDiscordVoiceCommand("hello Sofia"), undefined);
  assert.equal(parseDiscordVoiceCommand("/status abc"), undefined);
});
