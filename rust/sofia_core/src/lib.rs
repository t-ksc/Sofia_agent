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
        assert_eq!(classify_effects("browser.navigate"), vec![Effect::Network, Effect::Read]);
    }

    #[test]
    fn hashes_are_stable() {
        assert_eq!(sha256_hex(b"sofia"), "86846e84f9bfb2053a4823193843d22a0be24a75d304d6f8a2e4d2fac445efaa");
    }
}
