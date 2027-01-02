import {
  MODEL_OUTPUT_EXHAUSTED_TH,
  OWNER_BUDGET_EXHAUSTED_TH,
  POLICY_BLOCKED_TH,
} from "../persona/i18n.js";
import { presentSofiaReply } from "../persona/sofia-persona.js";

const EMPTY_OR_TRUNCATED =
  /provider_empty_content|provider_output_truncated|incomplete_output|provider_thinking_only_output|finish_reason=(?:length|max_tokens)|finish_length|finish_max_tokens/i;

export const MODEL_OUTPUT_EXHAUSTED_MESSAGE = MODEL_OUTPUT_EXHAUSTED_TH;

export function isModelOutputExhausted(message: string): boolean {
  return EMPTY_OR_TRUNCATED.test(message) || message.includes(MODEL_OUTPUT_EXHAUSTED_MESSAGE);
}

const POLICY_BLOCKED =
  /allowlisted|local or internal|private or non-public|only supports HTTP and HTTPS|valid public HTTP|not allowlisted by SOFIA_BROWSER_ALLOWED_HOSTS|Network host is not allowlisted|Browser host is not allowlisted/i;

export const POLICY_BLOCKED_MESSAGE = POLICY_BLOCKED_TH;

export function isPolicyBlockedFailure(message: string): boolean {
  return POLICY_BLOCKED.test(message) || message.includes(POLICY_BLOCKED_MESSAGE);
}

const OWNER_BUDGET_EXHAUSTED =
  /no_available_budget|owner_budget_exhausted|Token budget exhausted|token_limit|cost_limit/i;

export const OWNER_BUDGET_EXHAUSTED_MESSAGE = OWNER_BUDGET_EXHAUSTED_TH;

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
  return presentSofiaReply(message);
}
