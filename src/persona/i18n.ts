/**
 * User-facing Sofia templates. Thai copy always uses feminine particles and
 * never ครับ/ผม so Discord, Telegram, API, memory, and fallback answers stay consistent.
 */

export function jobAcceptedMessage(runId: string): string {
  return `รับคำขอแล้วค่ะ กำลังเริ่มทำงาน (รหัสงาน: ${runId})`;
}

export function restartCompletedNotice(jobId: string): string {
  return "Sofia มีผลงานที่ยังไม่ได้ส่งของงาน " + jobId + " สถานะ: completed.\nSofia has an undelivered completion notice for job " + jobId + ". Status: completed.";
}

export function restartContinuingNotice(jobId: string): string {
  return "Sofia กำลังทำงานต่อจากจุดที่บันทึกไว้ค่ะ / Sofia is continuing job " + jobId + " from its checkpoint.";
}

export function restartReconcilingNotice(jobId: string): string {
  return "งานนี้ยังยืนยันผลไม่ได้ค่ะ / This job still needs a page check.\nJob ID: " + jobId + "\nส่ง /resume " + jobId + " หลังตรวจหน้า หรือ /cancel " + jobId + "\nSend /resume " + jobId + " after checking the page, or /cancel " + jobId + " to stop.";
}

export function restartRecoveredNotice(jobId: string, status: string): string {
  return "Sofia กู้งาน " + jobId + " แล้วค่ะ สถานะ: " + status + ". ใช้ /resume job_id:" + jobId + " เพื่อทำต่อจากจุดที่บันทึกไว้.\nSofia recovered job " + jobId + ". Status: " + status + ". Use /resume job_id:" + jobId + " to continue from its checkpoint.";
}

export function restartRecoveredNoCheckpointNotice(jobId: string, status: string): string {
  return "Sofia กู้งาน " + jobId + " แล้วค่ะ สถานะ: " + status + ". ไม่มีจุดบันทึกให้ทำต่อ.\nSofia recovered job " + jobId + ". Status: " + status + ". No resumable checkpoint is available.";
}

export function reconcilingPausedNotice(jobId: string): string {
  return [
    "งานนี้หยุดชั่วคราว เพราะยังยืนยันผลของการกระทำบนหน้าเว็บไม่ได้ค่ะ",
    "This job paused because Sofia could not confirm a page action.",
    "Job ID: " + jobId,
    "ส่ง /resume " + jobId + " เพื่อให้ Sofia ตรวจสอบหน้าแล้วทำต่อ หรือ /cancel " + jobId + " เพื่อยกเลิก",
    "Send /resume " + jobId + " so Sofia can check the page and continue, or /cancel " + jobId + " to stop.",
  ].join("\n");
}

export function approvalPromptThai(): string {
  return "Sofia ต้องการอนุมัติการกระทำบนเบราว์เซอร์ก่อนดำเนินการค่ะ";
}

export function approvalApprovedNotice(): string {
  return "อนุมัติแล้วค่ะ / Approved. Sofia will continue the exact browser action.";
}

export function approvalDeniedNotice(): string {
  return "ปฏิเสธแล้วค่ะ / Denied. Sofia will not perform that browser action.";
}

export function approvalReplayNotice(): string {
  return "This approval was already used. / คำขอนี้อนุมัติไปแล้วค่ะ";
}

export function approvalRejectedNotice(): string {
  return "This approval cannot be accepted. / ไม่สามารถใช้คำขอนุมัตินี้ได้ค่ะ";
}

export function resumeNeedsCheckNotice(jobId: string): string {
  return "งานนี้ยังยืนยันผลไม่ได้ค่ะ / This job still needs a page check.\nJob ID: " + jobId + "\nส่ง /resume " + jobId + " อีกครั้งหลังตรวจหน้า หรือ /cancel " + jobId + "\nSend /resume " + jobId + " after checking the page, or /cancel " + jobId + " to stop.";
}

export const MODEL_OUTPUT_EXHAUSTED_TH =
  "The model stopped before producing a usable answer. Please try again. / โมเดลหยุดก่อนสร้างคำตอบที่ใช้ได้ กรุณาลองอีกครั้งค่ะ";

export const POLICY_BLOCKED_TH =
  "Sofia could not complete that action because a security policy blocked the destination. Public websites stay available unless an operator set SOFIA_BROWSER_ALLOWED_HOSTS; localhost, private networks, and metadata addresses remain blocked. / โซเฟียทำงานนั้นไม่สำเร็จ เพราะนโยบายความปลอดภัยบล็อกปลายทาง เว็บไซต์สาธารณะยังเปิดได้ เว้นแต่ผู้ดูแลตั้ง SOFIA_BROWSER_ALLOWED_HOSTS ส่วน localhost เครือข่ายส่วนตัว และที่อยู่ metadata ยังถูกบล็อกค่ะ";

export const OWNER_BUDGET_EXHAUSTED_TH =
  "Sofia stopped because the owner-configured token or cost budget was reached. / โซเฟียหยุดทำงาน เพราะถึงงบโทเค็นหรือค่าใช้จ่ายที่เจ้าของตั้งไว้ค่ะ";

export function memoryDisabledNotice(): string {
  return "Memory is disabled on this server. / ระบบความจำถูกปิดอยู่ค่ะ";
}

export function memoryClearedConversationNotice(): string {
  return "Cleared this conversation history. / ลบบทสนทนานี้แล้วค่ะ";
}

export function memoryClearedAllNotice(): string {
  return "Cleared this conversation and saved facts. / ลบบทสนทนาและความจำทั้งหมดแล้วค่ะ";
}

export function memoryNoMatchNotice(): string {
  return "No matching saved fact. / ไม่พบความจำที่ตรงกันค่ะ";
}

export function memoryForgotNotice(count: number): string {
  return "Forgot " + count + " matching fact(s). / ลบความจำที่ตรงกันแล้วค่ะ";
}

export function memorySaveFailedNotice(): string {
  return "I could not save that memory. / บันทึกความจำนั้นไม่ได้ค่ะ";
}

export function memoryRememberedNotice(facts: string): string {
  return "Remembered: " + facts + " / จำไว้แล้วค่ะ";
}

export function fallbackFactsIntroThai(): string {
  return "จากหน้าที่เปิดและข้อมูลที่อ่านได้ค่ะ:";
}

export function fallbackChangedFilesThai(files: string): string {
  return "ทำงานเสร็จแล้วค่ะ และแก้ไฟล์: " + files;
}

export function fallbackNoClearAnswerThai(tools: string): string {
  return "ทำงานตามที่ขอแล้วค่ะ แต่ยังไม่พบข้อมูลที่ตอบคำถามได้ชัดเจน สิ่งที่ทำ: " + tools;
}

export function fallbackNoContentThai(): string {
  return "ทำงานตามที่ขอแล้วค่ะ แต่ไม่พบเนื้อหาเพิ่มเติมให้สรุป";
}

export const VISION_UNAVAILABLE_TH =
  "อ่านภาพไม่ได้ค่ะ เพราะโมเดลปัจจุบันไม่รองรับการมองภาพ / Image reading needs a vision-capable SOFIA_VISION_MODEL. I cannot see the attached image with the current model.";

export function ownerReplyReceivedNotice(): string {
  return "ได้รับคำตอบแล้วค่ะ / Reply received. Sofia will continue.";
}

export function vaultEmptyNotice(): string {
  return "No saved site logins. / ยังไม่มีรหัสที่บันทึกไว้ค่ะ";
}

export function vaultRemovedNotice(): string {
  return "Saved login removed. / ลบรหัสแล้วค่ะ";
}

export function voiceProgressNoticeThai(): string {
  return "โซเฟียกำลังทำงานให้อยู่ค่ะ รายละเอียดจะส่งในแชท";
}

export function voiceJoinNoticeThai(): string {
  return "โซเฟียเข้าห้องเสียงแล้วค่ะ พูดมาได้เลย";
}

export function voiceLeaveNoticeThai(): string {
  return "โซเฟียออกจากห้องเสียงแล้วค่ะ";
}

export function discordUserNotAllowedThai(): string {
  return "บัญชีนี้ยังใช้โซเฟียไม่ได้ค่ะ";
}

export function discordChannelNotAllowedThai(): string {
  return "ห้องนี้ยังไม่อยู่ในรายการที่อนุญาตค่ะ";
}

export function voiceNeedGuildThai(): string {
  return "เข้าห้องเสียงในเซิร์ฟเวอร์ก่อน แล้วค่อยเรียกโซเฟียค่ะ";
}

export function voiceNeedChannelThai(): string {
  return "เข้าห้องเสียงก่อน แล้วใช้ /join ค่ะ";
}

export function voiceJoinFailedThai(reason?: string): string {
  const detail = reason?.trim();
  return detail
    ? "โซเฟียเข้าห้องเสียงไม่ได้ค่ะ: " + detail
    : "โซเฟียเข้าห้องเสียงไม่ได้ค่ะ ตรวจสิทธิ์ Connect/Speak และการเชื่อม Gateway";
}

export function voiceJoinFailureReasonThai(reason: string): string {
  if (reason === "missing_guild") return "ไม่พบเซิร์ฟเวอร์ของคำสั่งนี้";
  if (reason === "user_not_in_voice") return "ยังไม่ได้อยู่ในห้องเสียง";
  if (reason === "missing_connect") return "ไม่มีสิทธิ์ Connect หรือ Speak";
  if (reason === "voice_library") return "ไลบรารีเสียงยังไม่พร้อม";
  if (reason === "timeout") return "เชื่อมห้องเสียงไม่ทันเวลา";
  return reason.slice(0, 120);
}

export function voiceNotInChannelThai(): string {
  return "โซเฟียยังไม่ได้อยู่ในห้องเสียงค่ะ";
}

export function scheduleEmptyNotice(): string {
  return "No schedules or monitors yet. / ยังไม่มีตารางงานหรือตัวเฝ้าดูค่ะ";
}

export function searchBlockedThai(sources: string): string {
  return "ไม่สามารถอ่านผลได้ค่ะ เพราะเว็บแสดงหน้าตรวจสอบบอทหรือแคปต์ชา และไม่ได้พยายามแก้หรือข้ามแคปต์ชา ลองแล้ว: " + sources;
}

/** Static Thai templates used by tests to prove male particles never ship. */
export function userFacingThaiTemplates(): string[] {
  return [
    jobAcceptedMessage("run-123"),
    restartCompletedNotice("job-1"),
    restartContinuingNotice("job-1"),
    restartReconcilingNotice("job-1"),
    restartRecoveredNotice("job-1", "failed"),
    restartRecoveredNoCheckpointNotice("job-1", "cancelled"),
    reconcilingPausedNotice("job-1"),
    approvalPromptThai(),
    approvalApprovedNotice(),
    approvalDeniedNotice(),
    approvalReplayNotice(),
    approvalRejectedNotice(),
    resumeNeedsCheckNotice("job-1"),
    MODEL_OUTPUT_EXHAUSTED_TH,
    POLICY_BLOCKED_TH,
    OWNER_BUDGET_EXHAUSTED_TH,
    memoryDisabledNotice(),
    memoryClearedConversationNotice(),
    memoryClearedAllNotice(),
    memoryNoMatchNotice(),
    memoryForgotNotice(1),
    memorySaveFailedNotice(),
    memoryRememberedNotice("preference"),
    fallbackFactsIntroThai(),
    fallbackChangedFilesThai("src/index.ts"),
    fallbackNoClearAnswerThai("browser.open"),
    fallbackNoContentThai(),
    searchBlockedThai("google"),
    VISION_UNAVAILABLE_TH,
    ownerReplyReceivedNotice(),
    vaultEmptyNotice(),
    vaultRemovedNotice(),
    voiceProgressNoticeThai(),
    voiceJoinNoticeThai(),
    voiceLeaveNoticeThai(),
    discordUserNotAllowedThai(),
    discordChannelNotAllowedThai(),
    voiceNeedGuildThai(),
    voiceNeedChannelThai(),
    voiceJoinFailedThai(),
    voiceNotInChannelThai(),
    scheduleEmptyNotice(),
    "กด Approve หรือ Deny หรือพิมพ์ approve job-1 หรือ deny job-1",
    "หมดเวลาใน 5 นาที หากไม่มีการตอบกลับ / Expires in 5 minute(s) with no response.",
    "Saved facts / ความจำระยะยาว:",
    "Recent conversation / บทสนทนาล่าสุด:",
  ];
}
