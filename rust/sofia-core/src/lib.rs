//! Sofia Rust Core: deterministic validation for agent execution contracts.
//!
//! This crate is deliberately additive. It does not execute tools, access memory,
//! or change Sofia's existing TypeScript runtime. The API is designed as a narrow
//! contract that the existing runtime can call through a JSON-lines process bridge.

pub mod code_analysis;
pub mod tool_gateway;
pub mod memory;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_STEPS: usize = 64;
pub const MAX_TIMEOUT_MS: u64 = 300_000;
pub const MAX_ARGUMENT_BYTES: usize = 64 * 1024;
pub const MAX_OBJECTIVE_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ExecutionRequest {
    pub task_id: String,
    pub objective: String,
    pub max_steps: usize,
    pub timeout_ms: u64,
    pub allowed_tools: Vec<String>,
    pub steps: Vec<PlannedStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlannedStep {
    pub tool: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidationReport {
    pub valid: bool,
    pub errors: Vec<String>,
    pub accepted_steps: usize,
}

impl ExecutionRequest {
    /// Validate a plan before any downstream runtime is allowed to execute it.
    /// This is policy validation only; it does not imply the tools are safe.
    pub fn validate(&self) -> ValidationReport {
        let mut errors = Vec::new();

        if self.task_id.trim().is_empty() || self.task_id.len() > 128 {
            errors.push("task_id must be non-empty and at most 128 bytes".to_string());
        }
        if self.objective.trim().is_empty() || self.objective.len() > MAX_OBJECTIVE_BYTES {
            errors.push(format!(
                "objective must be non-empty and at most {MAX_OBJECTIVE_BYTES} bytes"
            ));
        }
        if self.max_steps == 0 || self.max_steps > MAX_STEPS {
            errors.push(format!("max_steps must be between 1 and {MAX_STEPS}"));
        }
        if self.timeout_ms == 0 || self.timeout_ms > MAX_TIMEOUT_MS {
            errors.push(format!("timeout_ms must be between 1 and {MAX_TIMEOUT_MS}"));
        }
        if self.steps.len() > self.max_steps {
            errors.push("planned steps exceed max_steps".to_string());
        }

        for tool in &self.allowed_tools {
            if !valid_tool_name(tool) {
                errors.push(format!("invalid allowed tool name: {tool}"));
            }
        }

        for (index, step) in self.steps.iter().enumerate() {
            if !valid_tool_name(&step.tool) {
                errors.push(format!("step {index}: invalid tool name"));
            } else if !self.allowed_tools.iter().any(|allowed| allowed == &step.tool) {
                errors.push(format!("step {index}: tool is not in allowed_tools"));
            }

            match serde_json::to_vec(&step.arguments) {
                Ok(bytes) if bytes.len() <= MAX_ARGUMENT_BYTES => {}
                Ok(_) => errors.push(format!("step {index}: arguments exceed byte limit")),
                Err(_) => errors.push(format!("step {index}: arguments cannot be serialized")),
            }
        }

        ValidationReport {
            valid: errors.is_empty(),
            errors,
            accepted_steps: if errors.is_empty() { self.steps.len() } else { 0 },
        }
    }
}

fn valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn valid_request() -> ExecutionRequest {
        ExecutionRequest {
            task_id: "run-001".to_string(),
            objective: "Summarize the provided document".to_string(),
            max_steps: 3,
            timeout_ms: 30_000,
            allowed_tools: vec!["file.read".to_string(), "text.summarize".to_string()],
            steps: vec![
                PlannedStep {
                    tool: "file.read".to_string(),
                    arguments: json!({"path": "workspace/report.txt"}),
                },
                PlannedStep {
                    tool: "text.summarize".to_string(),
                    arguments: json!({"style": "brief"}),
                },
            ],
        }
    }

    #[test]
    fn accepts_plan_with_allowlisted_tools() {
        let report = valid_request().validate();
        assert!(report.valid, "{:?}", report.errors);
        assert_eq!(report.accepted_steps, 2);
    }

    #[test]
    fn rejects_tool_outside_allowlist() {
        let mut request = valid_request();
        request.steps[0].tool = "shell.exec".to_string();
        let report = request.validate();
        assert!(!report.valid);
        assert!(report.errors.iter().any(|error| error.contains("not in allowed_tools")));
    }

    #[test]
    fn rejects_step_count_above_limit() {
        let mut request = valid_request();
        request.max_steps = 1;
        let report = request.validate();
        assert!(!report.valid);
        assert!(report.errors.iter().any(|error| error.contains("exceed max_steps")));
    }

    #[test]
    fn rejects_invalid_tool_names() {
        let mut request = valid_request();
        request.allowed_tools.push("shell; rm -rf".to_string());
        let report = request.validate();
        assert!(!report.valid);
        assert!(report.errors.iter().any(|error| error.contains("invalid allowed tool name")));
    }

    #[test]
    fn rejects_unbounded_timeout() {
        let mut request = valid_request();
        request.timeout_ms = MAX_TIMEOUT_MS + 1;
        assert!(!request.validate().valid);
    }

    #[test]
    fn reports_zero_accepted_steps_when_plan_is_invalid() {
        let mut request = valid_request();
        request.steps[0].tool = "not.allowed".to_string();
        let report = request.validate();
        assert_eq!(report.accepted_steps, 0);
    }
}
