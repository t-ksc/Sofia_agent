import type { ModelProvider, ModelRoute } from "../models/types.js";
import { extractJsonObject, parseActionBatch } from "./actions.js";
import type { ComputerBatchPlan, ComputerPlanner, ComputerSpeed } from "./types.js";

const SYSTEM_PROMPT = [
  "You are Sofia live computer-use. Return JSON only.",
  "Schema: {\"actions\":[...],\"done\":boolean,\"say\":string,\"guide\":[{\"instruction\":string,\"x\":number,\"y\":number,\"kind\":\"circle\"|\"arrow\"}]}",
  "Action types: click {x,y}|{selector}|{role,name}, type {text,selector?}, key {key}, scroll {dy}, drag {fromX,fromY,toX,toY}, wait {ms|selector|text}, goto {url}, launch {applicationId}, tab_switch {index}, tab_close {index?}.",
  "Emit exactly ONE action per planning turn. Observe the result before choosing the next action; never chain clicks or submissions from a stale screenshot. Inspect INTERACTIVE CONTROLS first and prefer their selector or role/name; otherwise use coordinates from the current attached screenshot only.",
  "After every meaningful click, wait briefly and re-observe the page. Do not report success or set done=true until the requested visible state is confirmed.",
  "If a click opens a popup or new tab, inspect OPEN TABS. Use tab_switch {index} to select the tab matching the task URL/title; indexes are zero-based and listed in OPEN TABS. Use tab_close {index} only to close an irrelevant tab you opened, never close tabs with unsaved user work. Treat each tab as a separate page and verify the active tab after switching.",
  "If a click does not change the page, re-check the current controls and choose a different target; never blindly repeat the same click.",
  "Never solve CAPTCHAs. Never invent credentials.",
  "In guide mode, do not act; fill guide with circles/arrows and instructions.",
].join(" ");

export class ModelComputerPlanner implements ComputerPlanner {
  constructor(
    private readonly provider: ModelProvider,
    private readonly route: ModelRoute,
    private readonly batchSizeFor: (speed: ComputerSpeed) => number,
  ) {}

  async plan(input: Parameters<ComputerPlanner["plan"]>[0]): Promise<ComputerBatchPlan> {
    const frame = input.observation.frame;
    const response = await this.provider.generate({
      task: input.task,
      kind: "vision",
      step: 1,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            "Mode: " + input.mode,
            "Speed: " + input.speed,
            "Task: " + input.task,
            input.steering.length ? "Steering:\n" + input.steering.join("\n") : "",
            "URL: " + (input.observation.url ?? ""),
            "Title: " + (input.observation.title ?? ""),
            "Accessibility/DOM delta:\n" + (input.observation.treeDelta || input.observation.tree).slice(0, 6_000),
            input.observation.frameChanged ? "A new screen frame is attached." : "The screen frame is unchanged.",
          ].filter(Boolean).join("\n"),
          ...(frame
            ? { images: [{ mediaType: frame.mimeType, base64: Buffer.from(frame.bytes).toString("base64") }] }
            : {}),
        },
      ],
    }, this.route, input.signal ? { signal: input.signal } : undefined);

    const parsed = extractJsonObject(response.text || "{}");
    const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    // Closed-loop computer use: one action per observation avoids stale-screen coordinates.
    const actions = parseActionBatch(parsed, input.speed, 1);
    const guide = Array.isArray(record.guide)
      ? record.guide.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          if (typeof row.instruction !== "string" || typeof row.x !== "number" || typeof row.y !== "number") return [];
          return [{
            instruction: row.instruction,
            x: row.x,
            y: row.y,
            kind: row.kind === "arrow" ? "arrow" as const : "circle" as const,
          }];
        })
      : undefined;
    return {
      actions: input.mode === "guide" ? [] : actions,
      done: record.done === true,
      ...(typeof record.say === "string" ? { say: record.say } : {}),
      ...(guide ? { guide } : {}),
    };
  }
}

export class ScriptedComputerPlanner implements ComputerPlanner {
  constructor(private readonly script: ComputerBatchPlan[] | ((input: Parameters<ComputerPlanner["plan"]>[0]) => ComputerBatchPlan | Promise<ComputerBatchPlan>)) {}

  async plan(input: Parameters<ComputerPlanner["plan"]>[0]): Promise<ComputerBatchPlan> {
    if (typeof this.script === "function") return this.script(input);
    const next = this.script.shift();
    return next ?? { actions: [], done: true, say: "No more scripted actions." };
  }
}

export function planFromUnknown(value: unknown, speed: ComputerSpeed, batchSize: number): ComputerBatchPlan {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    actions: parseActionBatch(value, speed, batchSize),
    done: record.done === true,
    ...(typeof record.say === "string" ? { say: record.say } : {}),
  };
}
