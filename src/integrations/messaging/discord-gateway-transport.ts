import type { DiscordTransport, VerifiedDiscordMessage } from "./discord.js";
import { discordJsonBody, encodeDiscordMultipart, type DiscordOutboundPayload } from "./discord-multipart.js";
import { collectDiscordMessageAttachments } from "../../media/discord-attachments.js";
import {
  logDiscordDeliveryFailed,
  logDiscordInteractionAcked,
  logDiscordInteractionReceived,
  logDiscordMessageHandlerFailed,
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

interface DiscordGatewayPayload {
  op?: number;
  d?: any;
  s?: number | null;
  t?: string | null;
}
export interface DiscordGatewayTransportOptions {
  botToken: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  heartbeatAckTimeoutMs?: number;
  commandName?: string;
  additionalCommandNames?: string[];
  commandPrefix?: string;
  taskOptionName?: string;
  onError?: (event: "gateway_ready" | "gateway_connect_failed" | "gateway_disconnected" | "gateway_auth_failed" | "gateway_invalid_session" | "message_handler_failed" | "delivery_failed", status?: number) => void;
}
export interface DiscordVoiceAdapterLibraryMethods {
  onVoiceServerUpdate(data: unknown): void;
  onVoiceStateUpdate(data: unknown): void;
  destroy(): void;
}
export interface DiscordGatewayTransport extends DiscordTransport {
  getBotUserId(): string | undefined;
  getUserVoiceChannelId(guildId: string, userId: string): string | undefined;
  resolveUserVoiceChannelId(guildId: string, userId: string): Promise<string | undefined>;
  hasPendingInteraction(interactionId: string): boolean;
  findGuildIdForUser(userId: string): string | undefined;
  listVoiceMembers(guildId: string, channelId: string): string[];
  sendGatewayPayload(payload: unknown): boolean;
  createVoiceAdapterCreator(guildId: string): (methods: DiscordVoiceAdapterLibraryMethods) => {
    sendPayload(payload: unknown): boolean;
    destroy(): void;
  };
  onVoiceDispatch(handler: (event: string, data: any) => void): () => void;
}
type CloseReason = "reconnect" | "invalid_session" | "stopped";
const DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const REQUIRED_INTENTS = (1 << 0) | (1 << 7) | (1 << 9) | (1 << 15); // GUILDS + GUILD_VOICE_STATES + GUILD_MESSAGES + MESSAGE_CONTENT

/** Discord Gateway transport for ordinary guild messages. Requires MESSAGE_CONTENT to be enabled in the Developer Portal. */
export function createDiscordGatewayTransport(options: DiscordGatewayTransportOptions): DiscordGatewayTransport {
  if (!/^[A-Za-z0-9._-]{20,256}$/.test(options.botToken)) throw new Error("Discord bot token has an invalid format.");
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
  if (!WebSocketImpl) throw new Error("Discord Gateway requires a runtime with WebSocket support.");
  const fetchImpl = options.fetchImpl ?? fetch;
  const commandName = options.commandName ?? DISCORD_DEFAULT_COMMAND_NAME;
  const taskOptionName = options.taskOptionName ?? DISCORD_TASK_OPTION_NAME;
  const commandPrefix = options.commandPrefix ?? DISCORD_COMMAND_PREFIX;
  const commandNames = discordSlashCommandNames(commandName, options.additionalCommandNames);
  if (commandNames.some((name) => !isDiscordSlashCommandName(name))) throw new Error("Invalid Discord command name.");
  const ackTimeoutMs = options.heartbeatAckTimeoutMs ?? 45_000;
  if (!Number.isSafeInteger(ackTimeoutMs) || ackTimeoutMs < 5_000 || ackTimeoutMs > 120_000) {
    throw new Error("Invalid Discord heartbeat acknowledgement timeout.");
  }

  let stopped = true;
  let controller: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let socket: WebSocket | undefined;
  let callback: ((message: VerifiedDiscordMessage) => Promise<void>) | undefined;
  let sequence: number | null = null;
  let botUserId: string | undefined;
  const voiceStates = new Map<string, Map<string, string>>();
  const pendingInteractions = new Map<string, {
    applicationId: string;
    token: string;
    expiresAt: number;
    originalResponded: boolean;
  }>();
  const voiceAdapters = new Map<string, DiscordVoiceAdapterLibraryMethods>();
  const voiceDispatchHandlers = new Set<(event: string, data: any) => void>();
  let connected = false;
  let reconnects = 0;
  let lastReadyAt: string | undefined;
  let lastDisconnectAt: string | undefined;

  function rememberVoiceState(guildId: string, userId: string, channelId: string | null | undefined): void {
    if (!/^\d{1,24}$/.test(guildId) || !/^\d{1,24}$/.test(userId)) return;
    let guild = voiceStates.get(guildId);
    if (!guild) {
      guild = new Map();
      voiceStates.set(guildId, guild);
    }
    if (!channelId) guild.delete(userId);
    else if (/^\d{1,24}$/.test(channelId)) guild.set(userId, channelId);
  }

  function emitVoice(event: string, data: any): void {
    for (const handler of voiceDispatchHandlers) {
      try { handler(event, data); } catch { /* voice listeners must not break the gateway */ }
    }
  }

  function destroyVoiceAdapters(): void {
    for (const adapter of voiceAdapters.values()) {
      try { adapter.destroy(); } catch { /* best effort */ }
    }
    voiceAdapters.clear();
  }

  function notify(event: Parameters<NonNullable<DiscordGatewayTransportOptions["onError"]>>[0], status?: number): void {
    try { options.onError?.(event, status); } catch { /* diagnostics must not affect transport lifecycle */ }
  }

  function prunePendingInteractions(now = Date.now()): void {
    for (const [id, pending] of pendingInteractions) {
      if (pending.expiresAt <= now) pendingInteractions.delete(id);
    }
  }

  async function postDiscordPayload(url: string, method: "POST" | "PATCH", payload: DiscordOutboundPayload, authorized: boolean): Promise<{ messageId: string }> {
    if (!controller || controller.signal.aborted) throw new Error("Discord Gateway transport is stopped.");
    const multipart = Boolean(payload.files?.length);
    const encoded = multipart ? encodeDiscordMultipart(payload) : undefined;
    const headers: Record<string, string> = authorized
      ? { authorization: "Bot " + options.botToken }
      : {};
    headers["content-type"] = encoded ? encoded.contentType : "application/json";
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
    const base = "https://discord.com/api/v10/webhooks/" + encodeURIComponent(pending.applicationId) + "/" + encodeURIComponent(pending.token);
    const url = original ? base + "/messages/@original" : base;
    try {
      const sent = await postDiscordPayload(url, original ? "PATCH" : "POST", payload, false);
      pending.originalResponded = true;
      return sent;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (original && /HTTP 404/.test(message)) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        const sent = await postDiscordPayload(url, "PATCH", payload, false);
        pending.originalResponded = true;
        return sent;
      }
      throw error;
    }
  }

  async function acknowledgeInteraction(interactionId: string, token: string, type: 5 | 6, receivedAt: number, name: string): Promise<boolean> {
    const endpoint = "https://discord.com/api/v10/interactions/" + interactionId + "/" + token + "/callback";
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type }),
        signal: controller?.signal,
      });
      if (!response.ok) {
        const body = await readDiscordErrorBody(response);
        logDiscordDeliveryFailed({ endpoint, method: "POST", status: response.status, body });
        notify("delivery_failed", response.status);
        return false;
      }
      return true;
    } catch (error) {
      logDiscordDeliveryFailed({
        endpoint,
        method: "POST",
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      notify("delivery_failed");
      return false;
    } finally {
      logDiscordInteractionAcked(Date.now() - receivedAt, "gateway", name);
    }
  }

  function dispatchInteraction(message: VerifiedDiscordMessage): void {
    const handler = callback;
    void Promise.resolve().then(() => handler?.(message)).then(async () => {
      const pending = pendingInteractions.get(message.id);
      if (pending && !pending.originalResponded) {
        try {
          await sendInteractionPayload(message.id, { content: "คำสั่งนี้ยังไม่มีคำตอบค่ะ" });
        } catch (error) {
          logDiscordMessageHandlerFailed(error);
          notify("message_handler_failed");
        }
      }
      pendingInteractions.delete(message.id);
    }).catch(async (error) => {
      logDiscordMessageHandlerFailed(error);
      const pending = pendingInteractions.get(message.id);
      if (pending && !pending.originalResponded) {
        try {
          await sendInteractionPayload(message.id, { content: "โซเฟียทำคำสั่งนี้ไม่สำเร็จค่ะ" });
        } catch (replyError) {
          logDiscordMessageHandlerFailed(replyError);
          notify("message_handler_failed");
        }
      }
      pendingInteractions.delete(message.id);
      notify("message_handler_failed");
    });
  }

  function acknowledgeThenDispatch(
    interactionId: string,
    token: string,
    type: 5 | 6,
    receivedAt: number,
    name: string,
    message: VerifiedDiscordMessage,
  ): void {
    // Discord rejects @original edits until the deferred callback succeeds.
    void acknowledgeInteraction(interactionId, token, type, receivedAt, name).then(() => {
      dispatchInteraction(message);
    });
  }
  function wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
  function send(payload: Record<string, unknown>): void {
    if (!socket || socket.readyState !== WebSocketImpl.OPEN) throw new Error("Discord Gateway socket is not open.");
    socket.send(JSON.stringify(payload));
  }

  async function connectOnce(signal: AbortSignal): Promise<CloseReason> {
    return new Promise<CloseReason>((resolve) => {
      let settled = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let ackTimer: ReturnType<typeof setTimeout> | undefined;
      let heartbeatInterval = 0;
      let awaitingAck = false;
      let identified = false;
      const current = new WebSocketImpl(DISCORD_GATEWAY_URL);
      socket = current;
      const finish = (reason: CloseReason) => {
        if (settled) return;
        settled = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (ackTimer) clearTimeout(ackTimer);
        signal.removeEventListener("abort", abortSocket);
        try { current.close(); } catch { /* best effort */ }
        if (socket === current) socket = undefined;
        resolve(reason);
      };
      const abortSocket = () => finish("stopped");
      signal.addEventListener("abort", abortSocket, { once: true });
      if (signal.aborted) return finish("stopped");

      current.addEventListener("open", () => { /* HELLO starts the session */ });
      current.addEventListener("error", () => notify("gateway_connect_failed"));
      current.addEventListener("close", (event) => {
        if (settled) return;
        const code = (event as CloseEvent).code;
        if (code === 4004 || code === 4013 || code === 4014) {
          notify("gateway_auth_failed", code);
          finish("stopped");
          return;
        }
        if (code === 4007 || code === 4009) {
          sequence = null;
        }
        connected = false;
        lastDisconnectAt = new Date().toISOString();
        notify("gateway_disconnected", code);
        destroyVoiceAdapters();
        finish("reconnect");
      });
      current.addEventListener("message", (event) => {
        if (settled) return;
        let payload: DiscordGatewayPayload;
        try { payload = JSON.parse(String((event as MessageEvent).data)) as DiscordGatewayPayload; }
        catch { finish("reconnect"); return; }
        if (typeof payload.s === "number") sequence = payload.s;
        if (payload.op === 10) {
          const interval = Number(payload.d?.heartbeat_interval);
          if (!Number.isFinite(interval) || interval < 1_000 || interval > 300_000) return finish("reconnect");
          heartbeatInterval = interval;
          const heartbeat = () => {
            if (awaitingAck) return finish("reconnect");
            try {
              send({ op: 1, d: sequence });
              awaitingAck = true;
              if (ackTimer) clearTimeout(ackTimer);
              ackTimer = setTimeout(() => finish("reconnect"), ackTimeoutMs);
            } catch { finish("reconnect"); }
          };
          heartbeatTimer = setInterval(heartbeat, heartbeatInterval);
          heartbeat();
          send({ op: 2, d: {
            token: options.botToken,
            intents: REQUIRED_INTENTS,
            properties: { os: process.platform, browser: "sofia-agent", device: "sofia-agent" },
          } });
          identified = true;
          return;
        }
        if (payload.op === 11) {
          awaitingAck = false;
          if (ackTimer) clearTimeout(ackTimer);
          ackTimer = undefined;
          return;
        }
        if (payload.op === 1) {
          try { send({ op: 1, d: sequence }); } catch { finish("reconnect"); }
          return;
        }
        if (payload.op === 7) return finish("reconnect");
        if (payload.op === 9) {
          if (!payload.d) sequence = null;
          notify("gateway_invalid_session");
          return finish("invalid_session");
        }
        if (payload.op !== 0 || !identified) return;
        if (payload.t === "READY") {
          botUserId = typeof payload.d?.user?.id === "string" ? payload.d.user.id : undefined;
          connected = true;
          lastReadyAt = new Date().toISOString();
          notify("gateway_ready");
          return;
        }
        if (payload.t === "GUILD_CREATE") {
          const guildId = typeof payload.d?.id === "string" ? payload.d.id : "";
          const states = Array.isArray(payload.d?.voice_states) ? payload.d.voice_states : [];
          for (const state of states) {
            rememberVoiceState(guildId, String(state?.user_id ?? ""), typeof state?.channel_id === "string" ? state.channel_id : null);
          }
          emitVoice("GUILD_CREATE", payload.d);
          return;
        }
        if (payload.t === "VOICE_STATE_UPDATE") {
          const data = payload.d;
          const guildId = typeof data?.guild_id === "string" ? data.guild_id : "";
          const userId = typeof data?.user_id === "string" ? data.user_id : "";
          rememberVoiceState(guildId, userId, typeof data?.channel_id === "string" ? data.channel_id : null);
          if (userId && userId === botUserId) {
            const adapter = voiceAdapters.get(guildId);
            if (!data?.channel_id) adapter?.destroy();
            else adapter?.onVoiceStateUpdate(data);
          }
          emitVoice("VOICE_STATE_UPDATE", data);
          return;
        }
        if (payload.t === "VOICE_SERVER_UPDATE") {
          const data = payload.d;
          const guildId = typeof data?.guild_id === "string" ? data.guild_id : "";
          voiceAdapters.get(guildId)?.onVoiceServerUpdate(data);
          emitVoice("VOICE_SERVER_UPDATE", data);
          return;
        }
        if (payload.t === "INTERACTION_CREATE") {
          const data = payload.d;
          const author = data?.member?.user ?? data?.user;
          const interactionType = data?.type;
          if ((interactionType !== 2 && interactionType !== 3) || !data?.id || !data?.channel_id || !data?.application_id || !data?.token ||
              !author?.id || author.bot === true) return;
          const interactionId = String(data.id);
          const channelId = String(data.channel_id);
          const applicationId = String(data.application_id);
          const token = String(data.token);
          if (!/^\d{1,24}$/.test(interactionId) || !/^\d{1,24}$/.test(channelId) || !/^\d{1,24}$/.test(String(author.id)) ||
              !/^\d{1,24}$/.test(applicationId) || !/^[A-Za-z0-9._-]{1,256}$/.test(token)) return;
          const receivedAt = Date.now();
          prunePendingInteractions(receivedAt);
          if (pendingInteractions.size >= 5_000) return;
          let message: VerifiedDiscordMessage;
          let ackType: 5 | 6;
          let receivedName: string;
          if (interactionType === 3) {
            const customId = data?.data?.custom_id;
            if (typeof customId !== "string" || customId.length > 100 || /[\r\n\0]/.test(customId)) return;
            receivedName = customId;
            ackType = 6;
            message = {
              signatureVerified: true,
              id: interactionId,
              channelId,
              author: { id: String(author.id), ...(typeof author.username === "string" ? { username: author.username.slice(0, 128) } : {}), bot: false },
              content: "",
              createdAt: receivedAt,
              attachments: [],
              componentCustomId: customId,
              fromInteraction: true,
              ...(typeof data.guild_id === "string" && /^\d{1,24}$/.test(data.guild_id) ? { guildId: data.guild_id } : {}),
            };
          } else {
            const incomingCommand = typeof data?.data?.name === "string" ? data.data.name : "";
            if (!incomingCommand || !isDiscordSlashCommandName(incomingCommand)) return;
            if (!commandNames.includes(incomingCommand)) {
              logDiscordInteractionReceived(incomingCommand, "gateway");
              pendingInteractions.set(interactionId, {
                applicationId,
                token,
                expiresAt: receivedAt + 14 * 60_000,
                originalResponded: false,
              });
              void acknowledgeInteraction(interactionId, token, 5, receivedAt, incomingCommand).then(async () => {
                try {
                  await sendInteractionPayload(interactionId, { content: "คำสั่งนี้ยังไม่รองรับค่ะ" });
                } catch (error) {
                  logDiscordDeliveryFailed({
                    endpoint: "interaction-unsupported",
                    error: error instanceof Error ? error.message : String(error),
                    stack: error instanceof Error ? error.stack : undefined,
                  });
                  notify("delivery_failed");
                }
                pendingInteractions.delete(interactionId);
              });
              return;
            }
            receivedName = incomingCommand;
            ackType = 5;
            message = {
              signatureVerified: true,
              id: interactionId,
              channelId,
              author: { id: String(author.id), ...(typeof author.username === "string" ? { username: author.username.slice(0, 128) } : {}), bot: false },
              content: discordSlashCommandContent({
                incomingCommand,
                commandName,
                commandPrefix,
                taskOptionName,
                options: Array.isArray(data?.data?.options) ? data.data.options : undefined,
              }),
              createdAt: receivedAt,
              attachments: [],
              fromInteraction: true,
              ...(typeof data.guild_id === "string" && /^\d{1,24}$/.test(data.guild_id) ? { guildId: data.guild_id } : {}),
            };
          }
          logDiscordInteractionReceived(receivedName, "gateway");
          pendingInteractions.set(interactionId, {
            applicationId,
            token,
            expiresAt: receivedAt + 14 * 60_000,
            originalResponded: interactionType === 3,
          });
          // ACK first. Editing @original before the deferred callback returns Discord 404.
          acknowledgeThenDispatch(interactionId, token, ackType, receivedAt, receivedName, message);
          return;
        }
        if (payload.t !== "MESSAGE_CREATE") return;
        const data = payload.d;
        const author = data?.author;
        if (!data?.guild_id || !data?.id || !data?.channel_id || !author?.id ||
            author.bot === true || data.webhook_id || author.id === botUserId) return;
        const content = typeof data.content === "string" ? data.content : "";
        const attachments = collectDiscordMessageAttachments({
          id: data.id,
          attachments: data.attachments,
          embeds: data.embeds,
          referenced_message: data.referenced_message,
        });
        if (!content && attachments.length === 0) return;
        const message: VerifiedDiscordMessage = {
          signatureVerified: true,
          id: String(data.id),
          channelId: String(data.channel_id),
          author: { id: String(author.id), ...(typeof author.username === "string" ? { username: author.username.slice(0, 128) } : {}), bot: false },
          content: content.slice(0, 20_000),
          createdAt: typeof data.timestamp === "string" ? Date.parse(data.timestamp) || Date.now() : Date.now(),
          attachments,
          guildId: String(data.guild_id),
        };
        if (!/^\d{1,24}$/.test(message.id) || !/^\d{1,24}$/.test(message.channelId) || !/^\d{1,24}$/.test(message.author.id)) return;
        void callback?.(message).catch(() => notify("message_handler_failed"));
      });
    });
  }

  async function run(signal: AbortSignal): Promise<void> {
    let backoffMs = 1_000;
    while (!signal.aborted && !stopped) {
      let reason: CloseReason;
      try { reason = await connectOnce(signal); }
      catch { notify("gateway_connect_failed"); reason = "reconnect"; }
      if (reason === "stopped" || signal.aborted || stopped) break;
      if (reason === "invalid_session") await wait(2_500 + Math.floor(Math.random() * 2_500), signal);
      else await wait(backoffMs, signal);
      reconnects += 1;
      connected = false;
      if (reason === "reconnect") backoffMs = Math.min(30_000, backoffMs * 2);
      else backoffMs = 1_000;
    }
  }

  return {
    status() {
      return {
        configured: true,
        connected,
        reconnects,
        ...(lastReadyAt ? { lastReadyAt } : {}),
        ...(lastDisconnectAt ? { lastDisconnectAt } : {}),
      };
    },
    async start(signal, onMessage) {
      if (!stopped) return;
      stopped = false;
      callback = onMessage;
      controller = new AbortController();
      const stopFromParent = () => controller?.abort(signal.reason);
      signal.addEventListener("abort", stopFromParent, { once: true });
      if (signal.aborted) stopFromParent();
      loop = run(controller.signal).finally(() => signal.removeEventListener("abort", stopFromParent));
    },
    async sendPayload(channelId, payload: DiscordOutboundPayload, replyToMessageId, interactionId) {
      if (stopped || !controller || controller.signal.aborted) throw new Error("Discord Gateway transport is stopped.");
      if (interactionId && pendingInteractions.has(interactionId)) {
        return sendInteractionPayload(interactionId, payload);
      }
      if (!/^\d{1,24}$/.test(channelId)) throw new Error("Invalid Discord channel ID.");
      try {
        const outbound = { ...payload, ...(replyToMessageId ? { replyToMessageId } : {}) };
        return await postDiscordPayload(
          "https://discord.com/api/v10/channels/" + channelId + "/messages",
          "POST",
          outbound,
          true,
        );
      } catch { throw new Error("Discord message delivery failed."); }
    },
    async sendMessage(channelId, text, replyToMessageId, interactionId) {
      return this.sendPayload!(channelId, { content: text }, replyToMessageId, interactionId);
    },
    async stop() {
      stopped = true;
      callback = undefined;
      controller?.abort();
      try { socket?.close(); } catch { /* best effort */ }
      socket = undefined;
      destroyVoiceAdapters();
      await loop;
      controller = undefined;
      loop = undefined;
      sequence = null;
      botUserId = undefined;
      voiceStates.clear();
      pendingInteractions.clear();
      connected = false;
    },
    getBotUserId() { return botUserId; },
    getUserVoiceChannelId(guildId, userId) {
      return voiceStates.get(guildId)?.get(userId);
    },
    async resolveUserVoiceChannelId(guildId, userId) {
      const cached = voiceStates.get(guildId)?.get(userId);
      if (cached) return cached;
      if (!/^\d{1,24}$/.test(guildId) || !/^\d{1,24}$/.test(userId)) return undefined;
      try {
        const response = await fetchImpl(
          "https://discord.com/api/v10/guilds/" + guildId + "/voice-states/" + userId,
          {
            headers: { authorization: "Bot " + options.botToken },
            signal: controller?.signal,
          },
        );
        if (response.status === 404) {
          console.log("voice.state.lookup " + JSON.stringify({ guildId, userId, status: 404 }));
          return undefined;
        }
        if (!response.ok) {
          const body = await readDiscordErrorBody(response);
          logDiscordDeliveryFailed({
            endpoint: "https://discord.com/api/v10/guilds/" + guildId + "/voice-states/" + userId,
            method: "GET",
            status: response.status,
            body,
          });
          return undefined;
        }
        const payload: unknown = await response.json();
        const channelId = payload && typeof payload === "object" && "channel_id" in payload && typeof payload.channel_id === "string"
          ? payload.channel_id
          : undefined;
        if (channelId) rememberVoiceState(guildId, userId, channelId);
        return channelId && /^\d{1,24}$/.test(channelId) ? channelId : undefined;
      } catch {
        return undefined;
      }
    },
    hasPendingInteraction(interactionId) {
      const pending = pendingInteractions.get(interactionId);
      if (!pending) return false;
      if (pending.expiresAt <= Date.now()) {
        pendingInteractions.delete(interactionId);
        return false;
      }
      return true;
    },
    findGuildIdForUser(userId) {
      for (const [guildId, members] of voiceStates) {
        if (members.has(userId)) return guildId;
      }
      return undefined;
    },
    listVoiceMembers(guildId, channelId) {
      const members = voiceStates.get(guildId);
      if (!members) return [];
      return [...members.entries()].filter(([, current]) => current === channelId).map(([userId]) => userId);
    },
    sendGatewayPayload(payload) {
      try {
        send(payload as Record<string, unknown>);
        return true;
      } catch {
        return false;
      }
    },
    createVoiceAdapterCreator(guildId) {
      return (methods) => {
        voiceAdapters.set(guildId, methods);
        return {
          sendPayload(payload) {
            try {
              send(payload as Record<string, unknown>);
              return true;
            } catch {
              return false;
            }
          },
          destroy() {
            if (voiceAdapters.get(guildId) === methods) voiceAdapters.delete(guildId);
          },
        };
      };
    },
    onVoiceDispatch(handler) {
      voiceDispatchHandlers.add(handler);
      return () => { voiceDispatchHandlers.delete(handler); };
    },
  };
}
