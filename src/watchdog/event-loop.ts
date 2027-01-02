export interface EventLoopWatchdogOptions {
  intervalMs?: number;
  stallMs?: number;
  now?: () => number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onStall?: (lagMs: number) => void;
}

export interface EventLoopStatus {
  running: boolean;
  lastLagMs: number;
  stallCount: number;
  lastBeatAt?: string;
}

export class EventLoopWatchdog {
  private readonly intervalMs: number;
  private readonly stallMs: number;
  private readonly now: () => number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly onStall?: (lagMs: number) => void;
  private timer: ReturnType<typeof setInterval> | undefined;
  private expectedAt = 0;
  private lastLagMs = 0;
  private stallCount = 0;
  private lastBeatAt?: string;
  private running = false;

  constructor(options: EventLoopWatchdogOptions = {}) {
    this.intervalMs = Math.max(50, options.intervalMs ?? 1_000);
    this.stallMs = Math.max(this.intervalMs, options.stallMs ?? 5_000);
    this.now = options.now ?? (() => Date.now());
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;
    this.onStall = options.onStall;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.expectedAt = this.now() + this.intervalMs;
    this.timer = this.setIntervalFn(() => this.beat(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) this.clearIntervalFn(this.timer);
    this.timer = undefined;
  }

  beat(): void {
    const now = this.now();
    const lagMs = Math.max(0, now - this.expectedAt);
    this.lastLagMs = lagMs;
    this.lastBeatAt = new Date(now).toISOString();
    this.expectedAt = now + this.intervalMs;
    if (lagMs >= this.stallMs) {
      this.stallCount += 1;
      this.onStall?.(lagMs);
    }
  }

  status(): EventLoopStatus {
    return {
      running: this.running,
      lastLagMs: this.lastLagMs,
      stallCount: this.stallCount,
      ...(this.lastBeatAt ? { lastBeatAt: this.lastBeatAt } : {}),
    };
  }
}
