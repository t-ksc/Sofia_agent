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
        "git.diff" | "project.verify" => vec![Effect::Read],
        "desktop.workspace.write_file" | "workspace.write_file" | "workspace.apply_patch" => vec![Effect::Write],
        "desktop.process.run" | "terminal.run" => vec![Effect::Shell, Effect::Network],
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_tools_are_privileged() {
        assert_eq!(classify_effects("plugin.unknown"), vec![Effect::Destructive]);
    }

    #[test]
    fn browser_navigation_is_network_read() {
        assert_eq!(classify_effects("browser.navigate"), vec![Effect::Network, Effect::Read]);
    }

    #[test]
    fn hashes_are_stable() {
        assert_eq!(sha256_hex(b"sofia"), "86846e84f9bfb2053a4823193843d22a0be24a75d304d6f8a2e4d2fac445efaa");
    }
}
