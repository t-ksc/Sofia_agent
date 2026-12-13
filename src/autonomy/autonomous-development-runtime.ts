import {
  AutonomousDevelopmentCoordinator,
  type AutonomousDevelopmentAdapters,
  type AutonomousDevelopmentPolicy,
  type AutonomousCycleResult,
} from "./autonomous-development-coordinator.js";
import {
  ContinuousAutonomousCycleRunner,
  type ContinuousCycleRunnerOptions,
} from "./continuous-autonomous-cycle-runner.js";

export interface AutonomousDevelopmentRuntimeOptions {
  adapters: AutonomousDevelopmentAdapters;
  policy: AutonomousDevelopmentPolicy;
  runner?: ContinuousCycleRunnerOptions;
}

/**
 * Host-owned lifecycle wrapper for Sofia's continuous repository development.
 * It is intentionally opt-in: the embedding application must provide concrete
 * repository adapters and start it explicitly. Shutdown is graceful via AbortSignal.
 */
export class AutonomousDevelopmentRuntime {
  private readonly coordinator: AutonomousDevelopmentCoordinator;
  private readonly runner: ContinuousAutonomousCycleRunner;
  private readonly policy: AutonomousDevelopmentPolicy;
  private controller?: AbortController;
  private completion?: Promise<void>;

  constructor(options: AutonomousDevelopmentRuntimeOptions) {
    this.policy = options.policy;
    this.coordinator = new AutonomousDevelopmentCoordinator(options.adapters, options.policy);
    this.runner = new ContinuousAutonomousCycleRunner(this.coordinator, {
      pauseMs: options.runner?.pauseMs ?? 1_000,
      ...options.runner,
    });
  }

  get active(): boolean {
    return this.controller !== undefined && !this.controller.signal.aborted;
  }

  start(): Promise<void> {
    if (this.completion) throw new Error("Autonomous development runtime is already started.");
    if (!this.policy.enabled) throw new Error("Autonomous development runtime is disabled by policy.");
    const controller = new AbortController();
    this.controller = controller;
    this.completion = this.runner.run(controller.signal).finally(() => {
      this.controller = undefined;
      this.completion = undefined;
    });
    return this.completion;
  }

  async stop(): Promise<void> {
    const controller = this.controller;
    const completion = this.completion;
    if (!controller || !completion) return;
    controller.abort(new Error("Autonomous development runtime stopped by host."));
    await completion;
  }

  async runOnce(signal?: AbortSignal): Promise<AutonomousCycleResult> {
    return this.coordinator.runOnce(signal);
  }
}
