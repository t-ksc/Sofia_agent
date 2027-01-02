import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { assertSafeBrowserUrl, resolvePublicHostAddress } from "../browser/runtime.js";
import { redactSecrets } from "../security/guard.js";
import { redactEnvSecrets } from "../security/env-redact.js";

export async function fetchPublicUrl(input: string, options: { method?: string; body?: string; timeoutMs?: number } = {}): Promise<{
  url: string;
  status: number;
  contentType: string;
  body: string;
}> {
  const url = assertSafeBrowserUrl(input);
  const address = await resolvePublicHostAddress(url.hostname);
  const method = (options.method ?? "GET").toUpperCase();
  if (!["GET", "HEAD", "POST"].includes(method)) throw new Error("http.fetch supports GET, HEAD, and POST.");
  const timeoutMs = options.timeoutMs ?? 20_000;
  const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
  const port = url.protocol === "https:" ? 443 : 80;

  const result = await new Promise<{ status: number; contentType: string; body: string }>((resolve, reject) => {
    const request = transport({
      host: address,
      family: isIP(address),
      port,
      method,
      path: url.pathname + url.search,
      headers: {
        host: url.host,
        "user-agent": "SofiaAgent/0.3",
        accept: "*/*",
        ...(options.body ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(options.body) } : {}),
      },
      timeout: timeoutMs,
      servername: url.hostname,
      rejectUnauthorized: true,
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 1_000_000) chunks.push(chunk);
      });
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          contentType: String(response.headers["content-type"] ?? ""),
          body: Buffer.concat(chunks).toString("utf8").slice(0, 200_000),
        });
      });
    });
    request.on("timeout", () => request.destroy(new Error("http.fetch timed out.")));
    request.on("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });

  return {
    url: url.toString(),
    status: result.status,
    contentType: result.contentType,
    body: redactEnvSecrets(String(redactSecrets(result.body))),
  };
}
