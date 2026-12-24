//! Native primitives for Sofia Agent. Policy and orchestration remain in Python.
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Nonce,
};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect { Read, Write, Shell, Network, Browser, Destructive }

impl Effect {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read", Self::Write => "write", Self::Shell => "shell",
            Self::Network => "network", Self::Browser => "browser",
            Self::Destructive => "destructive",
        }
    }
}

/// Mirror of python/sofia_runtime/security.py. Unknown tools are privileged by default.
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

/// Generate cryptographically secure key/nonce material from the operating system RNG.
pub fn random_bytes(length: usize) -> Result<Vec<u8>, String> {
    if length == 0 || length > 4096 { return Err("random byte length must be between 1 and 4096".into()); }
    let mut out = vec![0u8; length];
    getrandom::getrandom(&mut out).map_err(|_| "operating system random generator unavailable".to_string())?;
    Ok(out)
}

/// Authenticated encryption. The caller must bind context (tenant, record type, schema) in AAD.
pub fn encrypt_aead(key: &[u8], nonce: &[u8], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 32 { return Err("ChaCha20-Poly1305 key must be exactly 32 bytes".into()); }
    if nonce.len() != 12 { return Err("ChaCha20-Poly1305 nonce must be exactly 12 bytes".into()); }
    let cipher = ChaCha20Poly1305::new_from_slice(key).map_err(|_| "invalid encryption key".to_string())?;
    cipher.encrypt(Nonce::from_slice(nonce), Payload { msg: plaintext, aad })
        .map_err(|_| "authenticated encryption failed".to_string())
}

pub fn decrypt_aead(key: &[u8], nonce: &[u8], ciphertext: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 32 { return Err("ChaCha20-Poly1305 key must be exactly 32 bytes".into()); }
    if nonce.len() != 12 { return Err("ChaCha20-Poly1305 nonce must be exactly 12 bytes".into()); }
    let cipher = ChaCha20Poly1305::new_from_slice(key).map_err(|_| "invalid encryption key".to_string())?;
    cipher.decrypt(Nonce::from_slice(nonce), Payload { msg: ciphertext, aad })
        .map_err(|_| "authentication failed: ciphertext or associated data was modified".to_string())
}

pub fn derive_key(master: &[u8], salt: &[u8], info: &[u8]) -> Result<Vec<u8>, String> {
    if master.len() < 32 { return Err("master key must contain at least 32 bytes".into()); }
    if salt.len() < 16 { return Err("HKDF salt must contain at least 16 bytes".into()); }
    let hk = Hkdf::<Sha256>::new(Some(salt), master);
    let mut out = vec![0u8; 32];
    hk.expand(info, &mut out).map_err(|_| "HKDF expansion failed".to_string())?;
    Ok(out)
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() < 32 { return Err("HMAC key must contain at least 32 bytes".into()); }
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| "invalid HMAC key".to_string())?;
    mac.update(message);
    Ok(mac.finalize().into_bytes().to_vec())
}

#[cfg(feature = "python")]
mod python_bindings {
    use super::*;
    use pyo3::{exceptions::PyValueError, prelude::*};

    fn value_error(error: String) -> PyErr { PyValueError::new_err(error) }

    #[pyfunction(name = "classify_effects")]
    fn py_classify_effects(tool_name: &str) -> Vec<String> {
        classify_effects(tool_name).into_iter().map(|effect| effect.as_str().to_owned()).collect()
    }
    #[pyfunction(name = "sha256_hex")]
    fn sha256_hex_py(input: Vec<u8>) -> String { sha256_hex(&input) }
    #[pyfunction]
    fn random_bytes_py(length: usize) -> PyResult<Vec<u8>> { random_bytes(length).map_err(value_error) }
    #[pyfunction]
    fn encrypt_aead_py(key: Vec<u8>, nonce: Vec<u8>, plaintext: Vec<u8>, aad: Vec<u8>) -> PyResult<Vec<u8>> {
        encrypt_aead(&key, &nonce, &plaintext, &aad).map_err(value_error)
    }
    #[pyfunction]
    fn decrypt_aead_py(key: Vec<u8>, nonce: Vec<u8>, ciphertext: Vec<u8>, aad: Vec<u8>) -> PyResult<Vec<u8>> {
        decrypt_aead(&key, &nonce, &ciphertext, &aad).map_err(value_error)
    }
    #[pyfunction]
    fn derive_key_py(master: Vec<u8>, salt: Vec<u8>, info: Vec<u8>) -> PyResult<Vec<u8>> {
        derive_key(&master, &salt, &info).map_err(value_error)
    }
    #[pyfunction]
    fn hmac_sha256_py(key: Vec<u8>, message: Vec<u8>) -> PyResult<Vec<u8>> {
        hmac_sha256(&key, &message).map_err(value_error)
    }

    #[pymodule]
    fn _sofia_core(module: &Bound<'_, PyModule>) -> PyResult<()> {
        module.add_function(wrap_pyfunction!(py_classify_effects, module)?)?;
        module.add_function(wrap_pyfunction!(sha256_hex_py, module)?)?;
        module.add_function(wrap_pyfunction!(random_bytes_py, module)?)?;
        module.add_function(wrap_pyfunction!(encrypt_aead_py, module)?)?;
        module.add_function(wrap_pyfunction!(decrypt_aead_py, module)?)?;
        module.add_function(wrap_pyfunction!(derive_key_py, module)?)?;
        module.add_function(wrap_pyfunction!(hmac_sha256_py, module)?)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn unknown_tools_are_privileged() { assert_eq!(classify_effects("plugin.unknown"), vec![Effect::Destructive]); }
    #[test] fn browser_navigation_is_network_read() { assert_eq!(classify_effects("browser.navigate"), vec![Effect::Network, Effect::Read]); }
    #[test] fn hashes_are_stable() { assert_eq!(sha256_hex(b"sofia"), "86846e84f9bfb2053a4823193843d22a0be24a75d304d6f8a2e4d2fac445efaa"); }
    #[test] fn aead_round_trip_and_tamper_detection() {
        let key = [7u8; 32]; let nonce = [9u8; 12]; let aad = b"tenant-a:memory:v1";
        let encrypted = encrypt_aead(&key, &nonce, b"private memory", aad).unwrap();
        assert_eq!(decrypt_aead(&key, &nonce, &encrypted, aad).unwrap(), b"private memory");
        assert!(decrypt_aead(&key, &nonce, &encrypted, b"tenant-b:memory:v1").is_err());
        let mut tampered = encrypted.clone(); tampered[0] ^= 1;
        assert!(decrypt_aead(&key, &nonce, &tampered, aad).is_err());
    }
    #[test] fn hkdf_is_context_separated() {
        let a = derive_key(&[1u8;32], &[2u8;16], b"sofia/memory").unwrap();
        let b = derive_key(&[1u8;32], &[2u8;16], b"sofia/audit").unwrap();
        assert_ne!(a,b);
    }
    #[test] fn random_bytes_rejects_unbounded_requests() { assert!(random_bytes(0).is_err()); assert!(random_bytes(4097).is_err()); }
}
