const EMPTY_OR_TRUNCATED =
  /provider_empty_content|provider_output_truncated|incomplete_output|provider_thinking_only_output|finish_reason=(?:length|max_tokens)|finish_length|finish_max_tokens/i;

export const MODEL_OUTPUT_EXHAUSTED_MESSAGE =
  "The model stopped before producing a usable answer. Please try again. / โมเดลหยุดก่อนสร้างคำตอบที่ใช้ได้ กรุณาลองอีกครั้ง";

export function isModelOutputExhausted(message: string): boolean {
  return EMPTY_OR_TRUNCATED.test(message) || message.includes(MODEL_OUTPUT_EXHAUSTED_MESSAGE);
}

export function userFacingBrainFailure(message: string): string {
  if (message.includes(MODEL_OUTPUT_EXHAUSTED_MESSAGE)) return MODEL_OUTPUT_EXHAUSTED_MESSAGE;
  if (isModelOutputExhausted(message)) return MODEL_OUTPUT_EXHAUSTED_MESSAGE;
  return message;
}
