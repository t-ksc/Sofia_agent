export type DiscordInteractionPath = "http" | "gateway";

export function logDiscordInteractionReceived(name: string, path: DiscordInteractionPath): void {
  console.log("discord.interaction.received " + JSON.stringify({ name, path }));
}

export function logDiscordInteractionAcked(ms: number, path: DiscordInteractionPath, name?: string): void {
  console.log("discord.interaction.acked " + JSON.stringify({ ms, path, ...(name ? { name } : {}) }));
}

export function redactDiscordEndpoint(url: string): string {
  return url
    .replace(/\/interactions\/(\d+)\/[^/?#]+/g, "/interactions/$1/[redacted]")
    .replace(/\/webhooks\/(\d+)\/[^/?#]+/g, "/webhooks/$1/[redacted]");
}

export function logDiscordDeliveryFailed(detail: {
  endpoint: string;
  method?: string;
  status?: number;
  body?: string;
  error?: string;
  stack?: string;
}): void {
  console.error("discord.delivery_failed " + JSON.stringify({
    endpoint: redactDiscordEndpoint(detail.endpoint),
    ...(detail.method ? { method: detail.method } : {}),
    ...(typeof detail.status === "number" ? { status: detail.status } : {}),
    ...(detail.body ? { body: detail.body.slice(0, 300) } : {}),
    ...(detail.error ? { error: detail.error } : {}),
    ...(detail.stack ? { stack: detail.stack.slice(0, 1_500) } : {}),
  }));
}

export function logDiscordMessageHandlerFailed(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  console.error("discord.message_handler_failed " + JSON.stringify({
    error: message.slice(0, 500),
    ...(stack ? { stack: stack.slice(0, 1_500) } : {}),
  }));
}

export async function readDiscordErrorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}
