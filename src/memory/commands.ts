export type MemoryCommand =
  | { type: "show" }
  | { type: "forget-conversation" }
  | { type: "forget-all" }
  | { type: "forget-fact"; query: string }
  | { type: "remember"; text: string };

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Parse /memory, /forget, and Thai/English text equivalents. */
export function parseMemoryCommand(raw: string): MemoryCommand | undefined {
  const text = normalize(raw);
  if (!text) return undefined;
  const lower = text.toLowerCase();

  if (
    lower === "/memory" ||
    lower === "/memory show" ||
    lower === "show memory" ||
    lower === "show my memory" ||
    lower === "what do you remember" ||
    lower === "what do you remember about me" ||
    text === "ความจำ" ||
    text === "แสดงความจำ" ||
    text === "จำอะไรไว้" ||
    text === "จำอะไรเกี่ยวกับฉัน"
  ) {
    return { type: "show" };
  }

  if (
    lower === "/forget" ||
    lower === "/forget conversation" ||
    lower === "/forget chat" ||
    lower === "forget this conversation" ||
    lower === "forget this chat" ||
    text === "/ลืม" ||
    text === "ลืมบทสนทนา" ||
    text === "ลืมแชทนี้" ||
    text === "ลืมการสนทนานี้"
  ) {
    return { type: "forget-conversation" };
  }

  if (
    lower === "/forget all" ||
    lower === "/forget everything" ||
    lower === "forget everything" ||
    text === "ลืมทั้งหมด" ||
    text === "ลืมทุกอย่าง"
  ) {
    return { type: "forget-all" };
  }

  const forgetFact = text.match(/^(?:\/forget|forget|ลืม)\s+(?:fact|memory|เรื่อง|ความจำ)?\s*(.+)$/iu);
  if (forgetFact?.[1] && !/^(conversation|chat|all|everything|บทสนทนา|ทั้งหมด|ทุกอย่าง)$/i.test(forgetFact[1].trim())) {
    return { type: "forget-fact", query: forgetFact[1].trim() };
  }

  const remember = text.match(/^(?:\/remember|remember(?:\s+that)?|จำไว้ว่า|ช่วยจำไว้ว่า)\s+(.+)$/iu);
  if (remember?.[1]) return { type: "remember", text: remember[1].trim() };

  return undefined;
}

export function memoryCommandHelp(): string {
  return [
    "Memory commands / คำสั่งความจำ:",
    "/memory — show saved facts and recent conversation",
    "/forget — clear this conversation",
    "/forget all — clear this conversation and saved facts",
    "/forget <fact> — delete a matching saved fact",
    "remember that … / จำไว้ว่า … — save a fact",
  ].join("\n");
}
