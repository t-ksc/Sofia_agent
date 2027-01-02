import { mkdirSync } from "node:fs";
import path from "node:path";
import { createSofiaApi } from "./server.js";
import { FileRunRecordStore } from "./run-record-store.js";
import { createSofiaAgentDependenciesWithSessions } from "../models/factory.js";
import { createDiscordInteractionTransport } from "../integrations/messaging/discord-interaction-transport.js";
import { createDiscordGatewayTransport } from "../integrations/messaging/discord-gateway-transport.js";
import { createDiscordReplySender } from "../integrations/messaging/discord-reply-sender.js";
import { DISCORD_ADDITIONAL_COMMAND_NAMES } from "../integrations/messaging/discord-slash-command.js";
import { FileChatMessageDeduplicator } from "../integrations/file-chat-deduplicator.js";
import { parseDiscordIdAllowlist } from "../integrations/messaging/discord-allowlist.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";
import { createDiscordMessageHandler } from "./discord-message-handler.js";
import { discordAccessDenial, discordAccessDenialThai, logDiscordAccessDenied } from "../integrations/messaging/discord-access.js";
import { isDiscordVoiceCommand } from "../voice/commands.js";
import { createTelegramMessagingRuntime } from "../integrations/messaging/telegram-runtime.js";
import { ArmyService } from "../army/army-service.js";
import { FileArmyRepository } from "../army/file-army-repository.js";
import { ArmyRunService } from "../army/army-run-service.js";
import { FileArmyRunRepository } from "../army/file-army-run-repository.js";
import { ArmyCollaborationService, FileArmyCollaborationRepository } from "../army/army-collaboration.js";
import { sofiaStateDirectory } from "../platform/state-directory.js";
import { ChatApprovalBroker } from "../integrations/messaging/chat-approval.js";
import { createDiscordApprovalAdapter } from "../integrations/messaging/discord-approval-adapter.js";
import { createHash } from "node:crypto";
import { installProcessErrorHandlers } from "../platform/socket-guard.js";
import { restartRecoveryNotice } from "../brain/job-recovery-notice.js";
import { setOwnerReplyWaiter } from "../integrations/messaging/owner-reply.js";
import { loadOwnerPrincipals, ownerFullAccessEnabled } from "../security/owner-access.js";
import { createDiscordVoiceRuntime, type DiscordVoiceRuntime } from "../voice/runtime.js";
import { parseDiscordVoiceCommand } from "../voice/commands.js";
import { registerDiscordVoiceCommands } from "../voice/register-commands.js";
import { logSpeechProbe } from "../voice/probe.js";
import { probeResolvedSpeech, resolveDiscordSpeechRuntime } from "../voice/providers.js";
import type { DiscordGatewayTransport } from "../integrations/messaging/discord-gateway-transport.js";
import { startAssistantScheduler, stopAssistantScheduler } from "../scheduler/runtime.js";
import type { AssistantDestination } from "../scheduler/store.js";
import { RuntimeWatchdog, setRuntimeWatchdog } from "../watchdog/runtime-watchdog.js";
import { LiveComputerRuntime } from "../computer/runtime.js";
import { ComputerOwnerGate, ownerPrincipalsFromEnv } from "../computer/owner.js";
import { loadComputerUseConfig } from "../computer/config.js";

installProcessErrorHandlers();

const processStartedAt = Date.now();
const workspace = path.resolve(process.env.SOFIA_WORKSPACE ?? process.cwd());
const apiKey = process.env.SOFIA_API_KEY?.trim();
if (!apiKey) throw new Error("SOFIA_API_KEY is required.");
const scopes = (process.env.SOFIA_API_SCOPES ?? "agent:run,agent:read,army:read,army:write,army:execute").split(",").map((s) => s.trim()).filter(Boolean);
const runStoreDirectory = path.resolve(
  process.env.SOFIA_RUN_STORE_DIR ?? path.join(workspace, ".sofia", "api-runs"),
);
mkdirSync(runStoreDirectory, { recursive: true, mode: 0o700 });
const discordApprovalTimeoutMs = Number(process.env.SOFIA_CHAT_APPROVAL_TIMEOUT_MS ?? process.env.DISCORD_APPROVAL_TIMEOUT_MS);
const chatApprovals = new ChatApprovalBroker({
  ...(Number.isSafeInteger(discordApprovalTimeoutMs) && discordApprovalTimeoutMs >= 1_000
    ? { timeoutMs: discordApprovalTimeoutMs }
    : {}),
  autoApproveMode: ownerFullAccessEnabled() ? "owner" : process.env.SOFIA_BROWSER_AUTO_APPROVE,
  allowSensitiveAutoApprove: process.env.SOFIA_BROWSER_AUTO_APPROVE_SECRETS === "true",
  ownerPrincipals: (process.env.SOFIA_BROWSER_OWNER_PRINCIPALS ?? "").split(",").map((value) => value.trim()).filter(Boolean),
  onDeliveryError: (platform) => console.error("Chat approval prompt delivery failed:", platform),
});
const deps = await createSofiaAgentDependenciesWithSessions(workspace, chatApprovals.handler);
const armyService = new ArmyService(new FileArmyRepository(path.resolve(
  process.env.SOFIA_ARMY_STORE_DIR ?? sofiaStateDirectory("armies"),
)));
const armyCollaborationService = new ArmyCollaborationService(
  armyService,
  new FileArmyCollaborationRepository(path.resolve(
    process.env.SOFIA_ARMY_COLLABORATION_STORE_DIR ?? sofiaStateDirectory("army-collaboration"),
  )),
);
const armyRunService = deps.jobRuntime
  ? new ArmyRunService(
      armyService,
      new FileArmyRunRepository(path.resolve(
        process.env.SOFIA_ARMY_RUN_STORE_DIR ?? sofiaStateDirectory("army-runs"),
      )),
      deps.jobRuntime,
    )
  : undefined;
if (deps.jobRuntime) chatApprovals.setJobRuntime(deps.jobRuntime);
let jobRecoveryTimer: ReturnType<typeof setInterval> | undefined;
if (deps.jobRuntime) {
  const recoverJobs = async (): Promise<void> => {
    await deps.jobRuntime?.recoverInterruptedJobs?.();
  };
  await recoverJobs();
  jobRecoveryTimer = setInterval(() => {
    void recoverJobs().catch(() => undefined);
  }, 5_000);
  jobRecoveryTimer.unref?.();
}
chatApprovals.setAudit(deps.securityAudit);
setOwnerReplyWaiter(chatApprovals);
const apiPrincipalId = createHash("sha256").update(apiKey).digest("hex").slice(0, 32);
if (process.env.SOFIA_BROWSER_AUTO_APPROVE?.trim().toLowerCase() === "owner") {
  chatApprovals.addOwnerPrincipal(apiPrincipalId);
}
let discordTransport: ReturnType<typeof createDiscordInteractionTransport> | undefined;
let telegramRuntime: ReturnType<typeof createTelegramMessagingRuntime> | undefined;
const deliverAssistant = async (destination: AssistantDestination, text: string): Promise<void> => {
  const ownerDm = process.env.SOFIA_OWNER_DM_CHANNEL_ID?.trim();
  try {
    if (destination.platform === "discord" && discordTransport) {
      await discordTransport.sendMessage(destination.channelId, text);
      return;
    }
    if (destination.platform === "telegram") {
      const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
      if (!token) throw new Error("Telegram delivery is not configured.");
      const response = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: destination.channelId, text: text.slice(0, 3500) }),
      });
      if (!response.ok) throw new Error("Telegram delivery failed.");
      return;
    }
  } catch (error) {
    if (ownerDm && discordTransport && destination.channelId !== ownerDm) {
      await discordTransport.sendMessage(ownerDm, text);
      return;
    }
    throw error;
  }
};
if (deps.jobRuntime) {
  await startAssistantScheduler(deps.jobRuntime, { send: deliverAssistant });
}
const watchdog = new RuntimeWatchdog({
  ...(deps.jobRuntime ? { jobRuntime: deps.jobRuntime } : {}),
  gatewayStatus: () => discordGatewayTransport?.status?.() ?? { configured: Boolean(discordGatewayTransport), connected: false, reconnects: 0 },
});
setRuntimeWatchdog(watchdog);
watchdog.start();

const liveComputerConfig = loadComputerUseConfig();
const liveComputerOwners = new ComputerOwnerGate([...ownerPrincipalsFromEnv(), ...loadOwnerPrincipals()]);
if (process.env.SOFIA_BROWSER_AUTO_APPROVE?.trim().toLowerCase() === "owner" || ownerFullAccessEnabled()) {
  liveComputerOwners.add(apiPrincipalId);
}
let visionRoute: ReturnType<typeof deps.router.select> | undefined;
try {
  visionRoute = deps.router.listRoutes?.().find((route) => route.id === "vision") ?? deps.router.select("vision");
} catch {
  visionRoute = undefined;
}
const liveComputer = new LiveComputerRuntime({
  config: liveComputerConfig,
  owners: liveComputerOwners,
  chatApprovals,
  provider: deps.provider,
  ...(visionRoute ? { route: visionRoute } : {}),
});

// Telegram is an optional, explicitly enabled bridge into the existing Sofia API/Core.
telegramRuntime = createTelegramMessagingRuntime(process.env, workspace, undefined, chatApprovals, deps.conversationMemory);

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
let discordGatewayTransport: DiscordGatewayTransport | undefined;
let discordVoiceRuntime: DiscordVoiceRuntime | undefined;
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
    additionalCommandNames: [...DISCORD_ADDITIONAL_COMMAND_NAMES],
    allowedUserIds: discordUserIds,
    allowedChannelIds: discordChannelIds,
    getActiveVoiceChannelIds: () => discordVoiceRuntime?.listActiveVoiceChannelIds() ?? [],
    onError: (event, status) => console.error("Discord transport error:", event, status ?? ""),
  });
  const discordDeduplicator = new FileChatMessageDeduplicator(
    path.resolve(process.env.SOFIA_CHAT_DEDUPE_DIR ?? path.join(workspace, ".sofia", "chat-dedupe")),
  );
  if (!deps.jobRuntime) throw new Error("Durable job runtime is unavailable.");
  const discordAllowedUserIds = new Set(discordUserIds);
  const discordAllowedChannelIds = new Set(discordChannelIds);
  for (const userId of discordAllowedUserIds) {
    chatApprovals.addOwnerPrincipal("discord:" + userId);
    liveComputerOwners.add("discord:" + userId);
  }
  let discordSender = createDiscordReplySender(discordTransport);
  chatApprovals.registerAdapter(createDiscordApprovalAdapter(discordTransport));
  chatApprovals.setJobRuntime(deps.jobRuntime);
  const dispatchDiscordMessage = createDiscordMessageHandler({
    jobRuntime: deps.jobRuntime,
    sender: {
      sendMessage: (channelId, text, replyToMessageId, interactionId) =>
        discordSender.sendMessage(channelId, text, replyToMessageId, interactionId),
      sendPayload: (channelId, payload, replyToMessageId, interactionId) =>
        discordSender.sendPayload!(channelId, payload, replyToMessageId, interactionId),
    },
    deduplicator: discordDeduplicator,
    allowedUserIds: discordAllowedUserIds,
    allowedChannelIds: discordAllowedChannelIds,
    activeVoiceChannelIds: () => new Set(discordVoiceRuntime?.listActiveVoiceChannelIds() ?? []),
    signal: discordAbort.signal,
    approvalBroker: chatApprovals,
    liveComputer,
    ...(deps.conversationMemory ? { conversationMemory: deps.conversationMemory } : {}),
    ...(deps.securityController ? { securityController: deps.securityController } : {}),
    onHandlerError: (error) => {
      // Log only the error class, never task text, credentials, interaction tokens, or raw provider messages.
      console.error("Discord message handler failed:", error instanceof Error ? error.name : "UnknownError");
    },
    onChatError: (kind) => console.error("Discord messaging event:", kind),
  });
  const handleDiscordMessage = async (message: VerifiedDiscordMessage): Promise<void> => {
    // Gateway intake does not apply the Interactions allowlist, so reject
    // unauthorized users/channels before /status, /cancel, /resume, or chat.
    const denial = discordAccessDenial({
      userId: message.author.id,
      channelId: message.channelId,
      guildId: message.guildId,
      content: message.content,
      allowedUserIds: discordAllowedUserIds,
      allowedChannelIds: discordAllowedChannelIds,
      activeVoiceChannelIds: new Set(discordVoiceRuntime?.listActiveVoiceChannelIds() ?? []),
    });
    if (denial) {
      logDiscordAccessDenied(denial);
      if (message.fromInteraction || isDiscordVoiceCommand(message.content)) {
        await discordSender.sendMessage(
          message.channelId,
          discordAccessDenialThai(denial),
          undefined,
          message.id,
        );
      }
      return;
    }
    try {
      if (discordVoiceRuntime && await discordVoiceRuntime.handleMessage(message)) {
        return;
      }
      if (parseDiscordVoiceCommand(message.content)) {
        await discordSender.sendMessage(
          message.channelId,
          "โซเฟียเข้าห้องเสียงไม่ได้ค่ะ: ระบบเสียงยังไม่พร้อม ต้องเปิด Gateway และไลบรารีเสียงก่อน",
          undefined,
          message.id,
        );
        return;
      }
      await dispatchDiscordMessage(message);
    } catch (error) {
      console.error("discord.message_handler_failed " + JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack?.slice(0, 1_500) : undefined,
      }));
      if (message.fromInteraction) {
        await discordSender.sendMessage(
          message.channelId,
          "โซเฟียทำคำสั่งนี้ไม่สำเร็จค่ะ: " + (error instanceof Error ? error.message.slice(0, 120) : "UnknownError"),
          undefined,
          message.id,
        );
        return;
      }
      throw error;
    }
  };
  await discordTransport.start(discordAbort.signal, handleDiscordMessage);
  try {
    await registerDiscordVoiceCommands({
      botToken: discordBotToken,
      applicationId: process.env.DISCORD_APPLICATION_ID,
      guildId: process.env.DISCORD_GUILD_ID,
    });
  } catch (error) {
    console.error("Discord voice command registration failed:", error instanceof Error ? error.message : "UnknownError");
  }
  // Gateway intake is opt-in and reuses the exact same allowlisted shared handler.
  // MESSAGE_CONTENT must also be enabled for the application in Discord Developer Portal.
  if (process.env.DISCORD_GATEWAY_ENABLED?.trim().toLowerCase() === "true") {
    try {
      discordGatewayTransport = createDiscordGatewayTransport({
        botToken: discordBotToken,
        commandName: process.env.DISCORD_COMMAND_NAME?.trim() || "run",
        additionalCommandNames: [...DISCORD_ADDITIONAL_COMMAND_NAMES],
        onError: (event, status) => console.error("Discord Gateway event:", event, status ?? ""),
      });
      discordSender = createDiscordReplySender(discordTransport, discordGatewayTransport);
      await discordGatewayTransport.start(discordAbort.signal, handleDiscordMessage);
      try {
        discordVoiceRuntime = await createDiscordVoiceRuntime({
          gateway: discordGatewayTransport,
          jobRuntime: deps.jobRuntime,
          sender: discordSender,
          allowedUserIds: discordAllowedUserIds,
          allowedChannelIds: discordAllowedChannelIds,
          signal: discordAbort.signal,
          ...(deps.conversationMemory ? { conversationMemory: deps.conversationMemory } : {}),
          approvalBroker: chatApprovals,
          onError: (error) => console.error("Discord voice event:", error instanceof Error ? (error.stack ?? error.message) : "UnknownError"),
        });
        if (!discordVoiceRuntime.enabled) {
          console.error("Discord voice disabled: optional voice libraries or speech providers are unavailable.");
        }
      } catch (error) {
        discordVoiceRuntime = undefined;
        console.error("Discord voice disabled:", error instanceof Error ? error.name : "UnknownError");
      }
    } catch (error) {
      // An optional Gateway failure must not take down the existing API or slash-command transport.
      discordGatewayTransport = undefined;
      discordVoiceRuntime = undefined;
      console.error("Discord Gateway disabled:", error instanceof Error ? error.name : "UnknownError");
    }
  }
  try {
    const speech = await resolveDiscordSpeechRuntime();
    const probes = await probeResolvedSpeech(speech);
    logSpeechProbe("stt", probes.stt);
    logSpeechProbe("tts", probes.tts);
  } catch {
    logSpeechProbe("stt", { available: false, status: 0 });
    logSpeechProbe("tts", { available: false, status: 0 });
  }

  // Retry recovery notifications while the process is alive. A crashed worker may
  // still have an unexpired lease at startup; periodic list() calls let the runtime
  // mark it interrupted once that lease expires, then notify the user without a new restart.
  const notificationInFlight = new Set<string>();
  const notifyRecoveredJobs = async (): Promise<void> => {
    if (!deps.jobRuntime || !discordTransport || discordAbort.signal.aborted) return;
    await deps.jobRuntime.recoverInterruptedJobs?.();
    const recoveredJobs = await deps.jobRuntime.list();
    for (const job of recoveredJobs) {
      if (!job.ownerKeyId?.startsWith("discord:") || !job.notificationChannelId ||
          Date.parse(job.createdAt) >= processStartedAt || notificationInFlight.has(job.id)) continue;
      const continuing = (job.autoResumeAttempts ?? 0) > 0 && (job.status === "running" || job.status === "queued");
      if (continuing) {
        if (job.recoveryNoticeDelivered) continue;
      } else if (job.notificationDelivered || job.status === "queued" || job.status === "running") {
        continue;
      }
      notificationInFlight.add(job.id);
      try {
        const message = restartRecoveryNotice(job);
        if (!message) continue;
        await discordTransport.sendMessage(job.notificationChannelId, message);
        if (continuing) await deps.jobRuntime.markRecoveryNoticeDelivered?.(job.id);
        else await deps.jobRuntime.markNotificationDelivered?.(job.id);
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
  maxBodyBytes: 28_000_000,
  ...(discordTransport ? { discordInteractionRoute: { transport: discordTransport } } : {}),
  chatApprovals,
  liveComputer,
}, { service: armyService, collaboration: armyCollaborationService, ...(armyRunService ? { runs: armyRunService } : {}) });
const port = Number(process.env.PORT ?? 3000);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
server.on("close", () => {
  deps.closeSessionStore();
  void deps.closeBrowserProfiles?.().catch(() => console.error("Browser profile shutdown failed."));
});
server.listen(port, "0.0.0.0", () => {
  console.log("Sofia Agent API listening on port " + port);
  void armyRunService?.recover().catch((error) => {
    console.error("Army run recovery failed:", error instanceof Error ? error.name : "UnknownError");
  });
  void telegramRuntime?.start().catch((error) => {
    console.error("Telegram integration failed to start:", error instanceof Error ? error.name : "UnknownError");
  });
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // Mark in-flight jobs resumable before connections close, so the next deploy
    // resumes them (or restarts them from the original request) instead of failing.
    const persistJobs = deps.jobRuntime?.prepareForShutdown?.() ?? Promise.resolve([]);
    void persistJobs.catch(() => console.error("Persisting interrupted jobs on shutdown failed.")).finally(() => {
      server.close();
    });
    discordAbort.abort();
    chatApprovals.shutdown();
    if (typeof discordRecoveryTimer !== "undefined") clearInterval(discordRecoveryTimer);
    if (typeof jobRecoveryTimer !== "undefined") clearInterval(jobRecoveryTimer);
    void discordVoiceRuntime?.stop();
    watchdog.stop();
    setRuntimeWatchdog(undefined);
    stopAssistantScheduler();
    void discordTransport?.stop();
    void discordGatewayTransport?.stop();
    void telegramRuntime?.stop().catch(() => console.error("Telegram integration shutdown failed."));
  });
}
