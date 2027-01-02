import { annotatePng } from "./png.js";
import type { ComputerBatchPlan, ComputerFrame } from "./types.js";

export interface GuideStep {
  instruction: string;
  image: Uint8Array;
  mimeType: "image/png";
}

export function annotateGuideFrame(
  frame: ComputerFrame,
  marks: Array<{ x: number; y: number; kind?: "circle" | "arrow" }>,
): Uint8Array {
  if (frame.mimeType !== "image/png") {
    throw new Error("Guide-mode annotation requires a PNG frame.");
  }
  return annotatePng(frame.bytes, marks);
}

export function guideStepsFromPlan(frame: ComputerFrame, plan: ComputerBatchPlan): GuideStep[] {
  const marks = plan.guide ?? [];
  if (marks.length === 0) {
    return [{
      instruction: plan.say?.trim() || "ดูหน้าจอนี้แล้วทำตามขั้นตอนถัดไป",
      image: frame.bytes,
      mimeType: "image/png",
    }];
  }
  return marks.map((mark, index) => ({
    instruction: (index + 1) + ". " + mark.instruction,
    image: annotateGuideFrame(frame, [{ x: mark.x, y: mark.y, kind: mark.kind ?? "circle" }]),
    mimeType: "image/png" as const,
  }));
}
