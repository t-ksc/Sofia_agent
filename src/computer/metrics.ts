import { logSofia } from "../brain/runtime-log.js";
import type { ComputerMetrics, ComputerSpeed } from "./types.js";

export class ComputerMetricsTracker {
  readonly startedAt = Date.now();
  steps = 0;
  modelCalls = 0;
  framesSent = 0;
  framesSkipped = 0;
  verifications = 0;
  unexpectedStates = 0;

  constructor(
    readonly taskId: string,
    readonly speed: ComputerSpeed,
  ) {}

  snapshot(): ComputerMetrics {
    return {
      taskId: this.taskId,
      steps: this.steps,
      modelCalls: this.modelCalls,
      wallTimeMs: Date.now() - this.startedAt,
      framesSent: this.framesSent,
      framesSkipped: this.framesSkipped,
      verifications: this.verifications,
      unexpectedStates: this.unexpectedStates,
      speed: this.speed,
    };
  }

  log(event = "computer.metrics"): ComputerMetrics {
    const metrics = this.snapshot();
    logSofia(event, { ...metrics });
    return metrics;
  }
}
