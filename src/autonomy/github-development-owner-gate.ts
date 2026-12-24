import type { GitHubDevelopmentResult } from "./github-development-agent.js";

export interface SofiaAuthenticatedPrincipal {
  /** Stable subject from the server-verified session/token, never request JSON. */
  subject: string;
  /** Set only by the authentication layer after signature/session verification. */
  authenticated: true;
}

export interface OwnerOnlyDevelopmentRuntime {
  run(input: { issueId: string; runId?: string }, signal: AbortSignal): Promise<GitHubDevelopmentResult>;
}

export interface OwnerOnlyDevelopmentOptions {
  /** Immutable server configuration identifying the sole platform owner. */
  ownerSubject: string;
  /** Resolve identity from verified server auth context, not model/tool arguments. */
  getPrincipal(signal: AbortSignal): Promise<SofiaAuthenticatedPrincipal | null>;
  runtime: OwnerOnlyDevelopmentRuntime;
}

/**
 * Exposes platform self-development to the configured owner only.
 * Regular users continue using ordinary Sofia/Agent capabilities elsewhere;
 * this service must never be registered as a generally available user tool.
 */
export function createOwnerOnlyDevelopmentService(options: OwnerOnlyDevelopmentOptions) {
  if (!options.ownerSubject.trim()) throw new Error("A configured platform owner subject is required.");

  return {
    async run(
      input: { issueId: string; runId?: string },
      signal: AbortSignal,
    ): Promise<GitHubDevelopmentResult> {
      if (signal.aborted) throw signal.reason ?? new Error("Request cancelled.");
      const principal = await options.getPrincipal(signal);
      if (!principal || principal.authenticated !== true ||
          typeof principal.subject !== "string" ||
          principal.subject !== options.ownerSubject) {
        throw new Error("Forbidden: platform self-development is owner-only.");
      }
      if (!/^\\d+$/.test(input.issueId) || (input.runId !== undefined && !/^\\d+$/.test(input.runId))) {
        throw new Error("Invalid GitHub issue or workflow run identifier.");
      }
      return options.runtime.run(input, signal);
    },
  };
}
