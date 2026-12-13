import type { AutonomousCycleResult, AutonomousDevelopmentCoordinator } from "./autonomous-development-coordinator.js";

export interface AutonomousDevelopmentServiceOptions {
  /** Interval between cycle starts. Must be between 1 minute and 24 hours. */
  intervalMs: number;
  /** Consecutive failed cycles before the service pauses itself. */
  maxConsecutiveFailures?: number;
  /** Disabled services never invoke the coordinator. */
  enabled: boolean;
  onCycle?: (result: AutonomousCycleResult) => void | Promise<void>;
  onError?: (error: unknown) => void | Promise<void>;
}
export interface AutonomousDevelopmentServiceStatus {
  enabled: boolean;
  running: boolean;
  stopped: boolean;
  consecutiveFailures: number;
  lastCycleAt?: string;
  lastResult?: AutonomousCycleResult;
  pauseReason?: string;
}

/**
 * Lifecycle wrapper for the self-development coordinator.
 * It guarantees one cycle at a time per process, supports graceful cancellation,
 * and pauses after repeated execution errors instead of creating an endless retry storm.
 * A shared durable lease is still required when multiple service replicas are deployed.
 */
export class AutonomousDevelopmentService {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private controller: AbortController | undefined;
  private running = false;
  private stopped = false;
  private consecutiveFailures = 0;
  private lastCycleAt?: string;
  private lastResult?: AutonomousCycleResult;
  private pauseReason?: string;
  private readonly maxConsecutiveFailures: number;

  constructor(
    private readonly coordinator: AutonomousDevelopmentCoordinator,
    private readonly options: AutonomousDevelopmentServiceOptions,
  ) {
    if (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 60_000 || options.intervalMs > 86_400_000) {
      throw new Error("Autonomous development intervalMs must be between 60000 and 86400000.");
    }
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
    if (!Number.isSafeInteger(this.maxConsecutiveFailures) || this.maxConsecutiveFailures < 1 || this.maxConsecutiveFailures > 20) {
      throw new Error("maxConsecutiveFailures must be an integer between 1 and 20.");
    }
  }

  status(): AutonomousDevelopmentServiceStatus {
    return {
      enabled: this.options.enabled,
      running: this.running,
      stopped: this.stopped,
      consecutiveFailures: this.consecutiveFailures,
      ...(this.lastCycleAt ? { lastCycleAt: this.lastCycleAt } : {}),
      ...(this.lastResult ? { lastResult: this.lastResult } : {}),
      ...(this.pauseReason ? { pauseReason: this.pauseReason } : {}),
    };
  }

  start(): void {
    if (!this.options.enabled || this.stopped || this.timer || this.running || this.pauseReason) return;
    void this.executeCycle();
  }

  async stop(reason = "Service shutdown"): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort(new Error(reason));
    // executeCycle catches coordinator failures; waiting here ensures no in-flight
    // callback continues past graceful shutdown.
    while (this.running) await new Promise<void>(resolve => setTimeout(resolve, 10));
  }

  private scheduleNext(): void {
    if (this.stopped || this.pauseReason || !this.options.enabled) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.executeCycle();
    }, this.options.intervalMs);
    this.timer.unref?.();
  }

  private async executeCycle(): Promise<void> {
    if (this.running || this.stopped || !this.options.enabled || this.pauseReason) return;
    this.running = true;
    this.controller = new AbortController();
    this.lastCycleAt = new Date().toISOString();
    try {
      const result = await this.coordinator.runOnce(this.controller.signal);
      this.lastResult = result;
      if (result.status === "failed") {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
          this.pauseReason = "Paused after " + this.consecutiveFailures + " consecutive failed cycles.";
        }
      } else if (result.status === "completed") {
        this.consecutiveFailures = 0;
      }
      await this.options.onCycle?.(result);
    } catch (error) {
      this.consecutiveFailures += 1;
      // Observability callbacks must not escape the lifecycle loop and create an unhandled rejection.\n      try {\n        await this.options.onError?.(error);\n      } catch {\n        // Preserve the original cycle failure; callback failures are intentionally isolated.\n      }
      if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
        this.pauseReason = "Paused after " + this.consecutiveFailures + " consecutive service errors.";
      }
    } finally {
      this.controller = undefined;
      this.running = false;
      this.scheduleNext();
    }
  }
}
