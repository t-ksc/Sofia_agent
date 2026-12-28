//! Small, deterministic native primitives. Keep orchestration and policy decisions in Python.
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    Read,
    Write,
    Shell,
    Network,
    Browser,
    Destructive,
}

impl Effect {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Shell => "shell",
            Self::Network => "network",
            Self::Browser => "browser",
            Self::Destructive => "destructive",
        }
    }
}

/// Mirror of python/sofia_runtime/security.py. Unknown tools are destructive by default.
pub fn classify_effects(name: &str) -> Vec<Effect> {
    match name {
        "browser.goto" | "browser.navigate" => vec![Effect::Network, Effect::Read],
        "browser.open" | "browser.observe" | "browser.screenshot" | "browser.close" => vec![Effect::Read],
        "desktop.system.discover" | "desktop.workspace.list_files" |
        "desktop.workspace.read_file" | "desktop.screen.capture" |
        "workspace.read_file" | "workspace.list_files" | "workspace.search" |
        "git.diff" => vec![Effect::Read],
        "project.verify" => vec![Effect::Shell],
        "desktop.workspace.write_file" | "workspace.write_file" | "workspace.apply_patch" => vec![Effect::Write],
        "desktop.process.run" => vec![Effect::Shell, Effect::Network],
        "terminal.run" => vec![Effect::Shell],
        "desktop.app.launch" => vec![Effect::Shell, Effect::Destructive],
        "desktop.input.click" | "desktop.input.type_text" | "desktop.input.press_key" => vec![Effect::Destructive],
        "git.run" => vec![Effect::Read, Effect::Write, Effect::Shell, Effect::Network],
        _ if name.starts_with("browser.") => vec![Effect::Browser, Effect::Network],
        _ => vec![Effect::Destructive],
    }
}

pub fn sha256_hex(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn is_secret_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".env"
        || lower.starts_with(".env.")
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".crt")
        || lower == "id_rsa"
        || lower == "id_ed25519"
        || lower == "credentials"
        || lower == "credentials.json"
        || lower == "secret"
        || lower == "secrets"
        || lower == "secret.json"
        || lower == "secrets.json"
        || lower == "secret.yml"
        || lower == "secret.yaml"
        || lower == "secrets.yml"
        || lower == "secrets.yaml"
}

/// Case-insensitive blocked-path and secret-filename check for workspace-relative paths.
pub fn is_blocked_path(relative: &str, blocked_paths: &[&str]) -> bool {
    let normalized = relative.replace('\\', "/");
    let trimmed = normalized.trim_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        return false;
    }
    let parts: Vec<String> = trimmed
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(|part| part.to_ascii_lowercase())
        .collect();
    if parts.iter().any(|part| is_secret_filename(part)) {
        return true;
    }
    let policy_path = parts.join("/");
    for pattern in blocked_paths {
        let normalized_pattern = pattern.replace('\\', "/");
        let policy_pattern = normalized_pattern.trim_matches('/').to_ascii_lowercase();
        if policy_pattern.is_empty() {
            continue;
        }
        if policy_path == policy_pattern || policy_path.starts_with(&(policy_pattern.clone() + "/")) {
            return true;
        }
        let pattern_parts: Vec<&str> = policy_pattern.split('/').filter(|part| !part.is_empty()).collect();
        if pattern_parts.len() == 1 && parts.iter().any(|part| part == pattern_parts[0]) {
            return true;
        }
        if !pattern_parts.is_empty()
            && parts.windows(pattern_parts.len()).any(|window| {
                window.iter().map(String::as_str).eq(pattern_parts.iter().copied())
            })
        {
            return true;
        }
    }
    false
}

pub fn host_is_allowed(host: &str, allowed_hosts: &[&str]) -> bool {
    let candidate = host.trim_end_matches('.').to_ascii_lowercase();
    if candidate.is_empty() || allowed_hosts.is_empty() {
        return false;
    }
    allowed_hosts.iter().any(|allowed| {
        let normalized = allowed.trim_end_matches('.').to_ascii_lowercase();
        !normalized.is_empty() && (candidate == normalized || candidate.ends_with(&format!(".{normalized}")))
    })
}

#[cfg(feature = "python")]
mod python_bindings {
    use super::{classify_effects, sha256_hex};
    use pyo3::prelude::*;

    #[pyfunction(name = "classify_effects")]
    fn py_classify_effects(tool_name: &str) -> Vec<String> {
        classify_effects(tool_name)
            .into_iter()
            .map(|effect| effect.as_str().to_owned())
            .collect()
    }

    #[pyfunction(name = "sha256_hex")]
    fn py_sha256_hex(input: Vec<u8>) -> String {
        sha256_hex(&input)
    }

    #[pymodule]
    fn _sofia_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
        module.add_function(wrap_pyfunction!(py_classify_effects, module)?)?;
        module.add_function(wrap_pyfunction!(py_sha256_hex, module)?)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_tools_are_privileged() {
        assert_eq!(classify_effects("plugin.unknown"), vec![Effect::Destructive]);
    }

    #[test]
    fn browser_navigation_is_network_read() {
        assert_eq!(classify_effects("browser.goto"), vec![Effect::Network, Effect::Read]);
        assert_eq!(classify_effects("browser.navigate"), vec![Effect::Network, Effect::Read]);
    }

    #[test]
    fn project_verify_is_shell() {
        assert_eq!(classify_effects("project.verify"), vec![Effect::Shell]);
    }

    #[test]
    fn blocked_paths_cover_secret_filenames_and_traversal_segments() {
        let blocked = [".env", ".git", "node_modules", ".sofia/secrets"];
        assert!(is_blocked_path(".env", &blocked));
        assert!(is_blocked_path(".ENV.local", &blocked));
        assert!(is_blocked_path("certs/server.PEM", &blocked));
        assert!(is_blocked_path("keys/id.KEY", &blocked));
        assert!(is_blocked_path("src/.git/config", &blocked));
        assert!(!is_blocked_path("src/main.rs", &blocked));
    }

    #[test]
    fn host_allowlist_is_fail_closed() {
        assert!(!host_is_allowed("example.com", &[]));
        assert!(host_is_allowed("docs.example.com", &["example.com"]));
        assert!(!host_is_allowed("evil.example.net", &["example.com"]));
    }

    #[test]
    fn hashes_are_stable() {
        assert_eq!(sha256_hex(b"sofia"), "86846e84f9bfb2053a4823193843d22a0be24a75d304d6f8a2e4d2fac445efaa");
    }
}
