/** Explicit evidence for browser form submissions. A missing submit button is not proof. */

const FORM_SUBMIT_LABEL = /(?:^|\\b)(?:submit|send|ส่ง|ส่งคำตอบ|ส่งฟอร์ม|ยืนยันการส่ง)(?:$|\\b)/i;
const SUBMISSION_RECEIPT = /(?:your response has been recorded|response has been recorded|your response was submitted|response submitted successfully|form submitted successfully|thank you for your response|คำตอบของคุณได้รับการบันทึกแล้ว|บันทึกคำตอบของคุณแล้ว|ส่งคำตอบเรียบร้อยแล้ว|ส่งคำตอบแล้ว|ส่งแบบฟอร์มเรียบร้อยแล้ว|ได้รับคำตอบของคุณแล้ว)/i;

export function isFormSubmissionBrowserCall(tool: string, input: Record<string, unknown> = {}): boolean {
  if (tool !== "browser.click" && tool !== "browser.action") return false;
  const action = typeof input.action === "string" ? input.action.toLowerCase() : "";
  if (tool === "browser.action" && action !== "press") return false;
  const target = [input.textTarget, input.text, input.name, input.role, input.selector]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return FORM_SUBMIT_LABEL.test(target) ||
    /(?:type\\s*=\\s*["']?submit|\\bsubmit\\b)/i.test(target);
}

export function hasFormSubmissionConfirmation(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const record = data as Record<string, unknown>;
  const text = [record.content, record.title]
    .filter((value): value is string => typeof value === "string")
    .join("\\n")
    .slice(0, 100_000);
  return Boolean(text && SUBMISSION_RECEIPT.test(text));
}
