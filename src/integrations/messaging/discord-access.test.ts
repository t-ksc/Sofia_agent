import assert from "node:assert/strict";
import test from "node:test";
import { discordAccessDenial, discordAccessDenialThai } from "./discord-access.js";

const users = new Set(["111111111111111111"]);
const channels = new Set(["222222222222222222"]);

test("allowlisted users can run voice commands from a guild voice-channel text chat", () => {
  assert.equal(discordAccessDenial({
    userId: "111111111111111111",
    channelId: "777777777777777777",
    guildId: "444444444444444444",
    content: "/join",
    allowedUserIds: users,
    allowedChannelIds: channels,
  }), undefined);
  assert.equal(discordAccessDenial({
    userId: "111111111111111111",
    channelId: "777777777777777777",
    guildId: "444444444444444444",
    content: "เข้าห้องเสียง",
    allowedUserIds: users,
    allowedChannelIds: channels,
  }), undefined);
});

test("voice-channel text chat stays allowed for allowlisted users while Sofia is connected", () => {
  assert.equal(discordAccessDenial({
    userId: "111111111111111111",
    channelId: "777777777777777777",
    guildId: "444444444444444444",
    content: "วันนี้อากาศเป็นอย่างไร",
    allowedUserIds: users,
    allowedChannelIds: channels,
    activeVoiceChannelIds: new Set(["777777777777777777"]),
  }), undefined);
});

test("non-allowlisted users stay rejected even for voice commands", () => {
  assert.equal(discordAccessDenial({
    userId: "999999999999999999",
    channelId: "777777777777777777",
    guildId: "444444444444444444",
    content: "/join",
    allowedUserIds: users,
    allowedChannelIds: channels,
  }), "user_not_allowed");
  assert.match(discordAccessDenialThai("user_not_allowed"), /บัญชีนี้/);
});

test("ordinary chat from a non-allowlisted channel stays rejected", () => {
  assert.equal(discordAccessDenial({
    userId: "111111111111111111",
    channelId: "777777777777777777",
    guildId: "444444444444444444",
    content: "/status",
    allowedUserIds: users,
    allowedChannelIds: channels,
  }), "channel_not_allowed");
  assert.match(discordAccessDenialThai("channel_not_allowed"), /ห้องนี้/);
});
