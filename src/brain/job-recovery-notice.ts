import {
  restartCompletedNotice,
  restartContinuingNotice,
  restartReconcilingNotice,
  restartRecoveredNoCheckpointNotice,
  restartRecoveredNotice,
} from "../persona/i18n.js";
import type { JobRecord } from "./job-runtime.js";

export function restartRecoveryNotice(job: JobRecord): string | undefined {
  if (job.status === "completed") {
    return restartCompletedNotice(job.id);
  }
  if ((job.autoResumeAttempts ?? 0) > 0 && (job.status === "running" || job.status === "queued")) {
    return restartContinuingNotice(job.id);
  }
  if (job.status === "reconciling") {
    return restartReconcilingNotice(job.id);
  }
  if (job.snapshot) {
    return restartRecoveredNotice(job.id, job.status);
  }
  if (job.status === "failed" || job.status === "cancelled") {
    return restartRecoveredNoCheckpointNotice(job.id, job.status);
  }
  return undefined;
}
