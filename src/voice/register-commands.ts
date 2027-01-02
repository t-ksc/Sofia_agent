export const DISCORD_VOICE_SLASH_COMMANDS = [
  {
    name: "join",
    description: "Join your current Discord voice channel and talk with Sofia",
    type: 1,
  },
  {
    name: "leave",
    description: "Leave the current Discord voice channel",
    type: 1,
  },
] as const;

export interface DiscordVoiceCommandRegistrationOptions {
  botToken: string;
  applicationId?: string;
  guildId?: string;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

const SNOWFLAKE = /^\d{17,20}$/;

function decodeBotApplicationId(botToken: string): string | undefined {
  const first = botToken.split(".", 1)[0] ?? "";
  try {
    const decoded = Buffer.from(first, "base64").toString("utf8").trim();
    return SNOWFLAKE.test(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

async function resolveApplicationId(
  botToken: string,
  configured: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (configured && SNOWFLAKE.test(configured)) return configured;
  const response = await fetchImpl("https://discord.com/api/v10/oauth2/applications/@me", {
    headers: { authorization: "Bot " + botToken },
  });
  const payload = await readJson(response);
  if (response.ok && payload && typeof payload === "object" && "id" in payload && typeof payload.id === "string" && SNOWFLAKE.test(payload.id)) {
    return payload.id;
  }
  const decoded = decodeBotApplicationId(botToken);
  if (decoded) return decoded;
  throw new Error("Discord application ID is unavailable.");
}

function commandEndpoint(applicationId: string, guildId?: string): string {
  return guildId
    ? `https://discord.com/api/v10/applications/${applicationId}/guilds/${guildId}/commands`
    : `https://discord.com/api/v10/applications/${applicationId}/commands`;
}

/**
 * Idempotently register /join and /leave. Guild-scoped when DISCORD_GUILD_ID is
 * configured; otherwise registers global commands. Existing commands are left in place.
 */
export async function registerDiscordVoiceCommands(options: DiscordVoiceCommandRegistrationOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((message) => console.log(message));
  const guildId = options.guildId?.trim();
  if (guildId && !SNOWFLAKE.test(guildId)) {
    throw new Error("DISCORD_GUILD_ID must be a valid Discord server ID.");
  }
  const applicationId = await resolveApplicationId(options.botToken, options.applicationId?.trim(), fetchImpl);
  const endpoint = commandEndpoint(applicationId, guildId || undefined);
  const listed = await fetchImpl(endpoint, {
    headers: { authorization: "Bot " + options.botToken },
  });
  if (!listed.ok) {
    throw new Error("Discord command list failed with HTTP " + listed.status + ".");
  }
  const existing = await readJson(listed);
  const existingNames = new Set(
    Array.isArray(existing)
      ? existing.flatMap((item) => item && typeof item === "object" && "name" in item && typeof item.name === "string" ? [item.name] : [])
      : [],
  );
  const scope = guildId ? "guild " + guildId : "global";
  for (const command of DISCORD_VOICE_SLASH_COMMANDS) {
    if (existingNames.has(command.name)) {
      log("Discord /" + command.name + " already registered (" + scope + ").");
      continue;
    }
    const created = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: "Bot " + options.botToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
    });
    if (created.ok) {
      log("Registered Discord /" + command.name + " (" + scope + ").");
      continue;
    }
    const body = await created.text();
    if (created.status === 400 && /APPLICATION_COMMANDS_DUPLICATE_NAME|already exists|duplicate/i.test(body)) {
      log("Discord /" + command.name + " already registered (" + scope + ").");
      continue;
    }
    throw new Error("Discord /" + command.name + " registration failed with HTTP " + created.status + ".");
  }
}
