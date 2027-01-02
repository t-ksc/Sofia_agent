import type { JobRuntime } from "../brain/job-runtime.js";
import type { ChatMessageDeduplicator } from "../integrations/chat-adapter.js";
import type { DiscordChatSender } from "../integrations/messaging/discord-shared-chat-handler.js";
import { createDiscordSharedChatHandler } from "../integrations/messaging/discord-shared-chat-handler.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";
import {
  parseDiscordApprovalCommand,
  parseDiscordApprovalCustomId,
  type DiscordApprovalBroker,
} from "../integrations/messaging/discord-approval.js";
import type { ConversationMemoryService } from "../memory/service.js";
import { conversationMemoryKey } from "../memory/conversation-key.js";
import { handleVaultCommand } from "../security/vault.js";
import { isOwnerPrincipal, loadOwnerPrincipals } from "../security/owner-access.js";
import { handleAssistantChat } from "../scheduler/commands.js";
import { getAssistantScheduler } from "../scheduler/runtime.js";
import type { AssistantScheduler } from "../scheduler/assistant-scheduler.js";
import {
  approvalApprovedNotice,
  approvalDeniedNotice,
  approvalRejectedNotice,
  approvalReplayNotice,
  ownerReplyReceivedNotice,
  resumeNeedsCheckNotice,
} from "../persona/i18n.js";
import { presentSofiaReply } from "../persona/sofia-persona.js";
import type { LiveComputerRuntime } from "../computer/runtime.js";
import { discordAccessDenial } from "../integrations/messaging/discord-access.js";

export interface DiscordMessageHandlerOptions {
  jobRuntime: JobRuntime;
  sender: DiscordChatSender;
  deduplicator: ChatMessageDeduplicator;
  allowedUserIds: ReadonlySet<string>;
  allowedChannelIds: ReadonlySet<string>;
  activeVoiceChannelIds?: () => ReadonlySet<string>;
  signal: AbortSignal;
  securityController?: { assertRunning(): void };
  approvalBroker?: DiscordApprovalBroker;
  conversationMemory?: ConversationMemoryService;
  assistantScheduler?: AssistantScheduler;
  liveComputer?: LiveComputerRuntime;
  pollIntervalMs?: number;
  onHandlerError?: (error: unknown) => void;
  onChatError?: (kind: "completion_delivery_failed" | "completion_wait_failed" | "screenshot_delivery_failed") => void;
}

export function isDiscordPrincipalAllowed(
  message: VerifiedDiscordMessage,
  allowedUserIds: ReadonlySet<string>,
  allowedChannelIds: ReadonlySet<string>,
  activeVoiceChannelIds?: ReadonlySet<string>,
): boolean {
  return discordAccessDenial({
    userId: message.author.id,
    channelId: message.channelId,
    guildId: message.guildId,
    content: message.content,
    allowedUserIds,
    allowedChannelIds,
    activeVoiceChannelIds,
  }) === undefined;
}

/**
 * Shared Discord slash/text handler used by both the Interactions transport and
 * the optional Gateway transport. Allowlists are enforced before any command,
 * including /status, /cancel, and /resume.
 */
export function createDiscordMessageHandler(options: DiscordMessageHandlerOptions) {
  return async (message: VerifiedDiscordMessage): Promise<void> => {
    if (!isDiscordPrincipalAllowed(
      message,
      options.allowedUserIds,
      options.allowedChannelIds,
      options.activeVoiceChannelIds?.(),
    )) {
      return;
    }
    try {
      options.securityController?.assertRunning();
      const principalId = "discord:" + message.author.id;
      const componentDecision = message.componentCustomId
        ? parseDiscordApprovalCustomId(message.componentCustomId)
        : undefined;
      const textDecision = parseDiscordApprovalCommand(message.content);
      const approvalDecision = componentDecision ?? textDecision;
      if (approvalDecision) {
        if (!options.approvalBroker) {
          await options.sender.sendMessage(message.channelId, "Discord approval is not available.", undefined, message.id);
          return;
        }
        const result = options.approvalBroker.decide({
          approvalId: approvalDecision.approvalId,
          decision: approvalDecision.decision,
          platform: "discord",
          userId: message.author.id,
          channelId: message.channelId,
          principalId,
        });
        const reply = result.accepted
          ? (approvalDecision.decision === "approve"
            ? approvalApprovedNotice()
            : approvalDeniedNotice())
          : result.reason === "replay"
            ? approvalReplayNotice()
            : approvalRejectedNotice();
        await options.sender.sendMessage(message.channelId, reply, undefined, message.componentCustomId ? undefined : message.id);
        return;
      }
      if (options.approvalBroker && "consumeOwnerText" in options.approvalBroker && typeof (options.approvalBroker as { consumeOwnerText?: unknown }).consumeOwnerText === "function") {
        const consumed = (options.approvalBroker as { consumeOwnerText: (input: { platform: string; userId: string; channelId: string; principalId?: string; text: string }) => boolean }).consumeOwnerText({
          platform: "discord",
          userId: message.author.id,
          channelId: message.channelId,
          principalId,
          text: message.content,
        });
        if (consumed) {
          await options.sender.sendMessage(message.channelId, ownerReplyReceivedNotice(), undefined, message.id);
          return;
        }
      }
      if (isOwnerPrincipal(principalId, loadOwnerPrincipals())) {
        try {
          const vaultReply = await handleVaultCommand(principalId, message.content);
          if (vaultReply) {
            await options.sender.sendMessage(message.channelId, vaultReply, undefined, message.id);
            return;
          }
        } catch (error) {
          await options.sender.sendMessage(message.channelId, error instanceof Error ? error.message : "Vault command failed.", undefined, message.id);
          return;
        }
      }
      const command = message.content.trim().split(/\s+/, 1)[0] ?? "";
      const argument = message.content.trim().slice(command.length).trim();
      if (options.conversationMemory) {
        const memoryReply = await options.conversationMemory.handleCommand({
          text: message.content,
          conversationKey: conversationMemoryKey({
            platform: "discord",
            tenantId: principalId,
            userId: message.author.id,
            channelId: message.channelId,
            conversationId: message.channelId,
          }),
          principalId,
          platform: "discord",
        });
        if (memoryReply) {
          await options.sender.sendMessage(message.channelId, memoryReply, undefined, message.id);
          return;
        }
      }
      const assistantScheduler = options.assistantScheduler ?? getAssistantScheduler();
      if (assistantScheduler) {
        const assistantReply = await handleAssistantChat({
          text: message.content,
          destination: {
            platform: "discord",
            channelId: message.channelId,
            ownerKeyId: principalId,
          },
          scheduler: assistantScheduler,
        });
        if (assistantReply) {
          await options.sender.sendMessage(message.channelId, assistantReply, undefined, message.id);
          return;
        }
      }
      if (options.liveComputer?.enabled()) {
        const handled = await options.liveComputer.handleChat({
          text: message.content,
          principalId,
          channelKey: "discord:" + message.channelId,
          userId: message.author.id,
          platform: "discord",
          announce: async (text) => {
            await options.sender.sendMessage(message.channelId, text, undefined, message.id);
          },
          announceImage: async (caption, bytes, mimeType = "image/png") => {
            if (options.sender.sendPayload) {
              const isJpeg = mimeType === "image/jpeg";
              await options.sender.sendPayload(message.channelId, {
                content: caption,
                files: [{ filename: isJpeg ? "sofia-screen.jpg" : "sofia-screen.png", contentType: mimeType, bytes }],
              });
              return;
            }
            await options.sender.sendMessage(message.channelId, caption, undefined, message.id);
          },
        });
        if (handled) return;
      }
      if (command === "/status" || command === "/cancel" || command === "/resume") {
        if (!/^([0-9a-f]{8}-[0-9a-f-]{27,})$/i.test(argument)) {
          await options.sender.sendMessage(
            message.channelId,
            "Provide a valid Sofia job ID using /" + command.slice(1) + " job_id:<job-id>.",
            undefined,
            message.id,
          );
          return;
        }
        const job = await options.jobRuntime.get(argument);
        if (!job || job.ownerKeyId !== principalId) {
          await options.sender.sendMessage(message.channelId, "Job not found or not accessible to this Discord user.", undefined, message.id);
          return;
        }
        if (command === "/status") {
          await options.sender.sendMessage(
            message.channelId,
            "Sofia job status: " + job.status + "\nJob ID: " + job.id,
            undefined,
            message.id,
          );
          return;
        }
        if (command === "/resume") {
          if (!job.snapshot || job.status === "completed" || job.status === "cancelled" || job.status === "running") {
            // reconciling jobs keep a snapshot and may be resumed for read-only reconciliation.
            await options.sender.sendMessage(
              message.channelId,
              "This job cannot be resumed. It must have a saved checkpoint and not be running, completed, or cancelled.",
              undefined,
              message.id,
            );
            return;
          }
          await options.sender.sendMessage(message.channelId, "Resume requested for job " + job.id + ".", undefined, message.id);
          void options.jobRuntime.resume(job.id).then(async (resumed) => {
            const summary = resumed.status === "reconciling"
              ? ""
              : (resumed.result?.summary?.trim() || resumed.error?.trim() || "Sofia finished processing the resumed job.");
            const content = resumed.status === "reconciling"
              ? resumeNeedsCheckNotice(resumed.id)
              : presentSofiaReply("Sofia resumed job " + resumed.status + ".\nJob ID: " + resumed.id + "\n" + summary);
            await options.sender.sendMessage(message.channelId, content.slice(0, 1700));
            await options.jobRuntime.markNotificationDelivered?.(resumed.id);
          }).catch(async () => {
            try {
              await options.sender.sendMessage(message.channelId, "Sofia could not resume job " + job.id + ". Check the job status and server logs.");
            } catch { /* durable state remains available for /status */ }
          });
          return;
        }
        const cancelled = await options.jobRuntime.cancel(job.id);
        if (cancelled) options.approvalBroker?.unbindJob(job.id);
        await options.sender.sendMessage(
          message.channelId,
          cancelled ? "Cancellation requested for job " + job.id + "." : "Job " + job.id + " is already terminal or cannot be cancelled.",
          undefined,
          message.id,
        );
        return;
      }
      const handleDiscordChat = createDiscordSharedChatHandler({
        runtime: options.jobRuntime,
        sender: options.sender,
        deduplicator: options.deduplicator,
        allowedUserIds: options.allowedUserIds,
        allowedChannelIds: options.allowedChannelIds,
        signal: options.signal,
        ...(options.approvalBroker ? { approvalBroker: options.approvalBroker } : {}),
        ...(options.conversationMemory ? { conversationMemory: options.conversationMemory } : {}),
        ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
        onError: (kind) => options.onChatError?.(kind),
      });
      const reply = await handleDiscordChat(message);
      if (reply) {
        // The shared dispatcher returns the normal acceptance acknowledgement;
        // edit the deferred interaction while its short-lived token is valid.
        await options.sender.sendMessage(message.channelId, reply, undefined, message.id);
      }
    } catch (error) {
      options.onHandlerError?.(error);
      try {
        await options.sender.sendMessage(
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
}
