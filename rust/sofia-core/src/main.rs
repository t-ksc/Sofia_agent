use std::io::{self, Read};

use serde::Deserialize;
use serde_json::{json, Value};
use sofia_core::{
    code_analysis::analyze_source,
    memory::{MemoryIndex, MemoryRecord},
    tool_gateway::{authorize_tool_call, AuthorizationContext, AuthorizationDecision, ToolCall, ToolPolicy},
    ExecutionRequest,
};

const MAX_STDIN_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
struct AuthorizationInput {
    call: ToolCall,
    policies: Vec<ToolPolicy>,
    context: AuthorizationContext,
}

#[derive(Deserialize)]
struct AnalysisInput {
    source: String,
}

#[derive(Deserialize)]
struct MemorySearchInput {
    query: String,
    records: Vec<MemoryRecord>,
    limit: usize,
}

fn emit(value: Value, exit_code: i32) {
    println!("{value}");
    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}

fn main() {
    let command = std::env::args().nth(1).unwrap_or_else(|| "validate".to_string());
    let mut input = String::new();
    let read_result = io::stdin()
        .take((MAX_STDIN_BYTES + 1) as u64)
        .read_to_string(&mut input);

    if let Err(error) = read_result {
        emit(json!({"error": format!("failed to read stdin: {error}")}), 2);
        return;
    }
    if input.len() > MAX_STDIN_BYTES {
        emit(json!({"error": "stdin exceeds the 1 MiB limit"}), 2);
        return;
    }

    match command.as_str() {
        "validate" => {
            let request: ExecutionRequest = match serde_json::from_str(&input) {
                Ok(request) => request,
                Err(error) => {
                    emit(json!({"valid": false, "errors": [format!("invalid request JSON: {error}")], "accepted_steps": 0}), 1);
                    return;
                }
            };
            let report = request.validate();
            let exit_code = if report.valid { 0 } else { 1 };
            emit(serde_json::to_value(report).unwrap_or_else(|_| json!({"error": "serialization failed"})), exit_code);
        }
        "authorize" => {
            let request: AuthorizationInput = match serde_json::from_str(&input) {
                Ok(request) => request,
                Err(error) => {
                    emit(json!({"error": format!("invalid authorization JSON: {error}")}), 2);
                    return;
                }
            };
            let report = authorize_tool_call(&request.call, &request.policies, &request.context);
            let exit_code = if report.decision == AuthorizationDecision::Allow { 0 } else { 1 };
            emit(serde_json::to_value(report).unwrap_or_else(|_| json!({"error": "serialization failed"})), exit_code);
        }
        "analyze" => {
            let request: AnalysisInput = match serde_json::from_str(&input) {
                Ok(request) => request,
                Err(error) => {
                    emit(json!({"error": format!("invalid analysis JSON: {error}")}), 2);
                    return;
                }
            };
            match analyze_source(&request.source) {
                Ok(report) => emit(serde_json::to_value(report).unwrap_or_else(|_| json!({"error": "serialization failed"})), 0),
                Err(error) => emit(json!({"error": error.to_string()}), 2),
            }
        }
        "memory-search" => {
            let request: MemorySearchInput = match serde_json::from_str(&input) {
                Ok(request) => request,
                Err(error) => {
                    emit(json!({"error": format!("invalid memory search JSON: {error}")}), 2);
                    return;
                }
            };
            let mut index = MemoryIndex::new();
            for record in request.records {
                if let Err(error) = index.upsert(record) {
                    emit(json!({"error": error.message}), 2);
                    return;
                }
            }
            match index.search(&request.query, request.limit) {
                Ok(hits) => emit(json!({"hits": hits}), 0),
                Err(error) => emit(json!({"error": error.message}), 2),
            }
        }
        _ => emit(json!({"error": "unknown command; use validate, authorize, analyze, or memory-search"}), 2),
    }
}
