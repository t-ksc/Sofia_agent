import type { TelegramTransport, TelegramUpdate } from "./telegram.js";

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

export interface TelegramHttpTransportOptions {
  token: string;
  fetchImpl?: typeof fetch;
  pollTimeoutSeconds?: number;
  onError?: (event: "poll_failed" | "poll_conflict" | "poll_auth_failed" | "update_failed" | "delivery_failed", status?: number, failureKind?: "network" | "invalid_json" | "http" | "unknown") => void;
}

/**
 * Telegram Bot API transport using long polling and the built-in fetch API.
 * It never logs the bot token or provider response body. Configure a webhook
 * instead of long polling if the deployment requires inbound HTTP callbacks.
 */
type TelegramRequestFailureKind = "network" | "invalid_json" | "http" | "unknown";

class TelegramRequestError extends Error {
  constructor(message: string, readonly failureKind: TelegramRequestFailureKind, readonly status?: number) {
    super(message);
    this.name = "TelegramRequestError";
  }
}

export function createTelegramHttpTransport(options: TelegramHttpTransportOptions): TelegramTransport {
  const token = options.token;
  if (!/^[A-Za-z0-9:_-]{20,256}$/.test(token)) {
    throw new Error("Telegram bot token has an invalid format.");
  }
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
  if (!Number.isSafeInteger(pollTimeoutSeconds) || pollTimeoutSeconds < 1 || pollTimeoutSeconds > 50) {
    throw new Error("Telegram poll timeout must be an integer between 1 and 50 seconds.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `https://api.telegram.org/bot${token}`;
  let controller: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let stopped = true;

  async function request<T>(method: string, body: Record<string, unknown> | undefined, signal: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${endpoint}/${method}`, {
        method: body ? "POST" : "GET",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch {
      throw new TelegramRequestError("Telegram network request failed.", "network");
    }
    let data: TelegramApiResponse<T>;
    try {
      data = await response.json() as TelegramApiResponse<T>;
    } catch {
      throw new TelegramRequestError("Telegram API returned invalid JSON.", "invalid_json", response.status);
    }
    if (!response.ok || data.ok !== true || data.result === undefined) {
      throw new TelegramRequestError("Telegram API request failed.", "http", response.status);
    }
    return data.result;
  }

  async function wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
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

  async function poll(signal: AbortSignal, onUpdate: (update: TelegramUpdate) => Promise<void>): Promise<void> {
    let offset: number | undefined;
    let backoffMs = 1_000;
    while (!signal.aborted && !stopped) {
      try {
        const updates = await request<TelegramUpdate[]>("getUpdates", {
          timeout: pollTimeoutSeconds,
          allowed_updates: ["message", "callback_query"],
          ...(offset === undefined ? {} : { offset }),
        }, signal);
        for (const update of updates) {
          if (signal.aborted || stopped) break;
          // A single malformed/poison update must not prevent later updates in
          // the same batch from being handled. Report only a safe event name;
          // never log message content, credentials, or provider response text.
          try {
            await onUpdate(update);
          } catch {
            try { options.onError?.("update_failed"); } catch { /* diagnostics must not stop polling */ }
          } finally {
            // Advance past every safely identified update even when its handler
            // fails, otherwise Telegram will redeliver it and can starve the queue.
            if (Number.isSafeInteger(update.update_id)) offset = update.update_id + 1;
          }
        }
        backoffMs = 1_000;
      } catch (error) {
        if (signal.aborted || stopped) break;
        const status = error instanceof TelegramRequestError ? error.status : undefined;
        const failureKind: TelegramRequestFailureKind = error instanceof TelegramRequestError
          ? error.failureKind : "unknown";
        if (status === 401 || status === 403) {
          // Invalid/revoked bot credentials cannot recover by retrying.
          try { options.onError?.("poll_auth_failed", status, failureKind); } catch { /* diagnostics must not terminate shutdown */ }
          break;
        }
        if (status === 409) {
          // During Railway rolling restarts the old long-poll request may still
          // be draining when the replacement starts. Back off and retry so a
          // transient overlap self-recovers; a persistent second poller remains
          // visible as repeated conflict diagnostics without a hot retry loop.
          try { options.onError?.("poll_conflict", status, failureKind); } catch { /* diagnostics must not terminate shutdown */ }
        } else {
          try { options.onError?.("poll_failed", status, failureKind); } catch { /* logging must not terminate polling */ }
        }
        await wait(backoffMs, signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
  }

  return {
    async start(signal, onUpdate) {
      if (!stopped) return;
      stopped = false;
      controller = new AbortController();
      const stopFromParent = () => controller?.abort(signal.reason);
      signal.addEventListener("abort", stopFromParent, { once: true });
      if (signal.aborted) stopFromParent();
      // This runtime uses long polling, so remove any stale Telegram webhook
      // configuration before getUpdates. Preserve queued updates.
      if (!controller.signal.aborted) {
        try {
          await request<boolean>("deleteWebhook", { drop_pending_updates: false }, controller.signal);
        } catch {
          // Do not log token or provider response bodies. Polling will emit a
          // safe status-only diagnostic if Telegram still rejects getUpdates.
        }
      }
      if (controller.signal.aborted) {
        signal.removeEventListener("abort", stopFromParent);
        return;
      }
      loop = poll(controller.signal, onUpdate).finally(() => {
        signal.removeEventListener("abort", stopFromParent);
      });
      // Return after launching the loop; the polling promise is joined by stop().
    },
    async sendMessage(chatId, text, replyToMessageId, replyMarkup) {
      if (stopped) throw new Error("Telegram transport is stopped.");
      const activeController = controller;
      if (!activeController || activeController.signal.aborted) throw new Error("Telegram transport is stopped.");
      try {
        const result = await request<{ message_id: number }>("sendMessage", {
          chat_id: chatId,
          text,
          ...(replyToMessageId && /^\d+$/.test(replyToMessageId)
            ? { reply_parameters: { message_id: Number(replyToMessageId) } }
            : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }, activeController.signal);
        if (!Number.isSafeInteger(result.message_id)) throw new Error("Telegram response omitted message ID.");
        return { messageId: String(result.message_id) };
      } catch {
        try { options.onError?.("delivery_failed"); } catch { /* logging must not mask the delivery error */ }
        throw new Error("Telegram message delivery failed.");
      }
    },
    async sendPhoto(chatId, caption, bytes, filename) {
      if (stopped) throw new Error("Telegram transport is stopped.");
      const activeController = controller;
      if (!activeController || activeController.signal.aborted) throw new Error("Telegram transport is stopped.");
      try {
        const form = new FormData();
        form.set("chat_id", chatId);
        form.set("caption", caption.slice(0, 1024));
        form.set("photo", new Blob([Buffer.from(bytes)], { type: "image/png" }), filename);
        const response = await fetchImpl(`${endpoint}/sendPhoto`, {
          method: "POST",
          body: form,
          signal: activeController.signal,
        });
        const data = await response.json() as TelegramApiResponse<{ message_id: number }>;
        if (!response.ok || data.ok !== true || !data.result || !Number.isSafeInteger(data.result.message_id)) {
          throw new Error("Telegram photo delivery failed.");
        }
        return { messageId: String(data.result.message_id) };
      } catch {
        try { options.onError?.("delivery_failed"); } catch { /* logging must not mask the delivery error */ }
        throw new Error("Telegram photo delivery failed.");
      }
    },
    async downloadFile(fileId) {
      if (stopped) throw new Error("Telegram transport is stopped.");
      const activeController = controller;
      if (!activeController || activeController.signal.aborted) throw new Error("Telegram transport is stopped.");
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(fileId)) throw new Error("Telegram file id is invalid.");
      const file = await request<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId }, activeController.signal);
      const filePath = file.file_path ?? "";
      if (!filePath || filePath.includes("..") || filePath.startsWith("/") || filePath.length > 512) {
        throw new Error("Telegram file path is invalid.");
      }
      if (typeof file.file_size === "number" && file.file_size > 20 * 1024 * 1024) {
        throw new Error("Attachment exceeds the size limit.");
      }
      const response = await fetchImpl(`https://api.telegram.org/file/bot${token}/${filePath}`, {
        method: "GET",
        signal: activeController.signal,
      });
      if (!response.ok) throw new Error("Telegram file download failed.");
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > 20 * 1024 * 1024) throw new Error("Attachment exceeds the size limit.");
      return bytes;
    },
    async answerCallbackQuery(callbackQueryId, text) {
      if (stopped) throw new Error("Telegram transport is stopped.");
      const activeController = controller;
      if (!activeController || activeController.signal.aborted) throw new Error("Telegram transport is stopped.");
      await request<boolean>("answerCallbackQuery", {
        callback_query_id: callbackQueryId,
        ...(text ? { text: text.slice(0, 180) } : {}),
      }, activeController.signal);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      controller?.abort();
      await loop?.catch(() => undefined);
      controller = undefined;
      loop = undefined;
    },
  };
}
