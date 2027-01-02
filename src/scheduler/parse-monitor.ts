export type MonitorKind = "threshold" | "change" | "condition";

export interface ParsedMonitor {
  kind: MonitorKind;
  task: string;
  subject: string;
  condition: string;
  threshold?: number;
  comparator?: "lt" | "lte" | "gt" | "gte";
  intervalCron: string;
  summary: string;
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function looksLikeMonitor(text: string): boolean {
  return /(?:tell me if|notify me if|alert me if|watch|monitor)\b/i.test(text)
    || /(?:บอกฉันถ้า|แจ้ง(?:ฉัน)?ถ้า|ถ้า.+ให้บอก|เฝ้า(?:ดู)?|ติดตาม)/.test(text)
    || /(?:if this (?:page|site|website) changes|ถ้าเว็บนี้เปลี่ยน)/i.test(text);
}

function parseNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.replace(/,/g, ""));
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Parse Thai or English monitor/watcher requests.
 * Returns undefined when the message is not a watcher.
 */
export function parseMonitorRequest(raw: string): ParsedMonitor | undefined {
  const text = normalize(raw);
  if (!text || text.startsWith("/") || !looksLikeMonitor(text)) return undefined;

  const below = text.match(/(?:ราคา\s*)?(.+?)\s*(?:ลด)?ต่ำกว่า\s*([0-9][0-9,]*(?:\.[0-9]+)?)/)
    ?? text.match(/(?:price of\s+)?(.+?)\s+(?:drops?|falls?|goes)\s+below\s+([0-9][0-9,]*(?:\.[0-9]+)?)/i)
    ?? text.match(/(.+?)\s*<\s*([0-9][0-9,]*(?:\.[0-9]+)?)/);
  if (below) {
    const subject = (below[1] ?? "").replace(/^(?:บอกฉันถ้า|แจ้งฉันถ้า|tell me if|notify me if|alert me if)\s*/i, "").trim();
    const threshold = parseNumber(below[2]);
    if (subject && threshold !== undefined) {
      return {
        kind: "threshold",
        task: "Check the current value of " + subject + " and report the number.",
        subject,
        condition: subject + " < " + threshold,
        threshold,
        comparator: "lt",
        intervalCron: "*/15 * * * *",
        summary: "notify when " + subject + " drops below " + threshold,
      };
    }
  }

  const above = text.match(/(?:ราคา\s*)?(.+?)\s*(?:ขึ้น)?สูงกว่า\s*([0-9][0-9,]*(?:\.[0-9]+)?)/)
    ?? text.match(/(?:price of\s+)?(.+?)\s+(?:rises?|goes)\s+above\s+([0-9][0-9,]*(?:\.[0-9]+)?)/i);
  if (above) {
    const subject = (above[1] ?? "").replace(/^(?:บอกฉันถ้า|แจ้งฉันถ้า|tell me if|notify me if|alert me if)\s*/i, "").trim();
    const threshold = parseNumber(above[2]);
    if (subject && threshold !== undefined) {
      return {
        kind: "threshold",
        task: "Check the current value of " + subject + " and report the number.",
        subject,
        condition: subject + " > " + threshold,
        threshold,
        comparator: "gt",
        intervalCron: "*/15 * * * *",
        summary: "notify when " + subject + " rises above " + threshold,
      };
    }
  }

  const url = text.match(/https?:\/\/[^\s]+/i)?.[0];
  if (/(?:page|site|website|เว็บ).{0,12}(?:change|เปลี่ยน)|(?:change|เปลี่ยน).{0,12}(?:page|site|website|เว็บ)/i.test(text) || url) {
    const subject = url ?? "the watched page";
    return {
      kind: "change",
      task: "Open " + subject + " and summarize the current visible content so changes can be detected.",
      subject,
      condition: "content changed",
      intervalCron: "*/15 * * * *",
      summary: "notify when " + subject + " changes",
    };
  }

  const condition = text
    .replace(/^(?:please\s+)?(?:tell me if|notify me if|alert me if|บอกฉันถ้า|แจ้งฉันถ้า)\s*/i, "")
    .replace(/\s*ให้บอก.*$/u, "")
    .trim();
  return {
    kind: "condition",
    task: "Check whether this is true and reply with the current state: " + condition,
    subject: condition,
    condition,
    intervalCron: "*/15 * * * *",
    summary: "notify when " + condition,
  };
}

export function monitorCheckPrompt(monitor: ParsedMonitor): string {
  return [
    "You are running a Sofia monitor check. Do not ask the user questions.",
    "Investigate: " + monitor.task,
    "Condition: " + monitor.condition,
    "Return only compact JSON with keys conditionMet (boolean), observation (string), and value (number or null).",
  ].join("\n");
}
