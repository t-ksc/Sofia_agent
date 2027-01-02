import type { JobRuntime } from "../brain/job-runtime.js";
import type { ConversationMemoryService } from "../memory/service.js";
import { conversationMemoryKey } from "../memory/conversation-key.js";
import { messagingSessionKey } from "../integrations/messaging/session-key.js";
import { waitForDiscordTask } from "../integrations/messaging/discord-durable-job.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";
import type { DiscordGatewayTransport } from "../integrations/messaging/discord-gateway-transport.js";
import { parseDiscordVoiceCommand } from "./commands.js";
import { loadDiscordVoiceRuntimeConfig, type DiscordVoiceRuntimeConfig } from "./config.js";
import { loadDiscordVoiceLibraries, type DiscordVoiceLibraries } from "./load.js";
import { createSpeechProviders, resolveDiscordSpeechRuntime } from "./providers.js";
import { DiscordVoicePipeline, type VoiceTurnAgent } from "./pipeline.js";
import {
  DiscordVoiceSession,
  createDiscordVoiceConnectionIo,
  createOpusDecoder,
  type DiscordVoiceSessionIo,
} from "./session.js";
import { VOICE_SPOKEN_STYLE_CONTEXT, normalizeSofiaSpokenThai, toSpokenReply, voiceJoinNotice, voiceLeaveNotice } from "./spoken.js";
import { voiceJoinFailedThai, voiceJoinFailureReasonThai, voiceNeedChannelThai, voiceNeedGuildThai, voiceNotInChannelThai } from "../persona/i18n.js";
import type { SpeechToTextProvider, TextToSpeechProvider } from "./workflow.js";

export interface DiscordVoiceSender {
  sendMessage(channelId: string, text: string, replyToMessageId?: string, interactionId?: string): Promise<{ messageId: string }>;
}

export interface DiscordVoiceRuntimeOptions {
  gateway: DiscordGatewayTransport;
  jobRuntime: JobRuntime;
  sender: DiscordVoiceSender;
  allowedUserIds: ReadonlySet<string>;
  allowedChannelIds: ReadonlySet<string>;
  signal: AbortSignal;
  conversationMemory?: ConversationMemoryService;
  approvalBroker?: { bindJob(input: { jobId: string; userId: string; channelId: string; principalId: string }): void; unbindJob(jobId: string): void };
  config?: DiscordVoiceRuntimeConfig;
  speechToText?: SpeechToTextProvider;
  textToSpeech?: TextToSpeechProvider;
  libraries?: DiscordVoiceLibraries;
  connectVoice?: (input: {
    guildId: string;
    channelId: string;
    adapterCreator: ReturnType<DiscordGatewayTransport["createVoiceAdapterCreator"]>;
  }) => Promise<DiscordVoiceSessionIo & { subscribe?(userId: string, onOpus: (packet: Uint8Array) => void): void }>;
  onError?: (error: unknown) => void;
}

export interface DiscordVoiceRuntime {
  enabled: boolean;
  handleMessage(message: VerifiedDiscordMessage): Promise<boolean>;
  isSessionActive(guildId: string): boolean;
  listActiveVoiceChannelIds(): string[];
  stop(): Promise<void>;
}

export async function createDiscordVoiceRuntime(options: DiscordVoiceRuntimeOptions): Promise<DiscordVoiceRuntime> {
  let libraries: DiscordVoiceLibraries | undefined = options.libraries;
  if (!libraries && !options.connectVoice) {
    try {
      libraries = await loadDiscordVoiceLibraries();
    } catch (error) {
      console.error("Discord voice disabled:", error instanceof Error ? error.name : "UnknownError");
      return disabledRuntime();
    }
  }

  let config: DiscordVoiceRuntimeConfig;
  try {
    config = options.config ?? (await resolveDiscordSpeechRuntime()).config;
  } catch (error) {
    console.error("Discord voice disabled:", error instanceof Error ? error.message : "UnknownError");
    return disabledRuntime();
  }

  const providers = createSpeechProviders(config);
  const speechToText = options.speechToText ?? providers.speechToText;
  const textToSpeech = options.textToSpeech ?? providers.textToSpeech;
  if (options.speechToText) console.log("voice.stt.using custom");
  else if (providers.sttProvider === "local") console.log("voice.stt.using local model=" + (config.localSttModel ?? "base-q5_1"));
  else console.log("voice.stt.using " + providers.sttProvider);
  if (options.textToSpeech) console.log("voice.tts.using custom");
  else if (providers.ttsProvider === "edge") console.log("voice.tts.using edge voice=" + (config.tts.voice || "th-TH-PremwadeeNeural"));
  else console.log("voice.tts.using " + providers.ttsProvider);
  const sessions = new Map<string, DiscordVoiceSession>();
  const textChannels = new Map<string, string>();
  const decodeOpus = libraries ? createOpusDecoder(libraries.OpusScript) : undefined;

  const stopListening = options.gateway.onVoiceDispatch((event, data) => {
    if (event !== "VOICE_STATE_UPDATE") return;
    const guildId = typeof data?.guild_id === "string" ? data.guild_id : "";
    const session = sessions.get(guildId);
    if (!session || !config.autoLeave) return;
    const members = options.gateway.listVoiceMembers(guildId, session.voiceChannelId)
      .filter((userId) => userId !== options.gateway.getBotUserId());
    if (members.length === 0) {
      session.close();
      sessions.delete(guildId);
    }
  });

  function canListen(userId: string): boolean {
    return config.open || options.allowedUserIds.has(userId);
  }

  function resolveGuildId(message: VerifiedDiscordMessage): string | undefined {
    if (message.guildId) return message.guildId;
    return options.gateway.findGuildIdForUser(message.author.id);
  }

  function createAgent(message: { userId: string; channelId: string; guildId?: string }): VoiceTurnAgent {
    return {
      async reply(transcript, signal) {
        const principalId = "discord:" + message.userId;
        const memoryKey = conversationMemoryKey({
          platform: "discord",
          tenantId: principalId,
          userId: message.userId,
          channelId: message.channelId,
          conversationId: message.channelId,
          ...(message.guildId ? { guildId: message.guildId } : {}),
        });
        const sessionKey = messagingSessionKey({
          platform: "discord",
          userId: message.userId,
          channelId: message.channelId,
          conversationId: message.channelId,
        });
        const durableMemory = options.conversationMemory?.enabled
          ? await options.conversationMemory.buildContext({
              conversationKey: memoryKey,
              principalId,
              platform: "discord",
              task: transcript,
            })
          : "";
        if (options.conversationMemory?.enabled) {
          await options.conversationMemory.recordUserTurn({
            conversationKey: memoryKey,
            platform: "discord",
            principalId,
            text: transcript,
          });
        }
        const job = await options.jobRuntime.submit({
          task: transcript,
          principalId,
          ownerKeyId: principalId,
          notificationChannelId: message.channelId,
          sessionKey,
          sessionTask: transcript,
          context: [VOICE_SPOKEN_STYLE_CONTEXT, durableMemory].filter(Boolean).join("\n\n"),
        });
        options.approvalBroker?.bindJob({
          jobId: job.id,
          userId: message.userId,
          channelId: message.channelId,
          principalId,
        });
        const result = await waitForDiscordTask({ id: job.id, runtime: options.jobRuntime }, { signal, pollIntervalMs: 400 });
        options.approvalBroker?.unbindJob(job.id);
        if (options.conversationMemory?.enabled) {
          await options.conversationMemory.recordAssistantTurn({
            conversationKey: memoryKey,
            platform: "discord",
            principalId,
            summary: result.summary,
            jobId: job.id,
          }).catch(() => undefined);
        }
        await options.jobRuntime.markNotificationDelivered?.(job.id);
        const detailText = normalizeSofiaSpokenThai(result.summary.trim() || "Sofia completed the task.");
        return {
          spokenText: toSpokenReply(detailText) || detailText,
          detailText,
          longRunning: false,
        };
      },
    };
  }

  async function connectSession(guildId: string, voiceChannelId: string, textChannelId: string, userId: string): Promise<DiscordVoiceSession> {
    const existing = sessions.get(guildId);
    if (existing) {
      existing.close();
      sessions.delete(guildId);
    }
    const pipeline = new DiscordVoicePipeline({
      speechToText,
      textToSpeech,
      agent: createAgent({ userId, channelId: textChannelId, guildId }),
    });
    const io = options.connectVoice
      ? await options.connectVoice({
          guildId,
          channelId: voiceChannelId,
          adapterCreator: options.gateway.createVoiceAdapterCreator(guildId),
        })
      : await connectLive(guildId, voiceChannelId);
    const session = new DiscordVoiceSession({
      guildId,
      voiceChannelId,
      textChannelId,
      pipeline,
      io,
      silenceMs: config.silenceMs,
      minUtteranceMs: config.minUtteranceMs,
      maxUtteranceMs: config.maxUtteranceMs,
      spokenWaitMs: config.spokenWaitMs,
      canListenTo: canListen,
      decodeOpus,
      onDetail: async (text) => {
        await options.sender.sendMessage(textChannelId, text.slice(0, 1_800));
        if (voiceChannelId !== textChannelId) {
          await options.sender.sendMessage(voiceChannelId, text.slice(0, 1_800)).catch(() => undefined);
        }
      },
      onError: (error) => options.onError?.(error),
    });
    sessions.set(guildId, session);
    textChannels.set(guildId, textChannelId);
    attachReceiver(session, io);
    return session;
  }

  async function connectLive(guildId: string, channelId: string) {
    if (!libraries) throw new Error("Discord voice libraries are unavailable.");
    const connection = libraries.voice.joinVoiceChannel({
      channelId,
      guildId,
      adapterCreator: options.gateway.createVoiceAdapterCreator(guildId),
      selfDeaf: false,
      selfMute: false,
    });
    await libraries.voice.entersState(connection, libraries.voice.VoiceConnectionStatus.Ready, 15_000);
    connection.receiver.speaking.on("start", (userId) => {
      if (userId === options.gateway.getBotUserId()) return;
      const session = sessions.get(guildId);
      if (!session || !canListen(userId) || !session.isSpeaking) return;
      // PCM energy and duration decide barge-in; a speaking packet alone is too noisy.
    });
    return createDiscordVoiceConnectionIo(libraries, connection);
  }

  function attachReceiver(
    session: DiscordVoiceSession,
    io: DiscordVoiceSessionIo & { subscribe?(userId: string, onOpus: (packet: Uint8Array) => void): void },
  ): void {
    const seen = new Set<string>();
    const ensure = (userId: string) => {
      if (seen.has(userId) || !io.subscribe) return;
      seen.add(userId);
      io.subscribe(userId, (packet) => session.handleOpus(userId, packet));
    };
    for (const userId of options.gateway.listVoiceMembers(session.guildId, session.voiceChannelId)) {
      if (userId !== options.gateway.getBotUserId()) ensure(userId);
    }
    options.gateway.onVoiceDispatch((event, data) => {
      if (event !== "VOICE_STATE_UPDATE" || data?.guild_id !== session.guildId) return;
      if (typeof data.user_id === "string" && data.channel_id === session.voiceChannelId) ensure(data.user_id);
    });
  }

  async function resolveCallerVoiceChannelId(guildId: string, userId: string): Promise<string | undefined> {
    const cached = options.gateway.getUserVoiceChannelId(guildId, userId);
    if (cached) return cached;
    if (typeof options.gateway.resolveUserVoiceChannelId === "function") {
      return options.gateway.resolveUserVoiceChannelId(guildId, userId);
    }
    return undefined;
  }

  function joinFailureReason(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    if (/permission|missing connect|50013/i.test(message)) return "missing_connect";
    if (/librar/i.test(message)) return "voice_library";
    if (/timeout|aborted|ETIMEDOUT/i.test(message)) return "timeout";
    return error instanceof Error ? error.name + ": " + message.slice(0, 80) : "UnknownError";
  }

  async function replyJoin(message: VerifiedDiscordMessage, text: string): Promise<void> {
    try {
      await options.sender.sendMessage(message.channelId, text, undefined, message.id);
    } catch (error) {
      console.error("voice.join.reply_failed " + JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  async function handleJoin(message: VerifiedDiscordMessage): Promise<void> {
    const guildId = resolveGuildId(message);
    console.log("voice.join.lookup " + JSON.stringify({ guildId: guildId ?? null, userId: message.author.id }));
    if (!guildId) {
      console.log("voice.join.error " + JSON.stringify({ reason: "missing_guild" }));
      await replyJoin(message, voiceNeedGuildThai());
      return;
    }
    const voiceChannelId = await resolveCallerVoiceChannelId(guildId, message.author.id);
    if (!voiceChannelId) {
      console.log("voice.join.error " + JSON.stringify({ reason: "user_not_in_voice", guildId }));
      await replyJoin(message, voiceNeedChannelThai());
      return;
    }
    console.log("voice.join.start " + JSON.stringify({ guildId, channelId: voiceChannelId }));
    try {
      const session = await connectSession(guildId, voiceChannelId, message.channelId, message.author.id);
      await replyJoin(message, voiceJoinNotice(true));
      await session.playNotice(voiceJoinNotice(true)).catch((error) => {
        console.error("voice.join.greeting_failed " + JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack?.slice(0, 1_500) : undefined,
        }));
      });
      console.log("voice.join.ok " + JSON.stringify({ guildId, channelId: voiceChannelId }));
    } catch (error) {
      const reason = joinFailureReason(error);
      console.log("voice.join.error " + JSON.stringify({
        reason,
        guildId,
        channelId: voiceChannelId,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack?.slice(0, 1_500) : undefined,
      }));
      options.onError?.(error);
      await replyJoin(message, voiceJoinFailedThai(voiceJoinFailureReasonThai(reason)));
    }
  }

  async function handleLeave(message: VerifiedDiscordMessage): Promise<void> {
    const guildId = resolveGuildId(message);
    const session = guildId ? sessions.get(guildId) : [...sessions.values()][0];
    if (!session) {
      await options.sender.sendMessage(message.channelId, voiceNotInChannelThai(), undefined, message.id);
      return;
    }
    session.close();
    sessions.delete(session.guildId);
    await options.sender.sendMessage(message.channelId, voiceLeaveNotice(true), undefined, message.id);
  }

  return {
    enabled: true,
    isSessionActive(guildId) {
      return sessions.has(guildId);
    },
    listActiveVoiceChannelIds() {
      return [...sessions.values()].map((session) => session.voiceChannelId);
    },
    async handleMessage(message) {
      const command = parseDiscordVoiceCommand(message.content);
      if (command === "join") {
        await handleJoin(message);
        return true;
      }
      if (command === "leave") {
        await handleLeave(message);
        return true;
      }
      const guildId = resolveGuildId(message);
      const session = guildId ? sessions.get(guildId) : undefined;
      if (!session || !canListen(message.author.id)) return false;
      if (!message.content.trim() || message.content.trim().startsWith("/")) return false;
      const reply = await session.handleTextTurn(message.author.id, message.content.trim());
      if (reply) await options.sender.sendMessage(message.channelId, reply.slice(0, 1_800), undefined, message.id);
      return true;
    },
    async stop() {
      stopListening();
      for (const session of sessions.values()) session.close();
      sessions.clear();
    },
  };
}

function disabledRuntime(): DiscordVoiceRuntime {
  return {
    enabled: false,
    async handleMessage() { return false; },
    isSessionActive() { return false; },
    listActiveVoiceChannelIds() { return []; },
    async stop() {},
  };
}

