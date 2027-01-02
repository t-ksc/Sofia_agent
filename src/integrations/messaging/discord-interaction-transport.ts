import { verifyDiscordRequest } from "./platform-security.js";
import type { DiscordTransport, VerifiedDiscordMessage } from "./discord.js";
import { discordJsonBody, encodeDiscordMultipart, type DiscordOutboundPayload } from "./discord-multipart.js";
import {
  logDiscordDeliveryFailed,
  logDiscordInteractionAcked,
  logDiscordInteractionReceived,
  readDiscordErrorBody,
} from "./discord-interaction-log.js";
import {
  DISCORD_COMMAND_PREFIX,
  DISCORD_DEFAULT_COMMAND_NAME,
  DISCORD_TASK_OPTION_NAME,
  discordSlashCommandContent,
  discordSlashCommandNames,
  isDiscordSlashCommandName,
} from "./discord-slash-command.js";
import { discordAccessDenial, discordAccessDenialThai, logDiscordAccessDenied } from "./discord-access.js";

interface DiscordInteraction {
  type?: number;
  id?: string;
  channel_id?: string;
  guild_id?: string;
  application_id?: string;
  token?: string;
  data?: {
    name?: string;
    custom_id?: string;
    component_type?: number;
    options?: Array<{ name?: string; type?: number; value?: unknown }>;
  };
  user?: { id?: string; username?: string; bot?: boolean };
  member?: { user?: { id?: string; username?: string; bot?: boolean } };
}
export interface DiscordInteractionRequest {
  headers: {
    "x-signature-ed25519"?: string;
    "x-signature-timestamp"?: string;
  };
  /** Exact bytes received over HTTP; do not JSON.parse or reserialize before passing. */
  rawBody: Uint8Array;
}
export interface DiscordInteractionResult {
  status: 200 | 400 | 401 | 503;
  body: Record<string, unknown>;
}
export type DiscordInteractionTransport = DiscordTransport & {
  handleRequest(input: DiscordInteractionRequest): Promise<DiscordInteractionResult>;
};
export interface DiscordInteractionTransportOptions {
  publicKeyHex: string;
  botToken: string;
  commandName?: string;
  /** Additional top-level slash commands that share the same verified transport. */
  additionalCommandNames?: string[];
  taskOptionName?: string;
  commandPrefix?: string;
  /** Explicit allowlists; all other users/channels are denied before dispatch. */
  allowedUserIds?: string[];
  allowedChannelIds?: string[];
  getActiveVoiceChannelIds?: () => Iterable<string>;
  fetchImpl?: typeof fetch;
  onError?: (event: "inbound_handler_failed" | "delivery_failed", status?: number) => void;
}

/**
 * Discord Interactions HTTP transport. Mount handleRequest on the application's
 * existing HTTPS route and pass the exact raw request body. It does not create a
 * second HTTP server or mutate Sofia's API server. Slash commands are deferred
 * immediately and their original response is edited through the interaction
 * webhook token, so the Discord loading state is cleared.
 */
export function createDiscordInteractionTransport(options: DiscordInteractionTransportOptions): DiscordInteractionTransport {
  if (!/^[0-9a-f]{64}$/i.test(options.publicKeyHex)) throw new Error("Discord public key must be 32-byte hex.");
  if (!/^[A-Za-z0-9._-]{20,256}$/.test(options.botToken)) throw new Error("Discord bot token has an invalid format.");
  const commandName = options.commandName ?? DISCORD_DEFAULT_COMMAND_NAME;
  const taskOptionName = options.taskOptionName ?? DISCORD_TASK_OPTION_NAME;
  const commandPrefix = options.commandPrefix ?? DISCORD_COMMAND_PREFIX;
  const commandNames = discordSlashCommandNames(commandName, options.additionalCommandNames ?? []);
  if (commandNames.some((name) => !isDiscordSlashCommandName(name))) throw new Error("Invalid Discord command name.");
  for (const [name, value] of [["commandName", commandName], ["taskOptionName", taskOptionName], ["commandPrefix", commandPrefix]] as const) {
    if (!value.trim() || value.length > 128 || /[\r\n\0]/.test(value)) throw new Error(`Invalid Discord ${name}.`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  let callback: ((message: VerifiedDiscordMessage) => Promise<void>) | undefined;
  let active = false;
  let controller: AbortController | undefined;
  const pendingInteractions = new Map<string, {
    applicationId: string;
    token: string;
    expiresAt: number;
    originalResponded: boolean;
  }>();

  function notify(event: "inbound_handler_failed" | "delivery_failed", status?: number): void {
    try { options.onError?.(event, status); } catch { /* logging must not alter transport behavior */ }
  }

  async function postDiscordPayload(url: string, method: "POST" | "PATCH", payload: DiscordOutboundPayload, authorized: boolean): Promise<{ messageId: string }> {
    if (!controller || controller.signal.aborted) throw new Error("Discord transport is stopped.");
    const multipart = Boolean(payload.files?.length);
    const encoded = multipart ? encodeDiscordMultipart(payload) : undefined;
    const headers: Record<string, string> = authorized
      ? { authorization: `Bot ${options.botToken}` }
      : {};
    if (encoded) headers["content-type"] = encoded.contentType;
    else headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: encoded ? new Uint8Array(encoded.body) : discordJsonBody(payload),
        signal: controller.signal,
      });
    } catch (error) {
      logDiscordDeliveryFailed({
        endpoint: url,
        method,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      notify("delivery_failed");
      throw error instanceof Error ? error : new Error("Discord message delivery failed.");
    }
    if (!response.ok) {
      const body = await readDiscordErrorBody(response);
      logDiscordDeliveryFailed({ endpoint: url, method, status: response.status, body });
      notify("delivery_failed", response.status);
      throw new Error("Discord message delivery failed with HTTP " + response.status + (body ? ": " + body : "") + ".");
    }
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || !("id" in result) || typeof result.id !== "string") {
      throw new Error("Discord API response omitted message ID.");
    }
    return { messageId: result.id };
  }

  async function sendInteractionPayload(interactionId: string, payload: DiscordOutboundPayload): Promise<{ messageId: string }> {
    const pending = pendingInteractions.get(interactionId);
    if (!pending || pending.expiresAt <= Date.now()) {
      pendingInteractions.delete(interactionId);
      throw new Error("Discord interaction token expired.");
    }
    const original = !pending.originalResponded;
    const base = `https://discord.com/api/v10/webhooks/${encodeURIComponent(pending.applicationId)}/${encodeURIComponent(pending.token)}`;
    const url = original ? `${base}/messages/@original` : base;
    try {
      const sent = await postDiscordPayload(url, original ? "PATCH" : "POST", payload, false);
      pending.originalResponded = true;
      return sent;
    } catch {
      throw new Error("Discord interaction response failed.");
    }
  }

  async function sendInteractionMessage(interactionId: string, text: string): Promise<{ messageId: string }> {
    return sendInteractionPayload(interactionId, { content: text });
  }

  const transport: DiscordInteractionTransport = {
    async start(signal, onMessage) {
      if (active) return;
      active = true;
      callback = onMessage;
      controller = new AbortController();
      const stopFromParent = () => controller?.abort(signal.reason);
      signal.addEventListener("abort", stopFromParent, { once: true });
      if (signal.aborted) stopFromParent();
    },
    async handleRequest(input) {
      if (!active || !callback || controller?.signal.aborted) {
        return { status: 503, body: { error: "Discord transport unavailable." } };
      }
      const timestamp = input.headers["x-signature-timestamp"];
      const signature = input.headers["x-signature-ed25519"];
      if (!verifyDiscordRequest({
        publicKeyHex: options.publicKeyHex,
        signatureHex: signature,
        timestamp,
        rawBody: input.rawBody,
      })) {
        return { status: 401, body: { error: "Invalid Discord request signature." } };
      }

      let interaction: DiscordInteraction;
      try {
        interaction = JSON.parse(Buffer.from(input.rawBody).toString("utf8")) as DiscordInteraction;
      } catch {
        return { status: 400, body: { error: "Invalid Discord request body." } };
      }
      if (interaction.type === 1) return { status: 200, body: { type: 1 } };
      if ((interaction.type !== 2 && interaction.type !== 3) || !interaction.id || !interaction.channel_id) {
        return { status: 400, body: { error: "Unsupported Discord interaction." } };
      }
      if (!/^\d{1,24}$/.test(interaction.id) || !/^\d{1,24}$/.test(interaction.channel_id) ||
          !interaction.application_id || !/^\d{1,24}$/.test(interaction.application_id) ||
          typeof interaction.token !== "string" || !/^[A-Za-z0-9._-]{1,256}$/.test(interaction.token)) {
        return { status: 400, body: { error: "Invalid Discord interaction metadata." } };
      }
      const now = Date.now();
      for (const [id, pending] of pendingInteractions) {
        if (pending.expiresAt <= now) pendingInteractions.delete(id);
      }
      if (pendingInteractions.size >= 5_000) {
        return { status: 503, body: { error: "Discord interaction capacity reached." } };
      }
      const author = interaction.member?.user ?? interaction.user;
      if (!author?.id || !/^\d{1,24}$/.test(author.id) || author.bot) {
        return { status: 200, body: { type: 4, data: { content: "This command is not available to bots.", flags: 64 } } };
      }
      const allowedUsers = options.allowedUserIds;
      const allowedChannels = options.allowedChannelIds;
      if (allowedUsers || allowedChannels) {
        const commandName = interaction.type === 2 && typeof interaction.data?.name === "string" ? interaction.data.name : "";
        const denial = discordAccessDenial({
          userId: author.id,
          channelId: interaction.channel_id,
          guildId: typeof interaction.guild_id === "string" ? interaction.guild_id : undefined,
          content: commandName ? "/" + commandName : "",
          allowedUserIds: new Set(allowedUsers ?? [author.id]),
          allowedChannelIds: new Set(allowedChannels ?? [interaction.channel_id]),
          activeVoiceChannelIds: new Set(options.getActiveVoiceChannelIds?.() ?? []),
        });
        if ((allowedUsers && !allowedUsers.length) || (allowedChannels && !allowedChannels.length) || denial) {
          const reason = denial
            ?? (allowedUsers && !allowedUsers.includes(author.id) ? "user_not_allowed" : "channel_not_allowed");
          logDiscordAccessDenied(reason);
          return { status: 200, body: { type: 4, data: { content: discordAccessDenialThai(reason), flags: 64 } } };
        }
      }
      let event: VerifiedDiscordMessage;
      if (interaction.type === 3) {
        const customId = interaction.data?.custom_id;
        if (!customId || customId.length > 100 || /[\r\n\0]/.test(customId)) {
          return { status: 400, body: { error: "Invalid Discord component interaction." } };
        }
        event = {
          signatureVerified: true,
          id: interaction.id,
          channelId: interaction.channel_id,
          author: { id: author.id, ...(author.username ? { username: author.username } : {}), bot: false },
          content: "",
          createdAt: now,
          attachments: [],
          componentCustomId: customId,
          fromInteraction: true,
          ...(typeof interaction.guild_id === "string" && /^\d{1,24}$/.test(interaction.guild_id) ? { guildId: interaction.guild_id } : {}),
        };
        logDiscordInteractionReceived(customId, "http");
      } else {
        const incomingCommand = interaction.data?.name;
        if (!incomingCommand || !commandNames.includes(incomingCommand)) {
          return { status: 200, body: { type: 4, data: { content: "Unsupported command.", flags: 64 } } };
        }
        logDiscordInteractionReceived(incomingCommand, "http");
        event = {
          signatureVerified: true,
          id: interaction.id,
          channelId: interaction.channel_id,
          author: { id: author.id, ...(author.username ? { username: author.username } : {}), bot: false },
          content: discordSlashCommandContent({
            incomingCommand,
            commandName,
            commandPrefix,
            taskOptionName,
            options: interaction.data?.options,
          }),
          createdAt: now,
          attachments: [],
          fromInteraction: true,
          ...(typeof interaction.guild_id === "string" && /^\d{1,24}$/.test(interaction.guild_id) ? { guildId: interaction.guild_id } : {}),
        };
      }
      pendingInteractions.set(event.id, {
        applicationId: interaction.application_id,
        token: interaction.token,
        expiresAt: now + 14 * 60_000,
        // Type 6 already acknowledges component clicks; do not emit a fallback reply.
        originalResponded: interaction.type === 3,
      });
      const handler = callback;
      void Promise.resolve().then(() => handler(event)).then(async () => {
        const pending = pendingInteractions.get(event.id);
        if (pending && !pending.originalResponded) {
          try {
            await sendInteractionMessage(event.id, "This command did not produce a reply.");
          } catch {
            notify("inbound_handler_failed");
          }
        }
        pendingInteractions.delete(event.id);
      }).catch(async () => {
        const pending = pendingInteractions.get(event.id);
        if (pending && !pending.originalResponded) {
          try {
            await sendInteractionMessage(event.id, "Sofia could not process this command.");
          } catch {
            notify("inbound_handler_failed");
          }
        }
        pendingInteractions.delete(event.id);
        notify("inbound_handler_failed");
      });
      // Component clicks must be acknowledged within Discord's 3-second window.
      const ack = interaction.type === 3 ? { type: 6 } : { type: 5 };
      logDiscordInteractionAcked(Date.now() - now, "http", interaction.type === 3 ? interaction.data?.custom_id : interaction.data?.name);
      return { status: 200, body: ack };
    },
    async sendPayload(channelId, payload, replyToMessageId, interactionId) {
      if (!active || !controller || controller.signal.aborted) throw new Error("Discord transport is stopped.");
      if (interactionId && pendingInteractions.has(interactionId)) {
        return sendInteractionPayload(interactionId, payload);
      }
      if (!/^\d{1,24}$/.test(channelId)) throw new Error("Invalid Discord channel ID.");
      try {
        return await postDiscordPayload(
          `https://discord.com/api/v10/channels/${channelId}/messages`,
          "POST",
          { ...payload, ...(replyToMessageId ? { replyToMessageId } : {}) },
          true,
        );
      } catch {
        throw new Error("Discord message delivery failed.");
      }
    },
    async sendMessage(channelId, text, replyToMessageId, interactionId) {
      return transport.sendPayload!(channelId, { content: text }, replyToMessageId, interactionId);
    },
    async stop() {
      active = false;
      callback = undefined;
      controller?.abort();
      controller = undefined;
      pendingInteractions.clear();
    },
  };
  return transport;
}
