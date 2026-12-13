//! Capability-based tool authorization gate.
//!
//! This module decides whether a proposed tool call may be handed to an
//! existing executor. It never invokes tools, shells, browsers, or networks.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_TOOL_NAME_BYTES: usize = 64;
pub const MAX_TOOL_ARGUMENT_BYTES: usize = 64 * 1024;
pub const MAX_CAPABILITIES: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    ReadOnly,
    Write,
    External,
    Destructive,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolPolicy {
    pub name: String,
    pub capability: String,
    pub risk: RiskLevel,
    pub enabled: bool,
    pub requires_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ToolCall {
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthorizationContext {
    pub granted_capabilities: Vec<String>,
    pub approval_granted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthorizationDecision {
    Allow,
    DenyUnknownTool,
    DenyDisabled,
    DenyCapability,
    DenyApprovalRequired,
    DenyInvalidName,
    DenyArgumentsTooLarge,
    DenyTooManyCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuthorizationReport {
    pub decision: AuthorizationDecision,
    pub tool: String,
    pub risk: Option<RiskLevel>,
    pub reason: String,
}

pub fn authorize_tool_call(
    call: &ToolCall,
    policies: &[ToolPolicy],
    context: &AuthorizationContext,
) -> AuthorizationReport {
    let deny = |decision, reason: &str, risk| AuthorizationReport {
        decision,
        tool: call.name.clone(),
        risk,
        reason: reason.to_string(),
    };

    if context.granted_capabilities.len() > MAX_CAPABILITIES {
        return deny(
            AuthorizationDecision::DenyTooManyCapabilities,
            "granted capability count exceeds the configured limit",
            None,
        );
    }

    if !valid_identifier(&call.name, MAX_TOOL_NAME_BYTES) {
        return deny(
            AuthorizationDecision::DenyInvalidName,
            "tool name has invalid characters or length",
            None,
        );
    }

    let argument_bytes = match serde_json::to_vec(&call.arguments) {
        Ok(bytes) => bytes.len(),
        Err(_) => {
            return deny(
                AuthorizationDecision::DenyArgumentsTooLarge,
                "tool arguments could not be serialized",
                None,
            );
        }
    };
    if argument_bytes > MAX_TOOL_ARGUMENT_BYTES {
        return deny(
            AuthorizationDecision::DenyArgumentsTooLarge,
            "tool arguments exceed the configured byte limit",
            None,
        );
    }

    let Some(policy) = policies.iter().find(|policy| policy.name == call.name) else {
        return deny(
            AuthorizationDecision::DenyUnknownTool,
            "tool is not registered in the policy set",
            None,
        );
    };

    if !policy.enabled {
        return deny(
            AuthorizationDecision::DenyDisabled,
            "tool is disabled by policy",
            Some(policy.risk.clone()),
        );
    }

    if !valid_identifier(&policy.capability, MAX_TOOL_NAME_BYTES)
        || !context
            .granted_capabilities
            .iter()
            .any(|capability| capability == &policy.capability)
    {
        return deny(
            AuthorizationDecision::DenyCapability,
            "required capability has not been granted",
            Some(policy.risk.clone()),
        );
    }

    if policy.requires_approval && !context.approval_granted {
        return deny(
            AuthorizationDecision::DenyApprovalRequired,
            "this operation requires explicit approval",
            Some(policy.risk.clone()),
        );
    }

    AuthorizationReport {
        decision: AuthorizationDecision::Allow,
        tool: call.name.clone(),
        risk: Some(policy.risk.clone()),
        reason: "tool call is authorized for handoff to the existing executor".to_string(),
    }
}

fn valid_identifier(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn policy() -> ToolPolicy {
        ToolPolicy {
            name: "file.write".to_string(),
            capability: "workspace.write".to_string(),
            risk: RiskLevel::Write,
            enabled: true,
            requires_approval: true,
        }
    }

    fn context(approval_granted: bool) -> AuthorizationContext {
        AuthorizationContext {
            granted_capabilities: vec!["workspace.write".to_string()],
            approval_granted,
        }
    }

    fn call() -> ToolCall {
        ToolCall {
            name: "file.write".to_string(),
            arguments: json!({"path": "notes.txt", "content": "hello"}),
        }
    }

    #[test]
    fn allows_call_with_capability_and_approval() {
        let report = authorize_tool_call(&call(), &[policy()], &context(true));
        assert_eq!(report.decision, AuthorizationDecision::Allow);
    }

    #[test]
    fn denies_missing_capability() {
        let mut ctx = context(true);
        ctx.granted_capabilities.clear();
        let report = authorize_tool_call(&call(), &[policy()], &ctx);
        assert_eq!(report.decision, AuthorizationDecision::DenyCapability);
    }

    #[test]
    fn denies_when_approval_is_required() {
        let report = authorize_tool_call(&call(), &[policy()], &context(false));
        assert_eq!(report.decision, AuthorizationDecision::DenyApprovalRequired);
    }

    #[test]
    fn denies_unknown_tools() {
        let report = authorize_tool_call(&call(), &[], &context(true));
        assert_eq!(report.decision, AuthorizationDecision::DenyUnknownTool);
    }

    #[test]
    fn denies_disabled_tools() {
        let mut disabled = policy();
        disabled.enabled = false;
        let report = authorize_tool_call(&call(), &[disabled], &context(true));
        assert_eq!(report.decision, AuthorizationDecision::DenyDisabled);
    }

    #[test]
    fn denies_invalid_tool_names() {
        let mut invalid = call();
        invalid.name = "file.write; shell.exec".to_string();
        let report = authorize_tool_call(&invalid, &[policy()], &context(true));
        assert_eq!(report.decision, AuthorizationDecision::DenyInvalidName);
    }

    #[test]
    fn denies_excessive_capabilities() {
        let mut ctx = context(true);
        ctx.granted_capabilities = (0..=MAX_CAPABILITIES)
            .map(|index| format!("capability-{index}"))
            .collect();
        let report = authorize_tool_call(&call(), &[policy()], &ctx);
        assert_eq!(report.decision, AuthorizationDecision::DenyTooManyCapabilities);
    }

    #[test]
    fn denies_oversized_arguments() {
        let mut oversized = call();
        oversized.arguments = Value::String("x".repeat(MAX_TOOL_ARGUMENT_BYTES));
        let report = authorize_tool_call(&oversized, &[policy()], &context(true));
        assert_eq!(report.decision, AuthorizationDecision::DenyArgumentsTooLarge);
    }
}
