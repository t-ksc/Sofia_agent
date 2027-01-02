#!/usr/bin/env node
/**
 * Register Sofia /run, /status, /cancel, /resume, /approve, /deny, /join, /leave, /schedules, /unschedule, /pause, /unpause, /monitors, /stop, /takeover, /live, and /guide commands in one Discord guild.
 * Required environment variables: DISCORD_APPLICATION_ID, DISCORD_GUILD_ID,
 * DISCORD_BOT_TOKEN. This deliberately uses the single-command endpoint (POST),
 * never the bulk-overwrite endpoint, so other guild commands are preserved.
 */
const applicationId = process.env.DISCORD_APPLICATION_ID?.trim() ?? "";
const guildId = process.env.DISCORD_GUILD_ID?.trim() ?? "";
const botToken = process.env.DISCORD_BOT_TOKEN?.trim() ?? "";

const snowflake = /^\d{17,20}$/;
if (!snowflake.test(applicationId)) {
  console.error("DISCORD_APPLICATION_ID must be a valid Discord application ID.");
  process.exit(2);
}
if (!snowflake.test(guildId)) {
  console.error("DISCORD_GUILD_ID must be a valid Discord server ID.");
  process.exit(2);
}
if (!botToken || /[\r\n]/.test(botToken)) {
  console.error("DISCORD_BOT_TOKEN is required.");
  process.exit(2);
}

const endpoint = `https://discord.com/api/v10/applications/${applicationId}/guilds/${guildId}/commands`;
const commands = [
  {
    name: "run",
    description: "Send a task to Sofia Agent",
    options: [{
      name: "task",
      description: "Task for Sofia to execute",
      type: 3,
      required: true,
      max_length: 4000,
    }],
  },
  {
    name: "status",
    description: "Check a Sofia job you own",
    options: [{
      name: "job_id",
      description: "Sofia job ID",
      type: 3,
      required: true,
      max_length: 64,
    }],
  },
  {
    name: "cancel",
    description: "Cancel a Sofia job you own",
    options: [{
      name: "job_id",
      description: "Sofia job ID",
      type: 3,
      required: true,
      max_length: 64,
    }],
  },
  {
    name: "resume",
    description: "Resume a Sofia job from its saved checkpoint",
    options: [{
      name: "job_id",
      description: "Sofia job ID",
      type: 3,
      required: true,
      max_length: 64,
    }],
  },
  {
    name: "approve",
    description: "Approve a pending Sofia browser action",
    options: [{
      name: "approval_id",
      description: "Approval ID from Sofia's prompt",
      type: 3,
      required: true,
      max_length: 32,
    }],
  },
  {
    name: "schedules",
    description: "List Sofia schedules and monitors",
  },
  {
    name: "unschedule",
    description: "Delete a Sofia schedule or monitor",
    options: [{
      name: "schedule_id",
      description: "Schedule or monitor ID",
      type: 3,
      required: true,
      max_length: 64,
    }],
  },
  {
    name: "pause",
    description: "Pause a Sofia schedule or monitor",
    options: [{
      name: "schedule_id",
      description: "Schedule or monitor ID",
      type: 3,
      required: true,
      max_length: 64,
    }],
  },
  {
    name: "unpause",
    description: "Resume a paused Sofia schedule or monitor",
    options: [{
      name: "schedule_id",
      description: "Schedule or monitor ID",
      type: 3,
      required: true,
      max_length: 64,
    }],
  },
  {
    name: "deny",
    description: "Deny a pending Sofia browser action",
    options: [{
      name: "approval_id",
      description: "Approval ID from Sofia's prompt",
      type: 3,
      required: true,
      max_length: 32,
    }],
  },
  {
    name: "join",
    description: "Join your current Discord voice channel and talk with Sofia",
  },
  {
    name: "leave",
    description: "Leave the current Discord voice channel",
  },
  {
    name: "stop",
    description: "Pause live computer use and get a watch-only live view link",
  },
  {
    name: "takeover",
    description: "Pause Sofia and take over the live computer-use session",
  },
  {
    name: "live",
    description: "Start live computer use",
    options: [{
      name: "task",
      description: "What Sofia should do on the computer",
      type: 3,
      required: true,
      max_length: 4000,
    }],
  },
  {
    name: "guide",
    description: "Ask Sofia to teach a task with annotated screenshots",
    options: [{
      name: "task",
      description: "What you want to learn",
      type: 3,
      required: true,
      max_length: 4000,
    }],
  },
];

for (const command of commands) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bot ${botToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...command, type: 1 }),
  });
  if (!response.ok) {
    const body = await response.text();
    console.error(`Discord command registration failed for /${command.name} (HTTP ${response.status}).`);
    if (body) console.error(body.slice(0, 1000));
    process.exit(1);
  }
  const registered = await response.json();
  console.log(`Registered /${command.name} for guild ${guildId} (command ID: ${registered.id}).`);
}
