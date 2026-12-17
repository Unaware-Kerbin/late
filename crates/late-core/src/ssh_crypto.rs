use crate::error::{LateError, Result};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const HYBRID_KEX: &[&str] = &[
    "mlkem768x25519-sha256",
    "sntrup761x25519-sha512",
    "sntrup761x25519-sha512@openssh.com",
];

// These raw key types can be checked against Late's fingerprint pins. The two
// RSA SHA-2 algorithms use the same public key format as ssh-rsa.
const PINNABLE_HOST_KEYS: &[&str] = &[
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "rsa-sha2-512",
    "rsa-sha2-256",
    "ssh-rsa",
];

const MAX_ALGORITHMS: usize = 64;
const MAX_ALGORITHM_LEN: usize = 128;
const MAX_QUERY_BYTES: usize = 16 * 1024;
const QUERY_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct SshCryptoSettings {
    pub key_exchange: Vec<String>,
    pub host_keys: Vec<String>,
    pub require_post_quantum: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct SshAlgorithms {
    pub key_exchange: Vec<String>,
    pub host_keys: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct SshCryptoPolicy {
    key_exchange: Vec<String>,
    host_keys: Vec<String>,
    require_post_quantum: bool,
}

impl SshCryptoPolicy {
    pub fn kex_option(&self) -> Option<String> {
        (!self.key_exchange.is_empty())
            .then(|| format!("KexAlgorithms={}", self.key_exchange.join(",")))
    }

    pub fn host_keys(&self) -> &[String] {
        &self.host_keys
    }

    pub fn requires_post_quantum(&self) -> bool {
        self.require_post_quantum
    }
}

impl SshCryptoSettings {
    pub fn resolve(&self) -> Result<SshCryptoPolicy> {
        if *self == Self::default() {
            return Ok(SshCryptoPolicy::default());
        }
        self.validate_names()?;
        self.resolve_supported(&supported_algorithms()?)
    }

    fn validate_names(&self) -> Result<()> {
        validate_names("key exchange", &self.key_exchange)?;
        validate_names("server host-key", &self.host_keys)
    }

    fn resolve_supported(&self, supported: &SshAlgorithms) -> Result<SshCryptoPolicy> {
        validate_supported("key exchange", &self.key_exchange, &supported.key_exchange)?;
        validate_supported("server host-key", &self.host_keys, &supported.host_keys)?;

        let mut key_exchange = self.key_exchange.clone();
        if self.require_post_quantum {
            if key_exchange.is_empty() {
                key_exchange.extend(HYBRID_KEX.iter().filter_map(|&algorithm| {
                    supported
                        .key_exchange
                        .iter()
                        .any(|a| a == algorithm)
                        .then(|| algorithm.into())
                }));
            } else {
                key_exchange.retain(|algorithm| HYBRID_KEX.contains(&algorithm.as_str()));
            }
            if key_exchange.is_empty() {
                return Err(LateError::Ssh(
                    "Hybrid post-quantum key exchange is required. Select a supported hybrid algorithm or upgrade OpenSSH."
                        .into(),
                ));
            }
        }

        Ok(SshCryptoPolicy {
            key_exchange,
            host_keys: self.host_keys.clone(),
            require_post_quantum: self.require_post_quantum,
        })
    }
}

/// Query the capabilities of the local OpenSSH executable without opening a connection.
pub fn supported_algorithms() -> Result<SshAlgorithms> {
    let key_exchange = query_algorithms("KexAlgorithms")?;
    let host_keys = query_algorithms("HostKeyAlgorithms")?
        .into_iter()
        .filter(|name| PINNABLE_HOST_KEYS.contains(&name.as_str()))
        .collect();
    Ok(SshAlgorithms {
        key_exchange,
        host_keys,
    })
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_ALGORITHM_LEN
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'@' | b'.' | b'_'))
}

fn validate_names(kind: &str, names: &[String]) -> Result<()> {
    if names.len() > MAX_ALGORITHMS || names.iter().any(|name| !valid_name(name)) {
        return Err(LateError::Ssh(format!(
            "Invalid {kind} algorithm list. Enter exact algorithm names."
        )));
    }
    Ok(())
}

fn validate_supported(kind: &str, names: &[String], supported: &[String]) -> Result<()> {
    if let Some(name) = names.iter().find(|name| !supported.contains(name)) {
        return Err(LateError::Ssh(format!(
            "Unsupported {kind} algorithm: {name}"
        )));
    }
    Ok(())
}

fn query_algorithms(kind: &str) -> Result<Vec<String>> {
    let query_error = || LateError::Ssh(format!("Could not query OpenSSH {kind} on this computer"));
    let mut child = Command::new("ssh")
        .args(["-Q", kind])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| query_error())?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(query_error());
    };
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let result = stdout
            .take((MAX_QUERY_BYTES + 1) as u64)
            .read_to_end(&mut output);
        let _ = tx.send(result.map(|_| output));
    });

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < QUERY_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(10))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(query_error());
            }
        }
    };
    if !status.success() {
        return Err(query_error());
    }
    let output = rx
        .recv_timeout(QUERY_TIMEOUT.saturating_sub(started.elapsed()))
        .map_err(|_| query_error())?
        .map_err(|_| query_error())?;
    if output.len() > MAX_QUERY_BYTES {
        return Err(query_error());
    }
    let output = std::str::from_utf8(&output).map_err(|_| query_error())?;
    let names: Vec<String> = output
        .lines()
        .filter(|line| valid_name(line))
        .map(str::to_owned)
        .collect();
    if names.is_empty() {
        return Err(query_error());
    }
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn installed() -> SshAlgorithms {
        SshAlgorithms {
            key_exchange: ["curve25519-sha256", HYBRID_KEX[2], HYBRID_KEX[0]]
                .map(str::to_owned)
                .to_vec(),
            host_keys: ["ssh-ed25519", "rsa-sha2-512"].map(str::to_owned).to_vec(),
        }
    }

    #[test]
    fn automatic_settings_preserve_openssh_config() {
        let config: SshCryptoSettings = serde_json::from_str("{}").unwrap();
        let policy = config.resolve().unwrap();
        assert_eq!(policy.kex_option(), None);
        assert!(policy.host_keys().is_empty());
        assert!(!policy.requires_post_quantum());
    }

    #[test]
    fn exact_order_and_single_host_key_are_preserved() {
        let settings = SshCryptoSettings {
            key_exchange: ["curve25519-sha256", HYBRID_KEX[0]]
                .map(str::to_owned)
                .to_vec(),
            host_keys: vec!["rsa-sha2-512".into()],
            require_post_quantum: false,
        };
        let policy = settings.resolve_supported(&installed()).unwrap();
        assert_eq!(
            policy.kex_option().as_deref(),
            Some("KexAlgorithms=curve25519-sha256,mlkem768x25519-sha256")
        );
        assert_eq!(policy.host_keys(), ["rsa-sha2-512"]);
    }

    #[test]
    fn strict_automatic_prefers_mlkem_and_supports_legacy_sntrup_name() {
        let settings = SshCryptoSettings {
            require_post_quantum: true,
            ..Default::default()
        };
        let policy = settings.resolve_supported(&installed()).unwrap();
        assert!(policy.requires_post_quantum());
        assert_eq!(
            policy.kex_option().as_deref(),
            Some("KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com")
        );
    }

    #[test]
    fn strict_selection_removes_classical_fallback_without_reordering() {
        let mut settings = SshCryptoSettings {
            key_exchange: [HYBRID_KEX[2], "curve25519-sha256", HYBRID_KEX[0]]
                .map(str::to_owned)
                .to_vec(),
            require_post_quantum: true,
            ..Default::default()
        };
        assert_eq!(
            settings
                .resolve_supported(&installed())
                .unwrap()
                .kex_option()
                .as_deref(),
            Some("KexAlgorithms=sntrup761x25519-sha512@openssh.com,mlkem768x25519-sha256")
        );
        settings.key_exchange = vec!["curve25519-sha256".into()];
        assert!(settings.resolve_supported(&installed()).is_err());
    }

    #[test]
    fn rejects_unsupported_and_non_literal_algorithm_names() {
        for value in [
            " x25519", "x25519 ", "*", "foo?", "-foo", "+foo", "^foo", "foo,bar", "foo\nbar", "",
        ] {
            let settings = SshCryptoSettings {
                key_exchange: vec![value.into()],
                ..Default::default()
            };
            assert!(settings.validate_names().is_err(), "accepted {value:?}");
        }
        let settings = SshCryptoSettings {
            host_keys: vec!["ssh-ed25519-cert-v01@openssh.com".into()],
            ..Default::default()
        };
        assert!(settings.resolve_supported(&installed()).is_err());
    }
}
