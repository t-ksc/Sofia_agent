import type { JobRuntime } from "../../brain/job-runtime.js";
import type { ChatMessageDeduplicator } from "../chat-adapter.js";
import { createSofiaMessagingHandler } from "./sofia-handler.js";
import type { VerifiedDiscordMessage } from "./discord.js";
import { buildDiscordSessionContext, waitForDiscordTask } from "./discord-durable-job.js";
import type { InboundMessage } from "./types.js";
import { messagingSessionKey } from "./session-key.js";
import type { DiscordApprovalBroker } from "./discord-approval.js";
import { browserScreenshotStore } from "../../browser/screenshot-store.js";
import type { DiscordOutboundPayload } from "./discord-multipart.js";
import type { ConversationMemoryService } from "../../memory/service.js";
import { conversationMemoryKey } from "../../memory/conversation-key.js";
import { presentSofiaReply } from "../../persona/sofia-persona.js";
import { splitMessage } from "./format.js";
import { ingestDiscordAttachments, appendMediaContext, defaultImageTask } from "../../media/ingest.js";
import type { ChatImage } from "../../models/types.js";

export interface DiscordChatSender {
  sendMessage(channelId: string, text: string, replyToMessageId?: string, interactionId?: string): Promise<{ messageId: string }>;
  sendPayload?(channelId: string, payload: DiscordOutboundPayload, replyToMessageId?: string, interactionId?: string): Promise<{ messageId: string }>;
}

export interface DiscordSharedChatHandlerOptions {
  runtime: JobRuntime;
  sender: DiscordChatSender;
  deduplicator: ChatMessageDeduplicator;
  allowedUserIds: ReadonlySet<string>;
  allowedChannelIds: ReadonlySet<string>;
  signal: AbortSignal;
  commandPrefix?: string;
  pollIntervalMs?: number;
  approvalBroker?: DiscordApprovalBroker;
  conversationMemory?: ConversationMemoryService;
  onError?: (kind: "completion_delivery_failed" | "completion_wait_failed" | "screenshot_delivery_failed") => void;
  fetchImpl?: typeof fetch;
}

function sanitizeDiscordReply(text: string): string {
  return text
    .replace(/"imageBase64"\s*:\s*"[^"]*"/g, '"screenshotCaptured":true')
    .replace(/\bimageBase64\b/g, "screenshot");
}

function formatDiscordJobReply(status: string, jobId: string, summary: string): string {
  const answer = presentSofiaReply(sanitizeDiscordReply(summary)).trim();
  if (status === "reconciling") return answer;
  if (status === "completed") {
    return answer + (jobId ? "\n\n`" + jobId + "`" : "");
  }
  return (answer || ("Sofia job " + status + ".")) + (jobId ? "\n\n`" + jobId + "`" : "");
}

async function deliverDiscordResult(
  sender: DiscordChatSender,
  channelId: string,
  text: string,
  screenshots: Array<{ bytes: Uint8Array; contentType: string }> = [],
): Promise<void> {
  const chunks = splitMessage(sanitizeDiscordReply(text), 1_900);
  const first = chunks[0] ?? "";
  if (screenshots.length && sender.sendPayload) {
    await sender.sendPayload(channelId, {
      content: first,
      files: screenshots.slice(0, 5).map((screenshot, index) => ({
        filename: "sofia-screenshot-" + (index + 1) + ".png",
        contentType: screenshot.contentType,
        bytes: screenshot.bytes,
      })),
    });
  } else {
    await sender.sendMessage(channelId, first);
  }
  for (const chunk of chunks.slice(1)) {
    await sender.sendMessage(channelId, chunk);
  }
}

/**
 * Routes verified Discord messages through the transport-neutral dispatcher
 * used by Telegram. The handler is scoped to one inbound identity so concurrent
 * Discord users can never share a mutable principal or channel context.
 */
export function createDiscordSharedChatHandler(options: DiscordSharedChatHandlerOptions) {
  return async (message: VerifiedDiscordMessage): Promise<string | void> => {
    const senderId = message.author.id;
    const channelId = message.channelId;
    const principalId = "discord:" + senderId;
    const sessionKey = messagingSessionKey({ platform: "discord", userId: senderId, channelId, conversationId: channelId });
    const memoryKey = conversationMemoryKey({
      platform: "discord",
      tenantId: principalId,
      userId: senderId,
      channelId,
      conversationId: channelId,
    });

    const client = {
      async start(input: { task: string; context?: string; sessionId?: string; attachments?: Array<{ id: string; filename?: string; contentType?: string; sizeBytes?: number; url?: string }> }) {
        options.signal.throwIfAborted();
        const session = sessionKey;
        const media = await ingestDiscordAttachments(input.attachments ?? message.attachments ?? [], {
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl, skipDnsCheck: true } : {}),
        });
        const task = defaultImageTask(input.task, media) || input.task;
        const durableMemory = options.conversationMemory?.enabled
          ? await options.conversationMemory.buildContext({
              conversationKey: memoryKey,
              principalId,
              platform: "discord",
              task,
            })
          : "";
        const legacyMemory = options.conversationMemory?.enabled
          ? ""
          : await buildDiscordSessionContext(options.runtime, session);
        const context = appendMediaContext(
          [input.context, durableMemory, legacyMemory]
            .filter((value) => typeof value === "string" && value.trim())
            .join("\n\n"),
          media,
        );
        if (options.conversationMemory?.enabled) {
          await options.conversationMemory.recordUserTurn({
            conversationKey: memoryKey,
            platform: "discord",
            principalId,
            text: task + (media.images.length ? "\n[Attached images: " + media.images.length + "]" : ""),
          });
        }
        const job = await options.runtime.submit({
          task,
          principalId,
          ownerKeyId: principalId,
          notificationChannelId: channelId,
          sessionKey: session,
          sessionTask: task,
          ...(context ? { context } : {}),
          ...(media.images.length ? { images: media.images as ChatImage[] } : {}),
        });
        options.approvalBroker?.bindJob({
          jobId: job.id,
          userId: senderId,
          channelId,
          principalId,
        });
        return { id: job.id, status: job.status };
      },
    };

    const handler = createSofiaMessagingHandler({
      client,
      accessPolicy: {
        isAllowed(input) {
          return input.platform === "discord" &&
            input.senderId === senderId &&
            input.conversationId === channelId &&
            options.allowedUserIds.has(senderId) &&
            options.allowedChannelIds.has(channelId);
        },
      },
      deduplicator: options.deduplicator,
      commandPrefix: options.commandPrefix ?? "/run",
      naturalLanguageEnabled: true,
      onAccepted: ({ runId }) => {
        void waitForDiscordTask({ id: runId, runtime: options.runtime }, {
          signal: options.signal,
          pollIntervalMs: options.pollIntervalMs,
          onProgress: async (job) => {
            const steps = job.snapshot?.completedStepIds?.length ?? 0;
            await options.sender.sendMessage(channelId, "Sofia progress: " + steps + " steps completed for job " + job.id.slice(0, 8) + ".");
          },
        })
          .then(async (result) => {
            const job = await options.runtime.get(result.id);
            const response = formatDiscordJobReply(result.status, result.id, result.summary);
            if (options.conversationMemory?.enabled) {
              await options.conversationMemory.recordAssistantTurn({
                conversationKey: memoryKey,
                platform: "discord",
                principalId,
                summary: result.summary,
                jobId: result.id,
                ...(job?.snapshot?.observations ? { observations: job.snapshot.observations } : {}),
              }).catch(() => undefined);
              if ((message.attachments ?? []).length) {
                await options.conversationMemory.recordImageDescription({
                  conversationKey: memoryKey,
                  platform: "discord",
                  description: result.summary,
                }).catch(() => undefined);
              }
            }
            const brainRunId = job?.snapshot?.runId;
            const screenshots = brainRunId ? browserScreenshotStore.takeAll(brainRunId, principalId) : [];
            try {
              await deliverDiscordResult(options.sender, channelId, response, screenshots);
            } catch {
              options.onError?.("screenshot_delivery_failed");
              await options.sender.sendMessage(
                channelId,
                sanitizeDiscordReply(response).slice(0, 1_800) + "\nSofia could not attach the screenshot to this channel.",
              );
            }
            await options.runtime.markNotificationDelivered?.(result.id);
            options.approvalBroker?.unbindJob(result.id);
            if (brainRunId) browserScreenshotStore.clear(brainRunId);
          })
          .catch(async () => {
            options.onError?.("completion_wait_failed");
            options.approvalBroker?.unbindJob(runId);
            try {
              await options.sender.sendMessage(channelId, "Sofia could not report the final result for job " + runId + ". Check the job status.");
            } catch {
              options.onError?.("completion_delivery_failed");
            }
          });
      },
    });

    const inbound: InboundMessage = {
      platform: "discord",
      messageId: message.id,
      identity: {
        platform: "discord",
        userId: senderId,
        channelId,
        conversationId: channelId,
        ...(message.author.username ? { displayName: message.author.username } : {}),
      },
      text: message.content,
      attachments: (message.attachments ?? []).map((item) => ({
        id: item.id,
        ...(item.filename ? { filename: item.filename } : {}),
        ...(item.contentType ? { contentType: item.contentType } : {}),
        ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        ...(item.url ? { url: item.url } : {}),
      })),
      receivedAt: message.createdAt,
    };
    return handler(inbound);
  };
}
