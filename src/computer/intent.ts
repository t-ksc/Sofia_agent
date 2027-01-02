export type LiveComputerCommand =
  | { kind: "stop" }
  | { kind: "takeover" }
  | { kind: "live"; task: string }
  | { kind: "guide"; task: string }
  | { kind: "steer"; text: string }
  | { kind: "none" };

const GUIDE_PATTERN = /^(?:สอนฉันทำ|สอนหน่อย|guide me(?: to)?|teach me(?: to)?|\/guide)\s+(.+)$/i;
const LIVE_PATTERN = /^(?:\/live|\/cu|computer use|live computer(?: use)?|ใช้คอมพิวเตอร์(?:สด)?)\s+(.+)$/i;
const SCREEN_REQUEST_PATTERN = /^(?:ช่วย)?(?:เปิด(?:ใช้งาน)?\s*(?:sofia\s*)?(?:computer\s*runtime|computer|คอมพิวเตอร์|หน้าจอ)|(?:ส่ง|แสดง|จับภาพ)(?:ภาพ)?หน้าจอ(?:ปัจจุบัน|สด)?|ดูหน้าจอสด|เปิด\s*live\s*view)(?:\s|$)/i;

const DEFAULT_SCREEN_TASK = "Capture and show the current browser screen. Do not navigate, click, type, or otherwise change the page.";

export function parseLiveComputerCommand(text: string, sessionActive: boolean): LiveComputerCommand {
  const trimmed = text.trim();
  if (!trimmed) return { kind: "none" };
  const command = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (command === "/stop") return { kind: "stop" };
  if (command === "/takeover") return { kind: "takeover" };
  const guide = GUIDE_PATTERN.exec(trimmed);
  if (guide?.[1]) return { kind: "guide", task: guide[1].trim() };
  const live = LIVE_PATTERN.exec(trimmed);
  if (live?.[1]) return { kind: "live", task: live[1].trim() };
  if (SCREEN_REQUEST_PATTERN.test(trimmed)) {
    return { kind: "live", task: DEFAULT_SCREEN_TASK };
  }
  if (trimmed.toLowerCase() === "/live" || trimmed.toLowerCase() === "/cu") {
    return { kind: "live", task: DEFAULT_SCREEN_TASK };
  }
  if (sessionActive && !trimmed.startsWith("/")) return { kind: "steer", text: trimmed };
  return { kind: "none" };
}

export function looksLikeComputerUseTask(text: string): boolean {
  const parsed = parseLiveComputerCommand(text, false);
  return parsed.kind === "live" || parsed.kind === "guide";
}
