import { classifySafety, type SafetyHit } from "./safety.js";
import type { ComputerAction, ComputerActionResult, ComputerSurface } from "./types.js";
import { verifyAction } from "./verify.js";

export interface BatchExecutionOptions {
  verifyEachAction: boolean;
  requestSafetyApproval?: (hit: SafetyHit, action: ComputerAction) => Promise<boolean>;
  signal?: AbortSignal;
}

export interface BatchExecutionResult {
  results: ComputerActionResult[];
  unexpected: boolean;
  pausedForSafety?: SafetyHit;
  captchaBlocked: boolean;
}

export async function executeActionBatch(
  surface: ComputerSurface,
  actions: readonly ComputerAction[],
  context: string,
  options: BatchExecutionOptions,
): Promise<BatchExecutionResult> {
  const results: ComputerActionResult[] = [];
  let unexpected = false;
  for (const [index, action] of actions.entries()) {
    if (options.signal?.aborted) {
      results.push({ action, ok: false, verified: false, detail: "aborted" });
      break;
    }
    const safety = classifySafety(action, context);
    if (safety?.kind === "captcha") {
      results.push({ action, ok: false, verified: false, detail: "CAPTCHA challenges are never solved." });
      return { results, unexpected: true, captchaBlocked: true, pausedForSafety: safety };
    }
    if (safety && options.requestSafetyApproval) {
      const approved = await options.requestSafetyApproval(safety, action);
      if (!approved) {
        results.push({ action, ok: false, verified: false, detail: "Owner review denied or timed out." });
        return { results, unexpected: false, captchaBlocked: false, pausedForSafety: safety };
      }
    } else if (safety && !options.requestSafetyApproval) {
      results.push({ action, ok: false, verified: false, detail: "Safety pause required." });
      return { results, unexpected: false, captchaBlocked: false, pausedForSafety: safety };
    }

    let before: string;
    try {
      before = await surface.fingerprint();
      await surface.execute(action);
    } catch (error) {
      results.push({
        action,
        ok: false,
        verified: false,
        detail: error instanceof Error ? error.message : "action failed",
      });
      return { results, unexpected: true, captchaBlocked: false };
    }

    const shouldVerify = options.verifyEachAction || index === actions.length - 1;
    if (!shouldVerify) {
      results.push({ action, ok: true, verified: false, detail: "executed; verification deferred" });
      continue;
    }

    try {
      const verification = await verifyAction(surface, action, before);
      results.push({
        action,
        ok: verification.verified,
        verified: verification.verified,
        detail: verification.detail,
      });
      if (verification.verified && action.type === "click") {
        const learnable = surface as ComputerSurface & {
          rememberSuccessfulAction?: (action: ComputerAction) => void | Promise<void>;
        };
        // Learning is an optimization only. A persistence failure must never
        // turn an already completed browser interaction into a failed action.
        try {
          await learnable.rememberSuccessfulAction?.(action);
        } catch {
          // Ignore optional click-memory persistence failures.
        }
      }
      if (verification.unexpected) {
        unexpected = true;
        break;
      }
    } catch (error) {
      results.push({
        action,
        ok: false,
        verified: false,
        detail: "Action ran, but verification failed: " +
          (error instanceof Error ? error.message : "unknown verification error"),
      });
      unexpected = true;
      break;
    }
  }
  return { results, unexpected, captchaBlocked: false };
}
