//! Lightweight heuristic source analyzer for review signals.
//! This module does not compile or prove properties of code. It reports patterns
//! for human/agent review and intentionally avoids executing analyzed source.

use serde::{Deserialize, Serialize};

pub const MAX_SOURCE_BYTES: usize = 512 * 1024;
pub const MAX_DIAGNOSTICS: usize = 500;
pub const MAX_LINE_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Diagnostic {
    pub line: usize,
    pub rule: String,
    pub severity: Severity,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Info,
    Warning,
    High,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AnalysisReport {
    pub analyzed_lines: usize,
    pub diagnostic_count: usize,
    pub truncated: bool,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnalysisError {
    SourceTooLarge,
    LineTooLarge { line: usize },
}

impl std::fmt::Display for AnalysisError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SourceTooLarge => write!(f, "source exceeds {MAX_SOURCE_BYTES} bytes"),
            Self::LineTooLarge { line } => write!(f, "line {line} exceeds {MAX_LINE_BYTES} bytes"),
        }
    }
}

impl std::error::Error for AnalysisError {}

/// Scan source text for common review signals. Results are heuristic only:
/// comments, strings, and macro expansions can cause false positives/negatives.
pub fn analyze_source(source: &str) -> Result<AnalysisReport, AnalysisError> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err(AnalysisError::SourceTooLarge);
    }

    let lines: Vec<&str> = source.lines().collect();
    let mut diagnostics = Vec::new();
    let mut truncated = false;

    for (index, line) in lines.iter().enumerate() {
        let line_number = index + 1;
        if line.len() > MAX_LINE_BYTES {
            return Err(AnalysisError::LineTooLarge { line: line_number });
        }

        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('*') {
            continue;
        }

        let checks = [
            ("SEC001", Severity::High, "unsafe block; verify memory and pointer invariants", "unsafe {"),
            ("ERR001", Severity::Warning, "unwrap() may panic; consider explicit error handling", ".unwrap()"),
            ("ERR002", Severity::Warning, "expect() may panic; verify the failure path", ".expect("),
            ("ERR003", Severity::High, "panic! macro can terminate execution", "panic!("),
            ("TODO001", Severity::Info, "TODO marker indicates unfinished work", "TODO"),
            ("TODO002", Severity::Info, "FIXME marker indicates a known issue", "FIXME"),
            ("TODO003", Severity::Warning, "unimplemented! macro leaves behavior unfinished", "unimplemented!("),
            ("TODO004", Severity::Warning, "todo! macro leaves behavior unfinished", "todo!("),
            ("DYN001", Severity::High, "eval-like call; inspect for code-injection risk", "eval("),
        ];

        for (rule, severity, message, needle) in checks {
            if trimmed.contains(needle) {
                if diagnostics.len() == MAX_DIAGNOSTICS {
                    truncated = true;
                    break;
                }
                diagnostics.push(Diagnostic {
                    line: line_number,
                    rule: rule.to_string(),
                    severity,
                    message: message.to_string(),
                });
            }
        }

        if truncated {
            break;
        }
    }

    Ok(AnalysisReport {
        analyzed_lines: lines.len(),
        diagnostic_count: diagnostics.len(),
        truncated,
        diagnostics,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_review_signals_and_reports_lines() {
        let source = "fn run() {\n    value.unwrap();\n    unsafe { ptr.read(); }\n    // TODO ignored in comment\n    todo!();\n}";
        let report = analyze_source(source).expect("source should be within bounds");
        assert_eq!(report.analyzed_lines, 6);
        assert!(report.diagnostics.iter().any(|d| d.rule == "ERR001" && d.line == 2));
        assert!(report.diagnostics.iter().any(|d| d.rule == "SEC001" && d.line == 3));
        assert!(report.diagnostics.iter().any(|d| d.rule == "TODO004" && d.line == 5));
        assert!(!report.diagnostics.iter().any(|d| d.line == 4));
    }

    #[test]
    fn empty_source_has_no_diagnostics() {
        let report = analyze_source("").expect("empty source is valid input");
        assert_eq!(report.diagnostic_count, 0);
        assert_eq!(report.analyzed_lines, 0);
    }

    #[test]
    fn rejects_source_above_size_limit() {
        let source = "x".repeat(MAX_SOURCE_BYTES + 1);
        assert_eq!(analyze_source(&source), Err(AnalysisError::SourceTooLarge));
    }

    #[test]
    fn rejects_overlong_line() {
        let source = "x".repeat(MAX_LINE_BYTES + 1);
        assert_eq!(analyze_source(&source), Err(AnalysisError::LineTooLarge { line: 1 }));
    }
}
