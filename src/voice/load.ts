export interface DiscordVoiceLibraries {
  voice: typeof import("@discordjs/voice");
  OpusScript: typeof import("opusscript");
}

export async function loadDiscordVoiceLibraries(): Promise<DiscordVoiceLibraries> {
  const voice = await import("@discordjs/voice");
  const opusModule = await import("opusscript");
  const OpusScript = (opusModule as { default?: typeof import("opusscript") }).default ?? (opusModule as unknown as typeof import("opusscript"));
  try {
    const sodium = await import("libsodium-wrappers");
    const ready = (sodium as { default?: { ready?: Promise<void> }; ready?: Promise<void> }).default?.ready
      ?? (sodium as { ready?: Promise<void> }).ready;
    if (ready) await ready;
  } catch {
    // Native aes-256-gcm is enough on modern Node; sodium is optional fallback.
  }
  if (typeof voice.joinVoiceChannel !== "function") {
    throw new Error("Discord voice library did not export joinVoiceChannel.");
  }
  try {
    console.log("voice.dependencies\n" + voice.generateDependencyReport());
  } catch (error) {
    console.error("voice.dependencies.unavailable " + JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
    }));
  }
  return { voice, OpusScript };
}
