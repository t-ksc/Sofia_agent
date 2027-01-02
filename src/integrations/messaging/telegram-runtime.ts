import path from "node:path";
import { SofiaApiError, SofiaClient } from "../../sdk/client.js";
import { FileChatMessageDeduplicator } from "../file-chat-deduplicator.js";
import { createMessagingGateway, type MessagingGateway } from "./gateway.js";
import { createMessagingAccessCheck, createSofiaMessagingHandler } from "./sofia-handler.js";
import { createTelegramAdapter } from "./telegram.js";
import { createTelegramHttpTransport } from "./telegram-http-transport.js";
import type { OutboundMessage } from "./types.js";
import { presentSofiaReply } from "../../persona/sofia-persona.js";
import { redactSecrets } from "../../security/guard.js";
import { createHash } from "node:crypto";
import type { ChatApprovalBroker } from "./chat-approval.js";
import { parseChatApprovalButton, parseChatApprovalText } from "./chat-approval.js";
import { createTelegramApprovalAdapter } from "./telegram-approval-adapter.js";
import { browserScreenshotStore } from "../../browser/screenshot-store.js";
import type { ConversationMemoryService } from "../../memory/service.js";
import { chatConversationSessionId } from "../../memory/conversation-key.js";
import { appendMediaContext, defaultImageTask, ingestMessagingAttachments } from "../../media/ingest.js";
import { telegramMessageAttachments, telegramMessageText } from "./telegram.js";
import type { ChatRunStarter } from "../chat-adapter.js";
import { handleVaultCommand } from "../../security/vault.js";
import { handleAssistantChat } from "../../scheduler/commands.js";
import { getAssistantScheduler } from "../../scheduler/runtime.js";
import type { AssistantScheduler } from "../../scheduler/assistant-scheduler.js";
import type { LiveComputerRuntime } from "../../computer/runtime.js";

export interface TelegramMessagingRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface TelegramRunResult {
  id: string;
  status: string;
  result?: { output?: string };
  error?: string;
}

function classifyRunWaitFailure(error: unknown): string {
  let current: unknown = error;
  let timedOut = false;
  let aborted = false;
  // SofiaClient wraps the last transient API error as Error.cause on timeout.
  // Walk a bounded cause chain so the original HTTP status is not lost.
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof SofiaApiError) return "api_http_" + current.status;
    if (/timed out waiting/i.test(current.message)) timedOut = true;
    if (/abort/i.test(current.message)) aborted = true;
    current = "cause" in current ? current.cause : undefined;
  }
  if (timedOut) return "timeout";
  if (aborted) return "aborted";
  return "network_or_unknown";
}

/**
 * Wait for an accepted run to reach a terminal state and send its actual result
 * to the originating Telegram conversation. Kept separate for deterministic tests.
 */
export async function reportTelegramRunCompletion(input: {
  runId: string;
  conversationId: string;
  waitForRun: (id: string, options: { timeoutMs: number; intervalMs: number }) => Promise<TelegramRunResult>;
  send: (message: OutboundMessage) => Promise<boolean>;
  onWarning?: (event: string) => void;
  onEvent?: (event: string) => void;
}): Promise<void> {
  let run: TelegramRunResult;
  try {
    run = await input.waitForRun(input.runId, { timeoutMs: 24 * 60 * 60 * 1_000, intervalMs: 1_000 });
  } catch (error) {
    const failureKind = classifyRunWaitFailure(error);
    input.onWarning?.("telegram_run_wait_failed run_id=" + input.runId + " kind=" + failureKind);
    try {
      const delivered = await input.send({
        conversationId: input.conversationId,
        text: "Sofia could not retrieve the final result for run " + input.runId + ". The task may still be running; check the Sofia run status.",
      });
      if (delivered) input.onEvent?.("telegram_run_status_notice_delivered run_id=" + input.runId);
      else input.onWarning?.("telegram_completion_delivery_failed run_id=" + input.runId);
    } catch {
      input.onWarning?.("telegram_completion_delivery_failed run_id=" + input.runId);
    }
    return;
  }

  input.onEvent?.("telegram_run_terminal run_id=" + input.runId + " status=" + run.status);
  const output = typeof run.result?.output === "string"
    ? String(redactSecrets(run.result.output)).trim()
    : "";
  let text: string;
  if (run.status === "completed") {
    text = output || "The run completed but returned no text output.";
  } else {
    const status = ["failed", "cancelled", "queued", "running"].includes(run.status) ? run.status : "unknown";
    const safeError = typeof run.error === "string"
      ? String(redactSecrets(run.error)).replace(/[\r\n\t]+/g, " ").slice(0, 240).trim()
      : "";
    text = "Sofia task " + status + ".\nRun ID: " + input.runId +
      (status === "failed"
        ? (safeError ? "\nReason: " + safeError : "\nNo safe error detail was returned by the API.")
        : "");
  }

  try {
    const delivered = await input.send({ conversationId: input.conversationId, text: presentSofiaReply(text) });
    if (delivered) input.onEvent?.("telegram_run_result_delivered run_id=" + input.runId);
    else input.onWarning?.("telegram_completion_delivery_failed run_id=" + input.runId);
  } catch {
    input.onWarning?.("telegram_completion_delivery_failed run_id=" + input.runId);
  }
}


/** Parse immutable Telegram user IDs; reject empty, malformed, or duplicate entries. */
export function parseTelegramUserAllowlist(value: string): ReadonlySet<string> {
  return parseTelegramIds(value, /^\d{1,20}$/, "TELEGRAM_ALLOWED_USER_IDS");
}

/** Telegram group/channel chat IDs may be negative; private chats are typically positive. */
export function parseTelegramChatAllowlist(value: string): ReadonlySet<string> {
  return parseTelegramIds(value, /^-?\d{1,20}$/, "TELEGRAM_ALLOWED_CHAT_IDS");
}

function parseTelegramIds(value: string, pattern: RegExp, name: string): ReadonlySet<string> {
  const entries = value.split(",").map((entry) => entry.trim());
  if (!entries.length || entries.some((entry) => !entry || !pattern.test(entry))) {
    throw new Error(name + " must be a comma-separated list of valid numeric IDs.");
  }
  const ids = new Set(entries);
  if (ids.size !== entries.length) throw new Error(name + " must not contain duplicate IDs.");
  return ids;
}

export interface TelegramMessagingEnvironment {
  SOFIA_MESSAGING_ENABLED?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_ALLOWED_USER_IDS?: string;
  TELEGRAM_ALLOWED_CHAT_IDS?: string;
  SOFIA_API_KEY?: string;
  SOFIA_API_BASE_URL?: string;
  RAILWAY_PUBLIC_DOMAIN?: string;
  SOFIA_CHAT_DEDUPE_DIR?: string;
}

/**
 * Build the optional Telegram bridge using the existing Sofia API and command
 * dispatcher. Missing/invalid optional configuration disables Telegram without
 * taking the core API offline. Ordinary text and /run commands can start agent work
 * through the shared handler; authorization and deduplication still apply.
 */
export function createTelegramMessagingRuntime(
  env: TelegramMessagingEnvironment = process.env,
  workspace = process.cwd(),
  onWarning: (message: string) => void = (message) => console.error(message),
  approvals?: ChatApprovalBroker,
  conversationMemory?: ConversationMemoryService,
  assistantScheduler?: AssistantScheduler,
  liveComputer?: LiveComputerRuntime,
): TelegramMessagingRuntime | undefined {
  const requested = env.SOFIA_MESSAGING_ENABLED === "true";
  if (!requested) return undefined;

  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const rawUsers = env.TELEGRAM_ALLOWED_USER_IDS?.trim();
  const rawChats = env.TELEGRAM_ALLOWED_CHAT_IDS?.trim();
  const apiKey = env.SOFIA_API_KEY?.trim();
  const railwayDomain = env.RAILWAY_PUBLIC_DOMAIN?.trim();
  const baseUrl = env.SOFIA_API_BASE_URL?.trim() ||
    (railwayDomain ? "https://" + railwayDomain.replace(/^https?:\/\//i, "").replace(/\/$/, "") : "");

  if (!token || !rawUsers || !rawChats || !apiKey || !baseUrl) {
    onWarning("Telegram integration disabled: token, API connection, and explicit user/chat allowlists are required.");
    return undefined;
  }

  try {
    const allowedUsers = parseTelegramUserAllowlist(rawUsers);
    const allowedChats = parseTelegramChatAllowlist(rawChats);
    // Owner-only reporting must map one Telegram user to that same private chat.
    // This rejects multi-user allowlists and group/channel chat destinations.
    if (allowedUsers.size !== 1 || allowedChats.size !== 1 ||
        [...allowedUsers][0] !== [...allowedChats][0] || [...allowedChats][0]?.startsWith("-")) {
      throw new Error("Telegram owner-only mode requires exactly one matching private user and chat ID.");
    }
    const apiClient = new SofiaClient({ apiKey, baseUrl });
    const apiPrincipalId = createHash("sha256").update(apiKey).digest("hex").slice(0, 32);
    const ownerUserId = [...allowedUsers][0]!;
    const ownerChatId = [...allowedChats][0]!;
    approvals?.addOwnerPrincipal("telegram:" + ownerUserId);
    liveComputer?.owners.add("telegram:" + ownerUserId);
    const accessPolicy = {
      isAllowed(input: { platform: "telegram" | "discord" | "slack"; senderId: string; conversationId: string }) {
        return input.platform === "telegram" &&
          input.senderId === input.conversationId &&
          allowedUsers.has(input.senderId) &&
          allowedChats.has(input.conversationId);
      },
    };
    const dedupeDirectory = path.resolve(env.SOFIA_CHAT_DEDUPE_DIR ?? path.join(workspace, ".sofia", "chat-dedupe"));
    const deduplicator = new FileChatMessageDeduplicator(dedupeDirectory);
    let gateway: MessagingGateway | undefined;
    const telegramTransport = createTelegramHttpTransport({
      token,
      onError: (event, status, failureKind) => onWarning(
        "Telegram transport " + event +
        (failureKind ? " [" + failureKind + "]" : "") +
        (typeof status === "number" ? " (HTTP " + status + ")" : "") + ".",
      ),
    });
    const client: ChatRunStarter & { waitForRun: SofiaClient["waitForRun"] } = {
      waitForRun: (id, options) => apiClient.waitForRun(id, options),
      async start(input, signal, options) {
        const media = await ingestMessagingAttachments(input.attachments ?? [], {
          resolveBytes: async (attachment) => {
            if (!telegramTransport.downloadFile) return undefined;
            return Buffer.from(await telegramTransport.downloadFile(attachment.id));
          },
        });
        const task = defaultImageTask(input.task, media) || input.task;
        const context = appendMediaContext(input.context, media);
        return apiClient.start({
          task,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(context ? { context } : {}),
          ...(media.images.length ? { images: media.images } : {}),
        }, signal, options);
      },
    };
    const handler = createSofiaMessagingHandler({
      client, accessPolicy, deduplicator, commandPrefix: "/run",
      onAccepted: ({ runId, runStatus, message }) => {
        onWarning("Telegram messaging event: telegram_run_accepted run_id=" + runId + " status=" + runStatus + ".");
        approvals?.bindTarget({
          platform: "telegram",
          userId: message.identity.userId,
          channelId: message.identity.conversationId,
          principalId: apiPrincipalId,
          apiRunId: runId,
        });
        // Poll in the background so one long task does not block incoming Telegram updates.
        void reportTelegramRunCompletion({
          runId,
          conversationId: message.identity.conversationId,
          waitForRun: (id, options) => client.waitForRun(id, options),
          send: async (outbound) => {
            const target = approvals?.findTargetByApiRun(runId);
            const brainRunId = target?.brainRunId;
            const screenshots = brainRunId ? browserScreenshotStore.takeAll(brainRunId, apiPrincipalId) : [];
            if (screenshots.length && telegramTransport.sendPhoto) {
              try {
                for (const [index, screenshot] of screenshots.entries()) {
                  const caption = index === 0 ? outbound.text.slice(0, 1024) : "Screenshot " + (index + 1);
                  await telegramTransport.sendPhoto(outbound.conversationId, caption, screenshot.bytes, "sofia-screenshot-" + (index + 1) + ".png");
                }
                if (outbound.text.length > 1024) {
                  await telegramTransport.sendMessage(outbound.conversationId, outbound.text);
                }
                approvals?.unbindTarget({ platform: "telegram", userId: ownerUserId, channelId: ownerChatId, apiRunId: runId, brainRunId });
                return true;
              } catch {
                onWarning("Telegram messaging warning: telegram_screenshot_delivery_failed.");
              }
            }
            const delivered = gateway ? await gateway.send("telegram", outbound) : false;
            approvals?.unbindTarget({ platform: "telegram", userId: ownerUserId, channelId: ownerChatId, apiRunId: runId, ...(brainRunId ? { brainRunId } : {}) });
            return delivered;
          },
          onWarning: (event) => onWarning("Telegram messaging warning: " + event + "."),
          onEvent: (event) => onWarning("Telegram messaging event: " + event + "."),
        });
      },
    });
    if (approvals) approvals.registerAdapter(createTelegramApprovalAdapter(telegramTransport));
    const adapter = createTelegramAdapter(telegramTransport);
    const originalStart = adapter.start.bind(adapter);
    adapter.start = async (signal, onMessage) => {
      await telegramTransport.start(signal, async (update) => {
        const callback = update.callback_query;
        if (callback?.id && callback.data && callback.from?.id && callback.message?.chat?.id) {
          const userId = String(callback.from.id);
          const chatId = String(callback.message.chat.id);
          if (!allowedUsers.has(userId) || !allowedChats.has(chatId) || userId !== chatId) return;
          const decision = parseChatApprovalButton(callback.data);
          if (decision && approvals) {
            const result = approvals.decide({
              approvalId: decision.approvalId,
              decision: decision.decision,
              platform: "telegram",
              userId,
              channelId: chatId,
              principalId: apiPrincipalId,
            });
            await telegramTransport.answerCallbackQuery?.(callback.id, result.accepted ? "Recorded" : "Rejected");
            await telegramTransport.sendMessage(chatId, result.accepted
              ? (decision.decision === "approve" ? "Approved. Sofia will continue." : "Denied. Sofia will not perform that action.")
              : "This approval cannot be accepted.");
          }
          return;
        }
        const msg = update.message;
        const attachments = msg ? telegramMessageAttachments(msg) : [];
        const text = msg ? telegramMessageText(msg) : "";
        if (!msg || !Number.isSafeInteger(update.update_id) || !Number.isSafeInteger(msg.message_id) ||
            !msg.from || !msg.chat || (!text && attachments.length === 0)) return;
        const inbound = {
          platform: "telegram" as const,
          messageId: String(msg.message_id),
          identity: {
            platform: "telegram" as const,
            userId: String(msg.from.id),
            channelId: String(msg.chat.id),
            conversationId: String(msg.chat.id),
          },
          text,
          attachments,
          receivedAt: msg.date * 1000,
        };
        await onMessage(inbound);
      });
    };
    void originalStart;
    gateway = createMessagingGateway({
      enabled: true,
      adapters: [adapter],
      allowUser: createMessagingAccessCheck(accessPolicy),
      // The command handler owns the shared dedupe claim. Do not claim it twice in the gateway.
      maxMessagesPerWindow: 5,
      rateWindowMs: 60_000,
      onMessage: async (message) => {
        const decision = parseChatApprovalText(message.text);
        if (decision && approvals) {
          if (!allowedUsers.has(message.identity.userId) || !allowedChats.has(message.identity.conversationId)) return;
          const result = approvals.decide({
            approvalId: decision.approvalId,
            decision: decision.decision,
            platform: "telegram",
            userId: message.identity.userId,
            channelId: message.identity.conversationId,
            principalId: apiPrincipalId,
          });
          await telegramTransport.sendMessage(message.identity.conversationId, result.accepted
            ? (decision.decision === "approve" ? "Approved. Sofia will continue." : "Denied. Sofia will not perform that action.")
            : "This approval cannot be accepted.");
          return;
        }
        if (approvals && "consumeOwnerText" in approvals && approvals.consumeOwnerText({
          platform: "telegram",
          userId: message.identity.userId,
          channelId: message.identity.conversationId,
          principalId: apiPrincipalId,
          text: message.text,
        })) {
          await telegramTransport.sendMessage(message.identity.conversationId, "Reply received. Sofia will continue.");
          return;
        }
        try {
          const vaultReply = await handleVaultCommand(apiPrincipalId, message.text);
          if (vaultReply) {
            await telegramTransport.sendMessage(message.identity.conversationId, vaultReply);
            return;
          }
        } catch (error) {
          await telegramTransport.sendMessage(message.identity.conversationId, error instanceof Error ? error.message : "Vault command failed.");
          return;
        }
        if (conversationMemory) {
          const memoryReply = await conversationMemory.handleCommand({
            text: message.text,
            conversationKey: apiPrincipalId + ":" + chatConversationSessionId("telegram", message.identity.userId, message.identity.conversationId),
            principalId: apiPrincipalId,
            platform: "telegram",
          });
          if (memoryReply) {
            await telegramTransport.sendMessage(message.identity.conversationId, memoryReply);
            return;
          }
        }
        if (liveComputer?.enabled()) {
          const handled = await liveComputer.handleChat({
            text: message.text,
            principalId: "telegram:" + message.identity.userId,
            channelKey: "telegram:" + message.identity.conversationId,
            userId: message.identity.userId,
            platform: "telegram",
            announce: async (text) => {
              await telegramTransport.sendMessage(message.identity.conversationId, text);
            },
            announceImage: async (caption, bytes, mimeType = "image/png") => {
              if (telegramTransport.sendPhoto) {
                const isJpeg = mimeType === "image/jpeg";
                await telegramTransport.sendPhoto(
                  message.identity.conversationId,
                  caption.slice(0, 1024),
                  bytes,
                  isJpeg ? "sofia-screen.jpg" : "sofia-screen.png",
                );
              } else {
                await telegramTransport.sendMessage(message.identity.conversationId, caption);
              }
            },
          });
          if (handled) return;
        }
        const scheduler = assistantScheduler ?? getAssistantScheduler();
        if (scheduler) {
          const assistantReply = await handleAssistantChat({
            text: message.text,
            destination: {
              platform: "telegram",
              channelId: message.identity.conversationId,
              ownerKeyId: "telegram:" + message.identity.userId,
            },
            scheduler,
          });
          if (assistantReply) {
            await telegramTransport.sendMessage(message.identity.conversationId, assistantReply);
            return;
          }
        }
        return handler(message);
      },
      logger: {
        info: (event) => onWarning("Telegram messaging event: " + event + "."),
        warn: (event) => onWarning("Telegram messaging warning: " + event + "."),
      },
    });
    return {
      start: () => gateway.start(),
      stop: () => gateway.stop(),
    };
  } catch (error) {
    // Report only the static validation message from our own constructors. Never log
    // environment values, bot tokens, API keys, or provider response bodies.
    const safeMessage = error instanceof Error && [
      "TELEGRAM_ALLOWED_USER_IDS must be a comma-separated list of valid numeric IDs.",
      "TELEGRAM_ALLOWED_CHAT_IDS must be a comma-separated list of valid numeric IDs.",
      "TELEGRAM_ALLOWED_USER_IDS must not contain duplicate IDs.",
      "TELEGRAM_ALLOWED_CHAT_IDS must not contain duplicate IDs.",
      "Telegram bot token has an invalid format.",
      "Telegram poll timeout must be an integer between 1 and 50 seconds.",
      "Telegram owner-only mode requires exactly one matching private user and chat ID.",
    ].includes(error.message) ? error.message : "Telegram configuration validation failed; check required variable values and API URL format.";
    onWarning("Telegram integration disabled: " + safeMessage);
    return undefined;
  }
}
