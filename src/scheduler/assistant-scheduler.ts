import { randomUUID } from "node:crypto";
import { nextCronOccurrence } from "../brain/cron-scheduler.js";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import { logSofia } from "../brain/runtime-log.js";
import { optionalPositiveIntEnv } from "../brain/inference-limits.js";
import { monitorCheckPrompt, type ParsedMonitor } from "./parse-monitor.js";
import type { ParsedSchedule } from "./parse-schedule.js";
import { readMonitorObservation, shouldNotifyMonitor } from "./evaluate-monitor.js";
import {
  FileAssistantStore,
  type AssistantDestination,
  type AssistantExecution,
  type AssistantMonitor,
  type AssistantSchedule,
  type AssistantStore,
} from "./store.js";
import { resolveScheduleTimeZone } from "./time.js";

export const DEFAULT_CATCH_UP_WINDOW_MS = 6 * 60 * 60_000;
export const DEFAULT_JOB_SAFETY_CEILING_MS = 24 * 60 * 60_000;

export interface AssistantDelivery {
  send(destination: AssistantDestination, text: string): Promise<void>;
}

export interface AssistantSchedulerOptions {
  store?: AssistantStore;
  now?: () => Date;
  delivery?: AssistantDelivery;
  catchUpWindowMs?: number;
  jobSafetyCeilingMs?: number;
  pollIntervalMs?: number;
  progressEverySteps?: number;
}

export interface AssistantSchedulerStatus {
  running: boolean;
  schedules: number;
  monitors: number;
  active: number;
  lastTickAt?: string;
}

function jobSummary(job: JobRecord): string {
  return job.result?.summary?.trim() || job.error?.trim() || ("Sofia job " + job.status + ".");
}

function progressFingerprint(job: JobRecord): string {
  const snapshot = job.snapshot;
  return [
    job.status,
    snapshot?.completedStepIds?.join(",") ?? "",
    String(snapshot?.observations?.length ?? 0),
    String(snapshot?.recoveryRounds ?? 0),
  ].join("|");
}

export class AssistantScheduler {
  private readonly store: AssistantStore;
  private readonly now: () => Date;
  private readonly delivery?: AssistantDelivery;
  private readonly catchUpWindowMs: number;
  private readonly jobSafetyCeilingMs: number;
  private readonly pollIntervalMs: number;
  private readonly progressEverySteps: number;
  private ticking = false;
  private running = false;
  private lastTickAt?: string;
  private readonly active = new Map<string, AbortController>();

  constructor(private readonly runtime: JobRuntime, options: AssistantSchedulerOptions = {}) {
    this.store = options.store ?? new FileAssistantStore();
    this.now = options.now ?? (() => new Date());
    this.delivery = options.delivery;
    this.catchUpWindowMs = options.catchUpWindowMs
      ?? optionalPositiveIntEnv("SOFIA_SCHEDULE_CATCH_UP_WINDOW_MS")
      ?? DEFAULT_CATCH_UP_WINDOW_MS;
    this.jobSafetyCeilingMs = options.jobSafetyCeilingMs
      ?? optionalPositiveIntEnv("SOFIA_JOB_SAFETY_CEILING_MS")
      ?? DEFAULT_JOB_SAFETY_CEILING_MS;
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1_000);
    this.progressEverySteps = Math.max(1, options.progressEverySteps ?? 3);
  }

  status(): AssistantSchedulerStatus {
    return {
      running: this.running,
      schedules: 0,
      monitors: 0,
      active: this.active.size,
      ...(this.lastTickAt ? { lastTickAt: this.lastTickAt } : {}),
    };
  }

  async snapshotStatus(): Promise<AssistantSchedulerStatus> {
    const counts = await this.store.transact((state) => ({
      schedules: state.schedules.filter((item) => item.status === "enabled").length,
      monitors: state.monitors.filter((item) => item.status === "enabled").length,
    }));
    return { ...this.status(), ...counts };
  }

  markRunning(running: boolean): void {
    this.running = running;
  }

  async createSchedule(parsed: ParsedSchedule, destination: AssistantDestination, name?: string): Promise<AssistantSchedule> {
    const now = this.now();
    const nextRunAt = parsed.kind === "cron"
      ? nextCronOccurrence(parsed.cron!, parsed.timeZone, now).toISOString()
      : parsed.runAt!;
    const schedule: AssistantSchedule = {
      id: randomUUID(),
      name: (name ?? parsed.task).slice(0, 200),
      task: parsed.task,
      kind: parsed.kind,
      ...(parsed.cron ? { cron: parsed.cron } : {}),
      ...(parsed.runAt ? { runAt: parsed.runAt } : {}),
      timeZone: parsed.timeZone,
      status: "enabled",
      destination,
      catchUpWindowMs: this.catchUpWindowMs,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      nextRunAt,
    };
    return this.store.transact((state) => {
      state.schedules.push(schedule);
      return { ...schedule };
    });
  }

  async createMonitor(parsed: ParsedMonitor, destination: AssistantDestination, name?: string): Promise<AssistantMonitor> {
    const now = this.now();
    const timeZone = resolveScheduleTimeZone();
    const monitor: AssistantMonitor = {
      id: randomUUID(),
      name: (name ?? parsed.summary).slice(0, 200),
      kind: parsed.kind,
      task: parsed.task,
      subject: parsed.subject,
      condition: parsed.condition,
      ...(parsed.threshold !== undefined ? { threshold: parsed.threshold } : {}),
      ...(parsed.comparator ? { comparator: parsed.comparator } : {}),
      intervalCron: parsed.intervalCron,
      timeZone,
      status: "enabled",
      destination,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      nextRunAt: nextCronOccurrence(parsed.intervalCron, timeZone, now).toISOString(),
    };
    return this.store.transact((state) => {
      state.monitors.push(monitor);
      return { ...monitor };
    });
  }

  async list(ownerKeyId: string): Promise<{ schedules: AssistantSchedule[]; monitors: AssistantMonitor[] }> {
    return this.store.transact((state) => ({
      schedules: state.schedules.filter((item) => item.destination.ownerKeyId === ownerKeyId).map((item) => ({ ...item })),
      monitors: state.monitors.filter((item) => item.destination.ownerKeyId === ownerKeyId).map((item) => ({ ...item })),
    }));
  }

  async setStatus(id: string, ownerKeyId: string, status: AssistantSchedule["status"]): Promise<AssistantSchedule | AssistantMonitor | undefined> {
    return this.store.transact((state) => {
      const schedule = state.schedules.find((item) => item.id === id && item.destination.ownerKeyId === ownerKeyId);
      if (schedule) {
        schedule.status = status;
        schedule.updatedAt = this.now().toISOString();
        if (status === "enabled") {
          schedule.nextRunAt = schedule.kind === "cron" && schedule.cron
            ? nextCronOccurrence(schedule.cron, schedule.timeZone, this.now()).toISOString()
            : schedule.nextRunAt;
        }
        return { ...schedule };
      }
      const monitor = state.monitors.find((item) => item.id === id && item.destination.ownerKeyId === ownerKeyId);
      if (!monitor) return undefined;
      monitor.status = status;
      monitor.updatedAt = this.now().toISOString();
      if (status === "enabled") {
        monitor.nextRunAt = nextCronOccurrence(monitor.intervalCron, monitor.timeZone, this.now()).toISOString();
      }
      return { ...monitor };
    });
  }

  async remove(id: string, ownerKeyId: string): Promise<boolean> {
    const removed = await this.store.transact((state) => {
      const before = state.schedules.length + state.monitors.length;
      state.schedules = state.schedules.filter((item) => !(item.id === id && item.destination.ownerKeyId === ownerKeyId));
      state.monitors = state.monitors.filter((item) => !(item.id === id && item.destination.ownerKeyId === ownerKeyId));
      return state.schedules.length + state.monitors.length < before;
    });
    this.active.get(id)?.abort(new Error("Schedule cancelled"));
    return removed;
  }

  async recover(): Promise<{ resumed: number; caughtUp: number }> {
    const pending = await this.store.transact((state) =>
      state.history.filter((item) => item.status === "claimed" || item.status === "running").map((item) => ({ ...item })),
    );
    let resumed = 0;
    for (const execution of pending) {
      if (execution.jobId) {
        const job = await this.runtime.get(execution.jobId);
        if (job && (job.status === "queued" || job.status === "running")) {
          if (!this.active.has(execution.itemId)) {
            const controller = new AbortController();
            this.active.set(execution.itemId, controller);
            void this.finishExecution(execution, job.task, controller, true);
            resumed += 1;
          }
          continue;
        }
        if (job && (job.status === "failed" || job.status === "reconciling") && job.snapshot) {
          try {
            await this.runtime.resume(job.id);
            if (!this.active.has(execution.itemId)) {
              const controller = new AbortController();
              this.active.set(execution.itemId, controller);
              void this.finishExecution(execution, job.task, controller, true);
              resumed += 1;
            }
            continue;
          } catch {
            // Fall through and mark the execution from the latest job state.
          }
        }
      }
      await this.store.transact((state) => {
        const current = state.history.find((item) => item.id === execution.id);
        if (!current || (current.status !== "claimed" && current.status !== "running")) return;
        current.status = "failed";
        current.finishedAt = this.now().toISOString();
        current.error = "Scheduled execution was interrupted and could not be resumed.";
      });
    }
    const before = await this.store.transact((state) => state.history.length);
    await this.tick();
    const after = await this.store.transact((state) => state.history.length);
    return { resumed, caughtUp: Math.max(0, after - before) };
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    this.lastTickAt = this.now().toISOString();
    try {
      await this.claimDue("schedule");
      await this.claimDue("monitor");
    } finally {
      this.ticking = false;
    }
  }

  private async claimDue(itemType: "schedule" | "monitor"): Promise<void> {
    while (this.active.size < 4) {
      const claim = await this.store.transact((state) => {
        const now = this.now();
        if (itemType === "schedule") {
          const due = state.schedules
            .filter((item) => item.status === "enabled" && Date.parse(item.nextRunAt) <= now.getTime())
            .filter((item) => !state.history.some((entry) => entry.itemId === item.id && (entry.status === "claimed" || entry.status === "running")))
            .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))[0];
          if (!due) return undefined;
          return this.claimSchedule(state, due, now);
        }
        const due = state.monitors
          .filter((item) => item.status === "enabled" && Date.parse(item.nextRunAt) <= now.getTime())
          .filter((item) => !state.history.some((entry) => entry.itemId === item.id && (entry.status === "claimed" || entry.status === "running")))
          .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt))[0];
        if (!due) return undefined;
        return this.claimMonitor(state, due, now);
      });
      if (!claim) break;
      if (claim.skipped) continue;
      const controller = new AbortController();
      this.active.set(claim.itemId, controller);
      void this.dispatch(claim, controller);
    }
  }

  private claimSchedule(state: { schedules: AssistantSchedule[]; history: AssistantExecution[] }, due: AssistantSchedule, now: Date) {
    const scheduledFor = due.nextRunAt;
    const lateByMs = now.getTime() - Date.parse(scheduledFor);
    const missed = lateByMs >= 60_000;
    if (due.kind === "cron" && due.cron) {
      due.nextRunAt = nextCronOccurrence(due.cron, due.timeZone, missed ? now : new Date(scheduledFor)).toISOString();
    } else {
      due.status = "disabled";
    }
    due.updatedAt = now.toISOString();
    if (missed && lateByMs > due.catchUpWindowMs) {
      state.history.push({
        id: randomUUID(), itemId: due.id, itemType: "schedule", scheduledFor,
        startedAt: now.toISOString(), finishedAt: now.toISOString(), status: "skipped",
        error: "Missed occurrence skipped because it fell outside the catch-up window.",
      });
      return { skipped: true as const, itemId: due.id };
    }
    const execution: AssistantExecution = {
      id: randomUUID(), itemId: due.id, itemType: "schedule", scheduledFor,
      startedAt: now.toISOString(), status: "claimed",
    };
    state.history.push(execution);
    return {
      skipped: false as const,
      itemId: due.id,
      itemType: "schedule" as const,
      executionId: execution.id,
      task: due.task,
      destination: { ...due.destination },
      catchUp: missed,
    };
  }

  private claimMonitor(state: { monitors: AssistantMonitor[]; history: AssistantExecution[] }, due: AssistantMonitor, now: Date) {
    const scheduledFor = due.nextRunAt;
    due.nextRunAt = nextCronOccurrence(due.intervalCron, due.timeZone, now).toISOString();
    due.updatedAt = now.toISOString();
    const execution: AssistantExecution = {
      id: randomUUID(), itemId: due.id, itemType: "monitor", scheduledFor,
      startedAt: now.toISOString(), status: "claimed",
    };
    state.history.push(execution);
    return {
      skipped: false as const,
      itemId: due.id,
      itemType: "monitor" as const,
      executionId: execution.id,
      task: monitorCheckPrompt({
        kind: due.kind, task: due.task, subject: due.subject, condition: due.condition,
        intervalCron: due.intervalCron, summary: due.name,
        ...(due.threshold !== undefined ? { threshold: due.threshold } : {}),
        ...(due.comparator ? { comparator: due.comparator } : {}),
      }),
      destination: { ...due.destination },
      catchUp: false,
    };
  }

  private async dispatch(
    claim: {
      itemId: string;
      itemType: "schedule" | "monitor";
      executionId: string;
      task: string;
      destination: AssistantDestination;
      catchUp: boolean;
    },
    controller: AbortController,
  ): Promise<void> {
    try {
      if (claim.itemType === "schedule") {
        await this.delivery?.send(
          claim.destination,
          (claim.catchUp ? "Catch-up: starting missed schedule. " : "Starting scheduled task. ") + claim.task,
        ).catch(() => undefined);
      }
      const job = await this.runtime.submit({
        task: claim.task,
        ownerKeyId: claim.destination.ownerKeyId,
        notificationChannelId: claim.destination.channelId,
        ...(claim.destination.sessionKey ? { sessionKey: claim.destination.sessionKey, sessionTask: claim.task } : {}),
      });
      await this.store.transact((state) => {
        const execution = state.history.find((item) => item.id === claim.executionId);
        if (execution) {
          execution.status = "running";
          execution.jobId = job.id;
        }
        const schedule = state.schedules.find((item) => item.id === claim.itemId);
        if (schedule) schedule.lastJobId = job.id;
        const monitor = state.monitors.find((item) => item.id === claim.itemId);
        if (monitor) monitor.lastJobId = job.id;
      });
      await this.finishExecution({
        id: claim.executionId, itemId: claim.itemId, itemType: claim.itemType,
        scheduledFor: this.now().toISOString(), startedAt: this.now().toISOString(),
        status: "running", jobId: job.id,
      }, claim.task, controller, false);
    } catch (error) {
      await this.complete(claim.executionId, claim.itemId, "failed", error instanceof Error ? error.message : String(error));
      this.active.delete(claim.itemId);
    }
  }

  private async finishExecution(
    execution: AssistantExecution,
    task: string,
    controller: AbortController,
    recovered: boolean,
  ): Promise<void> {
    const jobId = execution.jobId;
    if (!jobId) {
      this.active.delete(execution.itemId);
      return;
    }
    const destination = await this.store.transact((state) => {
      const schedule = state.schedules.find((item) => item.id === execution.itemId);
      if (schedule) return { ...schedule.destination };
      const monitor = state.monitors.find((item) => item.id === execution.itemId);
      return monitor ? { ...monitor.destination } : undefined;
    });
    const started = this.now().getTime();
    let lastFingerprint = "";
    let lastProgressSteps = 0;
    let job: JobRecord | undefined;
    try {
      while (!controller.signal.aborted) {
        job = await this.runtime.get(jobId);
        if (!job) throw new Error("Scheduled job disappeared");
        const fingerprint = progressFingerprint(job);
        const steps = job.snapshot?.completedStepIds?.length ?? 0;
        if (execution.itemType === "schedule" && destination && fingerprint !== lastFingerprint && steps >= lastProgressSteps + this.progressEverySteps) {
          lastProgressSteps = steps;
          await this.delivery?.send(destination, "Scheduled task progress: " + steps + " steps completed.").catch(() => undefined);
        }
        lastFingerprint = fingerprint;
        if (job.status === "completed" || job.status === "failed" || job.status === "cancelled" || job.status === "reconciling") break;
        if (this.now().getTime() - started > this.jobSafetyCeilingMs) {
          throw new Error("Scheduled job exceeded the safety ceiling");
        }
        await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      }
      if (!job) throw new Error("Scheduled job disappeared");
      if (execution.itemType === "monitor" && destination) {
        await this.deliverMonitor(execution.itemId, job, destination);
      } else if (destination) {
        const prefix = recovered ? "Scheduled task recovered after restart.\n" : "Scheduled task " + job.status + ".\n";
        await this.delivery?.send(destination, prefix + jobSummary(job)).catch(() => undefined);
      }
      await this.complete(execution.id, execution.itemId, job.status === "completed" ? "completed" : job.status === "cancelled" ? "cancelled" : "failed", job.error);
    } catch (error) {
      await this.complete(execution.id, execution.itemId, controller.signal.aborted ? "cancelled" : "failed", error instanceof Error ? error.message : String(error));
    } finally {
      this.active.delete(execution.itemId);
    }
    void task;
  }

  private async deliverMonitor(monitorId: string, job: JobRecord, destination: AssistantDestination): Promise<void> {
    const monitor = await this.store.transact((state) => {
      const found = state.monitors.find((item) => item.id === monitorId);
      return found ? { ...found } : undefined;
    });
    if (!monitor) return;
    const observation = readMonitorObservation(monitor, jobSummary(job));
    const notify = shouldNotifyMonitor(monitor, observation, monitor);
    await this.store.transact((state) => {
      const current = state.monitors.find((item) => item.id === monitorId);
      if (!current) return;
      current.lastHash = observation.hash;
      current.lastConditionMet = observation.conditionMet;
      current.lastObservation = observation.observation.slice(0, 500);
      current.lastRunAt = this.now().toISOString();
      if (notify) current.lastNotifiedHash = observation.hash;
    });
    if (notify) {
      await this.delivery?.send(
        destination,
        "Monitor alert: " + monitor.condition + "\n" + observation.observation,
      ).catch(() => undefined);
    }
  }

  private async complete(
    executionId: string,
    itemId: string,
    status: AssistantExecution["status"],
    error?: string,
  ): Promise<void> {
    await this.store.transact((state) => {
      const execution = state.history.find((item) => item.id === executionId);
      if (execution && (execution.status === "claimed" || execution.status === "running")) {
        execution.status = status;
        execution.finishedAt = this.now().toISOString();
        if (error) execution.error = error;
      }
      const schedule = state.schedules.find((item) => item.id === itemId);
      if (schedule) {
        schedule.lastRunAt = this.now().toISOString();
        schedule.updatedAt = schedule.lastRunAt;
      }
      const monitor = state.monitors.find((item) => item.id === itemId);
      if (monitor) {
        monitor.lastRunAt = this.now().toISOString();
        monitor.updatedAt = monitor.lastRunAt;
      }
    }).catch((storeError) => {
      logSofia("scheduler.persist_failed", { message: storeError instanceof Error ? storeError.message : String(storeError) });
    });
  }
}
