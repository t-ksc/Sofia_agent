export type DiscordInteractionPath = "http" | "gateway";

export function logDiscordInteractionReceived(name: string, path: DiscordInteractionPath): void {
  console.log("discord.interaction.received " + JSON.stringify({ name, path }));
}

export function logDiscordInteractionAcked(ms: number, path: DiscordInteractionPath, name?: string): void {
  console.log("discord.interaction.acked " + JSON.stringify({ ms, path, ...(name ? { name } : {}) }));
}
