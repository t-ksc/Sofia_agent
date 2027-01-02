import type { ComputerAction, ComputerSurface } from "./types.js";

export interface VerificationResult {
  verified: boolean;
  unexpected: boolean;
  detail: string;
}

export async function verifyAction(
  surface: ComputerSurface,
  action: ComputerAction,
  before: string,
): Promise<VerificationResult> {
  const after = await surface.fingerprint();
  if (action.type === "wait") {
    return { verified: true, unexpected: false, detail: "wait completed" };
  }
  if (after !== before) {
    return { verified: true, unexpected: false, detail: "state changed" };
  }
  if (action.type === "scroll" || action.type === "key" || action.type === "click" || action.type === "type" || action.type === "goto" || action.type === "drag" || action.type === "launch") {
    return { verified: false, unexpected: true, detail: "expected a visible or DOM change after " + action.type };
  }
  return { verified: true, unexpected: false, detail: "no change required" };
}
