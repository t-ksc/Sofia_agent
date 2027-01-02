const EMPTY_OR_TRUNCATED =
  /provider_empty_content|provider_output_truncated|incomplete_output|provider_thinking_only_output|finish_reason=(?:length|max_tokens)|finish_length|finish_max_tokens/i;

export const MODEL_OUTPUT_EXHAUSTED_MESSAGE =
  "The model stopped before producing a usable answer. Please try again. / โมเดลหยุดก่อนสร้างคำตอบที่ใช้ได้ กรุณาลองอีกครั้ง";

export function isModelOutputExhausted(message: string): boolean {
  return EMPTY_OR_TRUNCATED.test(message) || message.includes(MODEL_OUTPUT_EXHAUSTED_MESSAGE);
}

const POLICY_BLOCKED =
  /allowlisted|local or internal|private or non-public|only supports HTTP and HTTPS|valid public HTTP|not allowlisted by SOFIA_BROWSER_ALLOWED_HOSTS|Network host is not allowlisted|Browser host is not allowlisted/i;

export const POLICY_BLOCKED_MESSAGE =
  "Sofia could not complete that action because a security policy blocked the destination. Public websites stay available unless an operator set SOFIA_BROWSER_ALLOWED_HOSTS; localhost, private networks, and metadata addresses remain blocked. / โซเฟียทำงานนั้นไม่สำเร็จ เพราะนโยบายความปลอดภัยบล็อกปลายทาง เว็บไซต์สาธารณะยังเปิดได้ เว้นแต่ผู้ดูแลตั้ง SOFIA_BROWSER_ALLOWED_HOSTS ส่วน localhost เครือข่ายส่วนตัว และที่อยู่ metadata ยังถูกบล็อก";

export function isPolicyBlockedFailure(message: string): boolean {
  return POLICY_BLOCKED.test(message) || message.includes(POLICY_BLOCKED_MESSAGE);
}

const OWNER_BUDGET_EXHAUSTED =
  /no_available_budget|owner_budget_exhausted|Token budget exhausted|token_limit|cost_limit/i;

export const OWNER_BUDGET_EXHAUSTED_MESSAGE =
  "Sofia stopped because the owner-configured token or cost budget was reached. / โซเฟียหยุดทำงาน เพราะถึงงบโทเค็นหรือค่าใช้จ่ายที่เจ้าของตั้งไว้";

export function isOwnerBudgetExhausted(message: string): boolean {
  return OWNER_BUDGET_EXHAUSTED.test(message) || message.includes(OWNER_BUDGET_EXHAUSTED_MESSAGE);
}

export function userFacingBrainFailure(message: string): string {
  if (message.includes(MODEL_OUTPUT_EXHAUSTED_MESSAGE)) return MODEL_OUTPUT_EXHAUSTED_MESSAGE;
  if (isModelOutputExhausted(message)) return MODEL_OUTPUT_EXHAUSTED_MESSAGE;
  if (isOwnerBudgetExhausted(message) && !message.includes(OWNER_BUDGET_EXHAUSTED_MESSAGE)) {
    return OWNER_BUDGET_EXHAUSTED_MESSAGE;
  }
  if (message.includes(OWNER_BUDGET_EXHAUSTED_MESSAGE)) return message;
  if (isPolicyBlockedFailure(message) && !message.includes(POLICY_BLOCKED_MESSAGE)) {
    return POLICY_BLOCKED_MESSAGE + " (" + message.slice(0, 240) + ")";
  }
  if (message.includes(POLICY_BLOCKED_MESSAGE)) return message;
  return message;
}
