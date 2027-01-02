export interface ConversationMemoryConfig {
  enabled: boolean;
  historyTurns: number;
  historyChars: number;
  maxStoredTurns: number;
  maxTurnChars: number;
}

function intEnv(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) return fallback;
  return value;
}

/** Memory is on unless SOFIA_MEMORY_ENABLED is explicitly false/0/off. */
export function memoryEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SOFIA_MEMORY_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return !(raw === "false" || raw === "0" || raw === "off" || raw === "no");
}

export function loadConversationMemoryConfig(env: NodeJS.ProcessEnv = process.env): ConversationMemoryConfig {
  return {
    enabled: memoryEnabledFromEnv(env),
    historyTurns: intEnv("SOFIA_CONVERSATION_HISTORY_TURNS", 12, 1, 40),
    historyChars: intEnv("SOFIA_CONVERSATION_HISTORY_CHARS", 8_000, 500, 12_000),
    maxStoredTurns: intEnv("SOFIA_CONVERSATION_MAX_STORED_TURNS", 80, 8, 200),
    maxTurnChars: intEnv("SOFIA_CONVERSATION_MAX_TURN_CHARS", 2_000, 200, 4_000),
  };
}
