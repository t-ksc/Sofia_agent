import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";

export interface JobWatchdogOptions {
  stuckMs?: number;
  now?: () => number;
}

export interface JobWatchdogStatus {
  lastSweepAt?: string;
  recovered: number;
  stuck: number;
}

function progressKey(job: JobRecord): string {
  return [
    job.snapshot?.completedStepIds?.join(",") ?? "",
    String(job.snapshot?.observations?.length ?? 0),
    String(job.snapshot?.recoveryRounds ?? 0),
    job.status,
  ].join("|");
}

export class JobWatchdog {
  private readonly stuckMs: number;
  private readonly now: () => number;
  private readonly seen = new Map<string, { key: string; at: number }>();
  private lastSweepAt?: string;
  private recovered = 0;
  private stuck = 0;

  constructor(private readonly runtime: JobRuntime, options: JobWatchdogOptions = {}) {
    this.stuckMs = Math.max(1_000, options.stuckMs ?? 15 * 60_000);
    this.now = options.now ?? (() => Date.now());
  }

  status(): JobWatchdogStatus {
    return {
      recovered: this.recovered,
      stuck: this.stuck,
      ...(this.lastSweepAt ? { lastSweepAt: this.lastSweepAt } : {}),
    };
  }

  async sweep(): Promise<{ recovered: number; stuck: number }> {
    const now = this.now();
    this.lastSweepAt = new Date(now).toISOString();
    const jobs = await this.runtime.list();
    let recovered = 0;
    let stuck = 0;
    for (const job of jobs) {
      if (job.status !== "running" && job.status !== "queued") {
        this.seen.delete(job.id);
        continue;
      }
      const key = progressKey(job);
      const previous = this.seen.get(job.id);
      if (!previous || previous.key !== key) {
        this.seen.set(job.id, { key, at: now });
        continue;
      }
      const heartbeatAt = Date.parse(job.heartbeatAt ?? job.updatedAt);
      const heartbeatStale = !Number.isFinite(heartbeatAt) || now - heartbeatAt >= this.stuckMs;
      if (now - previous.at < this.stuckMs && !heartbeatStale) continue;
      stuck += 1;
      this.stuck += 1;
      try {
        await this.runtime.recoverInterruptedJobs?.();
        const latest = await this.runtime.get(job.id);
        if (latest && (latest.status === "failed" || latest.status === "reconciling") && latest.snapshot) {
          await this.runtime.resume(latest.id);
          recovered += 1;
          this.recovered += 1;
        }
      } catch {
        // Leave the job for the next sweep or operator /resume.
      }
      this.seen.set(job.id, { key, at: now });
    }
    return { recovered, stuck };
  }
}
