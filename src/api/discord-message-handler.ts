import type { JobRuntime } from "../brain/job-runtime.js";
import type { ChatMessageDeduplicator } from "../integrations/chat-adapter.js";
import type { DiscordChatSender } from "../integrations/messaging/discord-shared-chat-handler.js";
import { createDiscordSharedChatHandler } from "../integrations/messaging/discord-shared-chat-handler.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";

export interface DiscordMessageHandlerOptions {
  jobRuntime: JobRuntime;
  sender: DiscordChatSender;
  deduplicator: ChatMessageDeduplicator;
  allowedUserIds: ReadonlySet<string>;
  allowedChannelIds: ReadonlySet<string>;
  signal: AbortSignal;
  securityController?: { assertRunning(): void };
  onHandlerError?: (error: unknown) => void;
  onChatError?: (kind: "completion_delivery_failed" | "completion_wait_failed") => void;
}

export function isDiscordPrincipalAllowed(
  message: VerifiedDiscordMessage,
  allowedUserIds: ReadonlySet<string>,
  allowedChannelIds: ReadonlySet<string>,
): boolean {
  return allowedUserIds.has(message.author.id) && allowedChannelIds.has(message.channelId);
}

/**
 * Shared Discord slash/text handler used by both the Interactions transport and
 * the optional Gateway transport. Allowlists are enforced before any command,
 * including /status, /cancel, and /resume.
 */
export function createDiscordMessageHandler(options: DiscordMessageHandlerOptions) {
  return async (message: VerifiedDiscordMessage): Promise<void> => {
    if (!isDiscordPrincipalAllowed(message, options.allowedUserIds, options.allowedChannelIds)) {
      return;
    }
    try {
      options.securityController?.assertRunning();
      const principalId = "discord:" + message.author.id;
      const command = message.content.trim().split(/\s+/, 1)[0] ?? "";
      const argument = message.content.trim().slice(command.length).trim();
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
            const summary = resumed.result?.summary?.trim() || resumed.error?.trim() || "Sofia finished processing the resumed job.";
            const content = "Sofia resumed job " + resumed.status + ".\nJob ID: " + resumed.id + "\n" + summary;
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
