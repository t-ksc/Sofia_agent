import type { FailureCategory, VerificationResult } from "../brain/types.js";
import { createRustCoreBridge, RustCoreBridgeError } from "../rust-core/bridge.js";

export interface ReviewFinding {
  category: "correctness" | "regression" | "security" | "scope" | "coverage";
  severity: "error" | "warning" | "info";
  message: string;
  evidence?: string;
}

export interface CodeReviewInput {
  task: string;
  changedFiles: string[];
  verification: VerificationResult[];
  diff?: string;
  acceptanceCriteria?: string[];
}

export interface CodeReviewResult {
  approved: boolean;
  findings: ReviewFinding[];
  reason: string;
  repairCategory?: FailureCategory;
}

const SENSITIVE_PATTERNS = [
  /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"']+["']/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
];

export function reviewCodeChange(input: CodeReviewInput): CodeReviewResult {
  const findings: ReviewFinding[] = [];

  for (const item of input.verification) {
    if (!item.passed) {
      findings.push({
        category: "correctness",
        severity: "error",
        message: item.detail,
        evidence: item.criterionId,
      });
    }
  }

  if (input.diff) {
    for (const pattern of SENSITIVE_PATTERNS) {
      if (pattern.test(input.diff)) {
        findings.push({
          category: "security",
          severity: "error",
          message: "The diff appears to contain a hard-coded secret or private key.",
        });
      }
    }

    if (input.diff.includes("TODO") && /implement|add|fix|build/i.test(input.task)) {
      findings.push({
        category: "coverage",
        severity: "warning",
        message: "The change still contains TODO markers; verify the requested implementation is complete.",
      });
    }
  }

  if (input.changedFiles.length === 0) {
    findings.push({
      category: "scope",
      severity: "error",
      message: "No changed files were observed for a coding task.",
    });
  }

  const approved = !findings.some((finding) => finding.severity === "error");
  return {
    approved,
    findings,
    reason: approved
      ? "Code review passed: verification is green and no blocking review finding was detected."
      : "Code review rejected the change because one or more blocking findings were detected.",
    ...(approved ? {} : { repairCategory: "incomplete_solution" }),
  };
}


interface RustAnalysisDiagnostic {
  line: number;
  rule: string;
  severity: "info" | "warning" | "high";
  message: string;
}

interface RustAnalysisReport {
  analyzed_lines: number;
  diagnostic_count: number;
  truncated: boolean;
  diagnostics: RustAnalysisDiagnostic[];
}

/**
 * Adds optional Rust heuristic diagnostics to the existing deterministic review.
 * Rust findings are advisory only and never override trusted verification.
 * Enable with SOFIA_RUST_CORE_ENABLED=true after building the sofia-core binary.
 */
export async function reviewCodeChangeWithRust(
  input: CodeReviewInput,
  signal?: AbortSignal,
): Promise<CodeReviewResult> {
  const base = reviewCodeChange(input);
  if (process.env.SOFIA_RUST_CORE_ENABLED !== "true" || !input.diff) return base;

  try {
    const response = await createRustCoreBridge().analyze<RustAnalysisReport>(
      input.diff,
      signal,
    );
    const report = response.result;
    if (
      !report ||
      !Array.isArray(report.diagnostics) ||
      !Number.isSafeInteger(report.diagnostic_count)
    ) {
      return {
        ...base,
        findings: [...base.findings, {
          category: "coverage",
          severity: "warning",
          message: "Rust Core returned an unexpected analysis report; standard review remains authoritative.",
        }],
      };
    }

    const rustFindings: ReviewFinding[] = report.diagnostics.map((item) => ({
      category: item.rule.startsWith("SEC") || item.rule.startsWith("DYN")
        ? "security"
        : item.rule.startsWith("TODO")
          ? "coverage"
          : "correctness",
      // Heuristic findings must not block a change by themselves.
      severity: item.severity === "info" ? "info" : "warning",
      message: `Rust Core ${item.rule} at line ${item.line}: ${item.message}`,
      evidence: `rust-core:${item.rule}:${item.line}`,
    }));
    return { ...base, findings: [...base.findings, ...rustFindings] };
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = error instanceof RustCoreBridgeError ? error.code : "ANALYSIS_FAILED";
    return {
      ...base,
      findings: [...base.findings, {
        category: "coverage",
        severity: "warning",
        message: `Rust Core analysis unavailable (${detail}); standard review remains authoritative.`,
      }],
    };
  }
}
