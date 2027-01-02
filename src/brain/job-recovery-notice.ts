import type { JobRecord } from "./job-runtime.js";

export function restartRecoveryNotice(job: JobRecord): string | undefined {
  if (job.status === "completed") {
    return "Sofia มีผลงานที่ยังไม่ได้ส่งของงาน " + job.id + " สถานะ: completed.\nSofia has an undelivered completion notice for job " + job.id + ". Status: completed.";
  }
  if ((job.autoResumeAttempts ?? 0) > 0 && (job.status === "running" || job.status === "queued")) {
    return "Sofia กำลังทำงานต่อจากจุดที่บันทึกไว้ / Sofia is continuing job " + job.id + " from its checkpoint.";
  }
  if (job.status === "reconciling") {
    return "งานนี้ยังยืนยันผลไม่ได้ / This job still needs a page check.\nJob ID: " + job.id + "\nส่ง /resume " + job.id + " หลังตรวจหน้า หรือ /cancel " + job.id + "\nSend /resume " + job.id + " after checking the page, or /cancel " + job.id + " to stop.";
  }
  if (job.snapshot) {
    return "Sofia กู้งาน " + job.id + " แล้ว สถานะ: " + job.status + ". ใช้ /resume job_id:" + job.id + " เพื่อทำต่อจากจุดที่บันทึกไว้.\nSofia recovered job " + job.id + ". Status: " + job.status + ". Use /resume job_id:" + job.id + " to continue from its checkpoint.";
  }
  if (job.status === "failed" || job.status === "cancelled") {
    return "Sofia กู้งาน " + job.id + " แล้ว สถานะ: " + job.status + ". ไม่มีจุดบันทึกให้ทำต่อ.\nSofia recovered job " + job.id + ". Status: " + job.status + ". No resumable checkpoint is available.";
  }
  return undefined;
}
