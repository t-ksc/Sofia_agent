import type { AutonomousCycleResult } from "./autonomous-development-coordinator.js";

export interface AutonomousCycleExecutor {
  runOnce(signal?: AbortSignal): Promise<AutonomousCycleResult>;
}

export interface ContinuousCycleRunnerOptions {
  /** Pause between completed cycles; zero allows immediate next-cycle execution. */
  pauseMs?: number;
  /** Observe cycle outcomes without interrupting the runner if the observer throws. */
  onCycle?: (result: AutonomousCycleResult) => void | Promise<void>;
}

/**
 * Keeps Sofia's autonomous development coordinator active until the host aborts it.
 * The host owns process lifecycle and supplies an AbortSignal for graceful shutdown.
 */
export class ContinuousAutonomousCycleRunner {
  private running = false;

  constructor(
    private readonly executor: AutonomousCycleExecutor,
    private readonly options: ContinuousCycleRunnerOptions = {},
  ) {}

  async run(signal: AbortSignal): Promise<void> {
    if (this.running) throw new Error("Continuous autonomous cycle runner is already active.");
    this.running = true;
    const pauseMs = this.options.pauseMs ?? 0;
    if (!Number.isFinite(pauseMs) || pauseMs < 0) {
      this.running = false;
      throw new Error("pauseMs must be a finite non-negative number.");
    }

    try {
      while (!signal.aborted) {
        const result = await this.executor.runOnce(signal);
        try {
          await this.options.onCycle?.(result);
        } catch {
          // Reporting failures must not terminate autonomous execution.
        }
        if (signal.aborted) break;
        if (pauseMs > 0) await this.wait(pauseMs, signal);
      }
    } finally {
      this.running = false;
    }
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(finish, ms);
      const onAbort = () => finish();
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve();
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
