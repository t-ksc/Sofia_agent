import type { Server } from "node:http";
import type { Socket } from "node:net";
import { logSofia } from "../brain/runtime-log.js";

const RECOVERABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export function isRecoverableNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    const text = String(error ?? "");
    return /ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|socket hang up/i.test(text);
  }
  const record = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (typeof record.code === "string" && RECOVERABLE_NETWORK_CODES.has(record.code)) return true;
  const message = typeof record.message === "string" ? record.message : String(error);
  if (/ECONNRESET|EPIPE|ETIMEDOUT|ECONNREFUSED|socket hang up/i.test(message)) return true;
  if (record.cause && record.cause !== error) return isRecoverableNetworkError(record.cause);
  return false;
}

/** Swallow socket errors so a reset peer cannot crash the process. */
export function attachSocketErrorHandler(socket: Socket, onError?: (error: Error) => void): void {
  if ((socket as Socket & { __sofiaErrorGuard?: boolean }).__sofiaErrorGuard) return;
  (socket as Socket & { __sofiaErrorGuard?: boolean }).__sofiaErrorGuard = true;
  socket.on("error", (error) => {
    try { onError?.(error); } catch { /* peer cleanup must not throw */ }
    if (!socket.destroyed) socket.destroy();
  });
}

export function destroyPeer(socket: Socket | undefined): void {
  if (!socket || socket.destroyed) return;
  socket.destroy();
}

export function attachHttpServerGuards(server: Server): void {
  server.on("connection", (rawSocket) => {
    attachSocketErrorHandler(rawSocket as Socket);
  });
  server.on("clientError", (error, socket) => {
    const client = socket as Socket;
    attachSocketErrorHandler(client);
    logSofia("http.client_error", {
      code: (error as NodeJS.ErrnoException).code ?? "",
      message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    });
    if (client.writable) {
      client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } else {
      destroyPeer(client);
    }
  });
  server.on("error", (error) => {
    logSofia("http.server_error", {
      code: (error as NodeJS.ErrnoException).code ?? "",
      message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
    });
  });
}

let processHandlersInstalled = false;

export function installProcessErrorHandlers(): void {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;

  process.on("uncaughtException", (error) => {
    logSofia("process.uncaught_exception", {
      name: error instanceof Error ? error.name : "UnknownError",
      code: (error as NodeJS.ErrnoException).code ?? "",
      message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
      recoverable: isRecoverableNetworkError(error),
    });
    if (isRecoverableNetworkError(error)) return;
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    logSofia("process.unhandled_rejection", {
      name: reason instanceof Error ? reason.name : "UnknownError",
      code: reason && typeof reason === "object" && "code" in reason ? String((reason as { code?: unknown }).code ?? "") : "",
      message: reason instanceof Error ? reason.message.slice(0, 500) : String(reason).slice(0, 500),
      recoverable: isRecoverableNetworkError(reason),
    });
    if (isRecoverableNetworkError(reason)) return;
    process.exit(1);
  });
}
