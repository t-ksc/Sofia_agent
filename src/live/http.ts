import type { IncomingMessage, ServerResponse } from "node:http";
import { parseComputerAction } from "../computer/actions.js";
import type { ComputerUseConfig } from "../computer/config.js";
import type { LiveComputerSession } from "../computer/session.js";
import type { LiveViewTokenStore } from "./tokens.js";
import { liveViewHtml } from "./viewer.js";

export interface LiveViewRuntime {
  config: ComputerUseConfig;
  tokens: LiveViewTokenStore;
  getSession(id: string): LiveComputerSession | undefined;
}

function tokenFromUrl(url: string | undefined): { token: string; rest: string } | undefined {
  if (!url) return undefined;
  const match = url.match(/^\/live\/([a-f0-9]{48})(?:\/([^?]*))?/);
  if (!match?.[1]) return undefined;
  return { token: match[1], rest: match[2] ?? "" };
}

async function readBody(req: IncomingMessage, maxBytes = 8_192): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Buffer);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body too large.");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export async function handleLiveViewRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: LiveViewRuntime,
): Promise<boolean> {
  const parsed = tokenFromUrl(req.url ?? undefined);
  if (!parsed) return false;
  const grant = runtime.tokens.redeem(parsed.token);
  if (!grant) {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "invalid_or_expired_token" }));
    return true;
  }
  const session = runtime.getSession(grant.sessionId);
  if (!session) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "session_not_found" }));
    return true;
  }

  if (req.method === "GET" && parsed.rest === "") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(liveViewHtml(parsed.token, grant.takeover));
    return true;
  }

  if (req.method === "GET" && parsed.rest === "stream") {
    res.writeHead(200, {
      "content-type": "multipart/x-mixed-replace; boundary=sofiaframe",
      "cache-control": "no-store",
      connection: "close",
    });
    let closed = false;
    req.on("close", () => { closed = true; });
    while (!closed) {
      try {
        const frame = session.latestFrame ?? await session.captureLatest();
        res.write("--sofiaframe\r\n");
        res.write("Content-Type: " + frame.mimeType + "\r\n");
        res.write("Content-Length: " + frame.bytes.length + "\r\n\r\n");
        res.write(Buffer.from(frame.bytes));
        res.write("\r\n");
      } catch {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(80, Math.round(1000 / runtime.config.fps))));
    }
    res.end();
    return true;
  }

  if (req.method === "POST" && parsed.rest === "input") {
    if (!grant.takeover) {
      res.writeHead(403, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "takeover_required" }));
      return true;
    }
    try {
      const action = parseComputerAction(await readBody(req));
      if (!action) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "invalid_action" }));
        return true;
      }
      await session.injectInput(action);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : "input_failed" }));
    }
    return true;
  }

  res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "not_found" }));
  return true;
}
