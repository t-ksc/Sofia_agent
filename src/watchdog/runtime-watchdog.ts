import { optionalPositiveIntEnv } from "../brain/inference-limits.js";
import type { JobRuntime } from "../brain/job-runtime.js";
import { logSofia } from "../brain/runtime-log.js";
import { browserRegistryStatus, recycleBrowserSessions } from "../browser/session-registry.js";
import { getAssistantScheduler } from "../scheduler/runtime.js";
import { EventLoopWatchdog } from "./event-loop.js";
import { JobWatchdog } from "./jobs.js";

export interface GatewayStatus {
  configured: boolean;
  connected: boolean;
  reconnects: number;
  lastReadyAt?: string;
  lastDisconnectAt?: string;
}

export interface RuntimeWatchdogOptions {
  jobRuntime?: JobRuntime;
  gatewayStatus?: () => GatewayStatus;
  eventLoop?: EventLoopWatchdog;
  jobWatchdog?: JobWatchdog;
  browserRecycleMs?: number;
  browserMaxRssBytes?: number;
  sweepIntervalMs?: number;
}

export interface RuntimeHealthSnapshot {
  ok: boolean;
  scheduler: {
    running: boolean;
    schedules: number;
    monitors: number;
    active: number;
    lastTickAt?: string;
  };
  gateway: GatewayStatus;
  browser: ReturnType<typeof browserRegistryStatus>;
  eventLoop: ReturnType<EventLoopWatchdog["status"]>;
  jobs: ReturnType<JobWatchdog["status"]>;
}

let active: RuntimeWatchdog | undefined;

export class RuntimeWatchdog {
  readonly eventLoop: EventLoopWatchdog;
  readonly jobs?: JobWatchdog;
  private readonly gatewayStatus: () => GatewayStatus;
  private readonly browserRecycleMs: number;
  private readonly browserMaxRssBytes: number;
  private readonly sweepIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: RuntimeWatchdogOptions = {}) {
    this.eventLoop = options.eventLoop ?? new EventLoopWatchdog({
      onStall: (lagMs) => logSofia("watchdog.event_loop_stall", { lagMs }),
    });
    this.jobs = options.jobWatchdog ?? (options.jobRuntime ? new JobWatchdog(options.jobRuntime, {
      stuckMs: optionalPositiveIntEnv("SOFIA_JOB_STUCK_MS") ?? 15 * 60_000,
    }) : undefined);
    this.gatewayStatus = options.gatewayStatus ?? (() => ({ configured: false, connected: false, reconnects: 0 }));
    this.browserRecycleMs = options.browserRecycleMs ?? optionalPositiveIntEnv("SOFIA_BROWSER_RECYCLE_MS") ?? 45 * 60_000;
    this.browserMaxRssBytes = options.browserMaxRssBytes ?? optionalPositiveIntEnv("SOFIA_BROWSER_MAX_RSS_BYTES") ?? 1_500_000_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 15_000;
  }

  start(): void {
    this.eventLoop.start();
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweep().catch((error) => {
        logSofia("watchdog.sweep_failed", { message: error instanceof Error ? error.message : String(error) });
      });
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.eventLoop.stop();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async sweep(): Promise<void> {
    await this.jobs?.sweep();
    await recycleBrowserSessions({
      maxAgeMs: this.browserRecycleMs,
      maxRssBytes: this.browserMaxRssBytes,
    });
  }

  async health(): Promise<RuntimeHealthSnapshot> {
    const scheduler = getAssistantScheduler();
    const schedulerStatus = scheduler
      ? await scheduler.snapshotStatus()
      : { running: false, schedules: 0, monitors: 0, active: 0 };
    const eventLoop = this.eventLoop.status();
    const gateway = this.gatewayStatus();
    return {
      ok: eventLoop.stallCount === 0 || eventLoop.lastLagMs < 30_000,
      scheduler: schedulerStatus,
      gateway,
      browser: browserRegistryStatus(),
      eventLoop,
      jobs: this.jobs?.status() ?? { recovered: 0, stuck: 0 },
    };
  }
}

export function setRuntimeWatchdog(watchdog: RuntimeWatchdog | undefined): void {
  active = watchdog;
}

export function getRuntimeWatchdog(): RuntimeWatchdog | undefined {
  return active;
}

export async function currentRuntimeHealth(): Promise<RuntimeHealthSnapshot> {
  if (active) return active.health();
  return {
    ok: true,
    scheduler: { running: false, schedules: 0, monitors: 0, active: 0 },
    gateway: { configured: false, connected: false, reconnects: 0 },
    browser: browserRegistryStatus(),
    eventLoop: { running: false, lastLagMs: 0, stallCount: 0 },
    jobs: { recovered: 0, stuck: 0 },
  };
}
