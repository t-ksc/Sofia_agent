import type { ComputerAction, ComputerSurface } from "./types.js";

export interface VerificationResult {
  verified: boolean;
  unexpected: boolean;
  detail: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Verify an action after allowing the page a short time to render async changes.
 * Browser navigation, client-side routing, and menu transitions often settle
 * after the input event has returned, so a single immediate fingerprint can
 * incorrectly report a successful click as a failure.
 */
export async function verifyAction(
  surface: ComputerSurface,
  action: ComputerAction,
  before: string,
  retryDelaysMs: readonly number[] = [120, 240, 480],
): Promise<VerificationResult> {
  if (action.type === "wait") {
    return { verified: true, unexpected: false, detail: "wait completed" };
  }

  let after = await surface.fingerprint();
  if (after !== before) {
    return { verified: true, unexpected: false, detail: "state changed" };
  }

  for (const waitMs of retryDelaysMs) {
    await delay(waitMs);
    after = await surface.fingerprint();
    if (after !== before) {
      return {
        verified: true,
        unexpected: false,
        detail: "state changed after settling",
      };
    }
  }

  if (
    action.type === "scroll" ||
    action.type === "key" ||
    action.type === "click" ||
    action.type === "type" ||
    action.type === "goto" ||
    action.type === "drag" ||
    action.type === "launch"
  ) {
    return {
      verified: false,
      unexpected: true,
      detail: "no visible or DOM change after " + action.type + " (checked after settling)",
    };
  }

  return { verified: true, unexpected: false, detail: "no change required" };
}
