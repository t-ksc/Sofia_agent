use std::io::{self, Read};

use sofia_core::ExecutionRequest;
use serde_json::json;

fn main() {
    let mut input = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut input) {
        eprintln!("failed to read stdin: {error}");
        std::process::exit(2);
    }

    let request: ExecutionRequest = match serde_json::from_str(&input) {
        Ok(request) => request,
        Err(error) => {
            println!("{}", json!({"valid": false, "errors": [format!("invalid request JSON: {error}")], "accepted_steps": 0}));
            std::process::exit(1);
        }
    };

    let report = request.validate();
    println!("{}", serde_json::to_string(&report).expect("report is serializable"));

    if !report.valid {
        std::process::exit(1);
    }
}
