import { mkdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { createSofiaApi } from "./server.js";
import { FileRunRecordStore } from "./run-record-store.js";
import { createSofiaAgentDependenciesWithSessions } from "../models/factory.js";
import { createDiscordInteractionTransport } from "../integrations/messaging/discord-interaction-transport.js";
import { createDiscordGatewayTransport } from "../integrations/messaging/discord-gateway-transport.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";
import { FileChatMessageDeduplicator } from "../integrations/file-chat-deduplicator.js";
import { createDiscordSharedChatHandler } from "../integrations/messaging/discord-shared-chat-handler.js";
import { parseDiscordIdAllowlist } from "../integrations/messaging/discord-allowlist.js";
import { createTelegramMessagingRuntime } from "../integrations/messaging/telegram-runtime.js";
import { createSofiaGitHubAutonomyHost } from "../autonomy/sofia-github-autonomy-host.js";

const execFileAsync = promisify(execFile);
const processStartedAt = Date.now();
const workspace = path.resolve(process.env.SOFIA_WORKSPACE ?? process.cwd());
const apiKey = process.env.SOFIA_API_KEY?.trim();
if (!apiKey) throw new Error("SOFIA_API_KEY is required.");
const scopes = (process.env.SOFIA_API_SCOPES ?? "agent:run,agent:read").split(",").map((s) => s.trim()).filter(Boolean);
const runStoreDirectory = path.resolve(
  process.env.SOFIA_RUN_STORE_DIR ?? path.join(workspace, ".sofia", "api-runs"),
);
mkdirSync(runStoreDirectory, { recursive: true, mode: 0o700 });
const deps = await createSofiaAgentDependenciesWithSessions(workspace);

// Autonomous repository development is opt-in and fails closed. It never merges
// or deploys; its only publication path is a verified GitHub Draft PR.
const autonomyEnabled = process.env.SOFIA_AUTONOMY_ENABLED?.trim().toLowerCase() === "true";
const autonomyToken = process.env.SOFIA_GITHUB_TOKEN?.trim();
const autonomyRepository = process.env.SOFIA_AUTONOMY_REPOSITORY?.trim() || "t-ksc/Sofia_agent";
const sandboxImage = process.env.SOFIA_SANDBOX_IMAGE?.trim() || "";
const autonomyCommandTimeout = Number(process.env.SOFIA_AUTONOMY_COMMAND_TIMEOUT_MS ?? 120_000);
if (autonomyEnabled) {
  if (!autonomyToken) throw new Error("SOFIA_AUTONOMY_ENABLED requires SOFIA_GITHUB_TOKEN.");
  if (process.env.SOFIA_SANDBOX_MODE?.trim().toLowerCase() !== "docker") {
    throw new Error("SOFIA_AUTONOMY_ENABLED requires SOFIA_SANDBOX_MODE=docker; host command execution is prohibited.");
  }
  if (!/^.+@sha256:[a-f0-9]{64}$/i.test(sandboxImage)) {
    throw new Error("SOFIA_AUTONOMY_ENABLED requires SOFIA_SANDBOX_IMAGE pinned by SHA-256.");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(autonomyRepository)) {
    throw new Error("SOFIA_AUTONOMY_REPOSITORY must use owner/repository form.");
  }
  if (!Number.isSafeInteger(autonomyCommandTimeout) || autonomyCommandTimeout < 1_000 || autonomyCommandTimeout > 600_000) {
    throw new Error("SOFIA_AUTONOMY_COMMAND_TIMEOUT_MS must be between 1000 and 600000.");
  }
}
const autonomyHost = autonomyEnabled ? createSofiaGitHubAutonomyHost({
  github: {
    repository: autonomyRepository,
    token: autonomyToken!,
    ...(process.env.SOFIA_AUTONOMY_BASE_BRANCH?.trim()
      ? { baseBranch: process.env.SOFIA_AUTONOMY_BASE_BRANCH.trim() }
      : {}),
  },
  policy: {
    enabled: true,
    requireDraftPullRequest: true,
    allowMerge: false,
    allowProductionDeploy: false,
  },
  workspace: {
    workspace: {
      commandTimeoutMs: autonomyCommandTimeout,
    },
  },
  runner: { pauseMs: 60_000 },
  ...(autonomyReportUserId && telegramRuntime ? { recordOutcome: async (input) => {
    const lines = [
      "Sofia repository development: " + input.status.toUpperCase(),
      "Task: " + input.taskId,
      "Cycle: " + input.cycleId,
      "Base: " + input.baseSha,
      ...(input.branch ? ["Branch: " + input.branch] : []),
      ...(input.pullRequest ? ["Draft PR: " + input.pullRequest.url] : []),
      ...(input.evidence ? ["Checks: " + input.evidence.checks.filter(check => check.exitCode === 0).length + "/" + input.evidence.checks.length + " passed"] : []),
      ...(input.reason ? ["Reason: " + input.reason.slice(0, 500)] : []),
      "Merge and production deploy remain disabled.",
    ];
    const delivered = await telegramRuntime.sendPrivateReport({ userId: autonomyReportUserId, text: lines.join("\\n") });
    if (!delivered) console.error("Sofia autonomy Telegram report was not delivered to the configured owner.");
  } } : {}),
}) : undefined;
// Telegram is an optional, explicitly enabled bridge into the existing Sofia API/Core.
const telegramRuntime = createTelegramMessagingRuntime(process.env, workspace);
const autonomyReportUserId = process.env.TELEGRAM_AUTONOMY_REPORT_USER_ID?.trim();

const discordPublicKey = process.env.DISCORD_PUBLIC_KEY?.trim();
const discordBotToken = process.env.DISCORD_BOT_TOKEN?.trim();
const rawDiscordUserIds = process.env.DISCORD_ALLOWED_USER_IDS;
const rawDiscordChannelIds = process.env.DISCORD_ALLOWED_CHANNEL_IDS;
const discordRequested = Boolean(discordPublicKey || discordBotToken || rawDiscordUserIds?.trim() || rawDiscordChannelIds?.trim());
// Keep the API available when optional Discord configuration is incomplete. Discord remains
// disabled unless every required credential and both explicit allowlists are configured.
const discordConfigured = Boolean(discordPublicKey && discordBotToken && rawDiscordUserIds?.trim() && rawDiscordChannelIds?.trim());
if (discordRequested && !discordConfigured) {
  console.error("Discord integration disabled: required configuration is incomplete; API will continue without Discord.");
}
let discordTransport: ReturnType<typeof createDiscordInteractionTransport> | undefined;
let discordGatewayTransport: ReturnType<typeof createDiscordGatewayTransport> | undefined;
const discordAbort = new AbortController();
let discordRecoveryTimer: ReturnType<typeof setInterval> | undefined;

if (discordConfigured) {
  if (!discordPublicKey || !discordBotToken) {
    throw new Error("Discord integration requires DISCORD_PUBLIC_KEY, DISCORD_BOT_TOKEN, DISCORD_ALLOWED_USER_IDS, and DISCORD_ALLOWED_CHANNEL_IDS.");
  }
  // Both allowlists are mandatory. An omitted user allowlist must never mean
  // that every non-bot user in an allowed channel can execute agent tasks.
  const discordUserIds = parseDiscordIdAllowlist(rawDiscordUserIds, "DISCORD_ALLOWED_USER_IDS");
  const discordChannelIds = parseDiscordIdAllowlist(rawDiscordChannelIds, "DISCORD_ALLOWED_CHANNEL_IDS");
  discordTransport = createDiscordInteractionTransport({
    publicKeyHex: discordPublicKey,
    botToken: discordBotToken,
    commandName: process.env.DISCORD_COMMAND_NAME?.trim() || "run",
    additionalCommandNames: ["status", "cancel", "resume"],
    allowedUserIds: discordUserIds,
    allowedChannelIds: discordChannelIds,
    onError: (event, status) => console.error("Discord transport error:", event, status ?? ""),
  });
  const discordDeduplicator = new FileChatMessageDeduplicator(
    path.resolve(process.env.SOFIA_CHAT_DEDUPE_DIR ?? path.join(workspace, ".sofia", "chat-dedupe")),
  );
  const handleDiscordMessage = async (message: VerifiedDiscordMessage): Promise<void> => {
    try {
      deps.securityController?.assertRunning();
      if (!deps.jobRuntime) throw new Error("Durable job runtime is unavailable.");
      const principalId = "discord:" + message.author.id;
      const command = message.content.trim().split(/\s+/, 1)[0] ?? "";
      const argument = message.content.trim().slice(command.length).trim();
      if (command === "/status" || command === "/cancel" || command === "/resume") {
        if (!/^([0-9a-f]{8}-[0-9a-f-]{27,})$/i.test(argument)) {
          await discordTransport?.sendMessage(
            message.channelId,
            "Provide a valid Sofia job ID using /" + command.slice(1) + " job_id:<job-id>.",
            undefined,
            message.id,
          );
          return;
        }
        const job = await deps.jobRuntime.get(argument);
        if (!job || job.ownerKeyId !== principalId) {
          await discordTransport?.sendMessage(message.channelId, "Job not found or not accessible to this Discord user.", undefined, message.id);
          return;
        }
        if (command === "/status") {
          await discordTransport?.sendMessage(
            message.channelId,
            "Sofia job status: " + job.status + "\nJob ID: " + job.id,
            undefined,
            message.id,
          );
          return;
        }
        if (command === "/resume") {
          if (!job.snapshot || job.status === "completed" || job.status === "cancelled" || job.status === "running") {
            await discordTransport?.sendMessage(
              message.channelId,
              "This job cannot be resumed. It must have a saved checkpoint and not be running, completed, or cancelled.",
              undefined,
              message.id,
            );
            return;
          }
          await discordTransport?.sendMessage(message.channelId, "Resume requested for job " + job.id + ".", undefined, message.id);
          void deps.jobRuntime.resume(job.id).then(async (resumed) => {
            const summary = resumed.result?.summary?.trim() || resumed.error?.trim() || "Sofia finished processing the resumed job.";
            const content = "Sofia resumed job " + resumed.status + ".\nJob ID: " + resumed.id + "\n" + summary;
            await discordTransport?.sendMessage(message.channelId, content.slice(0, 1700));
            await deps.jobRuntime?.markNotificationDelivered?.(resumed.id);
          }).catch(async () => {
            try {
              await discordTransport?.sendMessage(message.channelId, "Sofia could not resume job " + job.id + ". Check the job status and server logs.");
            } catch { /* durable state remains available for /status */ }
          });
          return;
        }
        const cancelled = await deps.jobRuntime.cancel(job.id);
        await discordTransport?.sendMessage(
          message.channelId,
          cancelled ? "Cancellation requested for job " + job.id + "." : "Job " + job.id + " is already terminal or cannot be cancelled.",
          undefined,
          message.id,
        );
        return;
      }
      const handleDiscordChat = createDiscordSharedChatHandler({
        runtime: deps.jobRuntime,
        sender: discordTransport!,
        deduplicator: discordDeduplicator,
        allowedUserIds: new Set(discordUserIds),
        allowedChannelIds: new Set(discordChannelIds),
        signal: discordAbort.signal,
        onError: (kind) => console.error("Discord messaging event:", kind),
      });
      const reply = await handleDiscordChat(message);
      if (reply) {
        // The shared dispatcher returns the normal acceptance acknowledgement;
        // edit the deferred interaction while its short-lived token is valid.
        await discordTransport?.sendMessage(message.channelId, reply, undefined, message.id);
      }
    } catch (error) {
      // Log only the error class, never task text, credentials, interaction tokens, or raw provider messages.
      console.error("Discord message handler failed:", error instanceof Error ? error.name : "UnknownError");
      try {
        await discordTransport?.sendMessage(
          message.channelId,
          "Sofia could not start or complete that task. Check the server logs for a redacted error.",
          undefined,
          message.id,
        );
      } catch {
        console.error("Discord command error reply delivery failed.");
      }
    }
  };
  await discordTransport.start(discordAbort.signal, handleDiscordMessage);
  // Gateway intake is opt-in and reuses the exact same allowlisted shared handler.
  // MESSAGE_CONTENT must also be enabled for the application in Discord Developer Portal.
  if (process.env.DISCORD_GATEWAY_ENABLED?.trim().toLowerCase() === "true") {
    try {
      discordGatewayTransport = createDiscordGatewayTransport({
        botToken: discordBotToken,
        onError: (event, status) => console.error("Discord Gateway event:", event, status ?? ""),
      });
      await discordGatewayTransport.start(discordAbort.signal, handleDiscordMessage);
    } catch (error) {
      // An optional Gateway failure must not take down the existing API or slash-command transport.
      discordGatewayTransport = undefined;
      console.error("Discord Gateway disabled:", error instanceof Error ? error.name : "UnknownError");
    }
  }

  // Retry recovery notifications while the process is alive. A crashed worker may
  // still have an unexpired lease at startup; periodic list() calls let the runtime
  // mark it interrupted once that lease expires, then notify the user without a new restart.
  const notificationInFlight = new Set<string>();
  const notifyRecoveredJobs = async (): Promise<void> => {
    if (!deps.jobRuntime || !discordTransport || discordAbort.signal.aborted) return;
    const recoveredJobs = await deps.jobRuntime.list();
    for (const job of recoveredJobs) {
      if (!job.ownerKeyId?.startsWith("discord:") || !job.notificationChannelId ||
          job.notificationDelivered || job.status === "queued" || job.status === "running" ||
          Date.parse(job.createdAt) >= processStartedAt || notificationInFlight.has(job.id)) continue;
      notificationInFlight.add(job.id);
      try {
        const message = job.status === "completed"
          ? "Sofia has an undelivered completion notice for job " + job.id + ". Status: completed."
          : job.snapshot
            ? "Sofia recovered job " + job.id + ". Status: " + job.status + ". Use /resume job_id:" + job.id + " to continue from its checkpoint."
            : "Sofia recovered job " + job.id + ". Status: " + job.status + ". No resumable checkpoint is available.";
        await discordTransport.sendMessage(job.notificationChannelId, message);
        await deps.jobRuntime.markNotificationDelivered?.(job.id);
      } catch {
        // Keep the marker unset so the next retry can attempt delivery again.
      } finally {
        notificationInFlight.delete(job.id);
      }
    }
  };
  await notifyRecoveredJobs();
  discordRecoveryTimer = setInterval(() => {
    void notifyRecoveredJobs().catch(() => undefined);
  }, 5_000);
  discordRecoveryTimer.unref?.();
}

const server = createSofiaApi(deps, {
  apiKeys: { [apiKey]: scopes },
  allowedOrigins: (process.env.SOFIA_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  runStore: new FileRunRecordStore(runStoreDirectory),
  usageStorePath: path.join(workspace, ".sofia", "api-usage.json"),
  ...(discordTransport ? { discordInteractionRoute: { transport: discordTransport } } : {}),
});
const port = Number(process.env.PORT ?? 3000);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
server.on("close", () => {
  void autonomyHost?.stop().catch(() => console.error("Autonomous development shutdown failed."));
  deps.closeSessionStore();
  void deps.closeBrowserProfiles?.().catch(() => console.error("Browser profile shutdown failed."));
});
server.listen(port, "0.0.0.0", () => {
  console.log("Sofia Agent API listening on port " + port);
  if (autonomyHost) {
    void (async () => {
      // Preflight the Docker daemon and immutable image before spending model
      // budget or creating a task branch. The verifier uses --pull=never.
      await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 5_000, maxBuffer: 64 * 1024 });
      await execFileAsync("docker", ["image", "inspect", sandboxImage], { timeout: 5_000, maxBuffer: 64 * 1024 });
      console.log("Sofia autonomous GitHub development enabled (verified Draft PR only).");
      await autonomyHost.start();
      console.log("Sofia autonomous GitHub development stopped.");
    })().catch((error) => {
      console.error("Sofia autonomous development unavailable; no cycle was started:", error instanceof Error ? error.name : "UnknownError");
    });
  }
  void telegramRuntime?.start().catch((error) => {
    console.error("Telegram integration failed to start:", error instanceof Error ? error.name : "UnknownError");
  });
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    discordAbort.abort();
    void autonomyHost?.stop().catch(() => console.error("Autonomous development shutdown failed."));
    if (typeof discordRecoveryTimer !== "undefined") clearInterval(discordRecoveryTimer);
    void discordTransport?.stop();
    void discordGatewayTransport?.stop();
    void telegramRuntime?.stop().catch(() => console.error("Telegram integration shutdown failed."));
    server.close();
  });
}
