import type { JobRuntime } from "../brain/job-runtime.js";
import { AssistantScheduler, type AssistantDelivery } from "./assistant-scheduler.js";
import { FileAssistantStore } from "./store.js";

let scheduler: AssistantScheduler | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

export function getAssistantScheduler(): AssistantScheduler | undefined {
  return scheduler;
}

export async function startAssistantScheduler(
  runtime: JobRuntime,
  delivery?: AssistantDelivery,
): Promise<AssistantScheduler> {
  if (scheduler) return scheduler;
  scheduler = new AssistantScheduler(runtime, {
    store: new FileAssistantStore(),
    ...(delivery ? { delivery } : {}),
  });
  scheduler.markRunning(true);
  await scheduler.recover();
  timer = setInterval(() => {
    void scheduler?.tick().catch(() => undefined);
  }, 1_000);
  timer.unref?.();
  return scheduler;
}

export function stopAssistantScheduler(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  scheduler?.markRunning(false);
  scheduler = undefined;
}
