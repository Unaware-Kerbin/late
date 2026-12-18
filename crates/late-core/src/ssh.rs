use crate::config::LatePaths;
use crate::error::{LateError, Result};
use crate::known_hosts::{
    parse_keyscan_entries, pick_keyscan_entry_for_pin, routed_host_key, sanitized_host_key_algo,
    HostKeyCheck, KeyscanEntry, KnownHosts,
};
use crate::secrets::SecretStore;
use crate::ssh_crypto::SshCryptoPolicy;
use crate::types::{AuthProfile, Device};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::{broadcast, mpsc};
use zeroize::Zeroize;

pub struct SshIo {
    pub tx: mpsc::Sender<Vec<u8>>,
    pub rx: broadcast::Receiver<Vec<u8>>,
    pub resize: mpsc::Sender<(u32, u32)>,
    pub close: mpsc::Sender<()>,
}

pub struct SshConnectOpts<'a> {
    pub accept_unknown_host: bool,
    pub replace_host_key: bool,
    pub expected_host_key: Option<&'a str>,
}

/// PuTTY-like one-shot budget for TCP + SSH. No silent retry loop.
pub const SSH_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const KEYSCAN_TIMEOUT: Duration = Duration::from_secs(8);
/// Parallel `session.open` thunders `ssh-keyscan`; some NOS close extra probes and
/// omit key types. Reuse a fresh scan briefly so concurrent opens see the same set.
const KEYSCAN_CACHE_TTL: Duration = Duration::from_secs(8);
const KEYSCAN_PIN_RETRIES: usize = 2;

static KEYSCAN_CACHE: Mutex<Option<(Instant, HashMap<String, String>)>> = Mutex::new(None);
/// Serialize live keyscan probes — many NOS drop concurrent `ssh-keyscan`.
static KEYSCAN_GATE: Mutex<()> = Mutex::new(());

pub fn verify_fingerprint(
    host: &str,
    port: u16,
    fingerprint: &str,
    crypto: &SshCryptoPolicy,
) -> Result<()> {
    let selected = probe_keyscan_for_pin(host, port, Some(fingerprint), crypto)?;
    if selected.fingerprint != fingerprint {
        return Err(LateError::Ssh(
            "fingerprint does not match the host key Late just scanned".into(),
        ));
    }
    Ok(())
}

fn keyscan_cache_key(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}

fn keyscan_cache_get(host: &str, port: u16) -> Option<String> {
    let mut guard = KEYSCAN_CACHE.lock().ok()?;
    let Some((built, map)) = guard.as_mut() else {
        return None;
    };
    if built.elapsed() > KEYSCAN_CACHE_TTL {
        *guard = None;
        return None;
    }
    map.get(&keyscan_cache_key(host, port)).cloned()
}

fn keyscan_cache_put(host: &str, port: u16, text: &str) {
    let Ok(mut guard) = KEYSCAN_CACHE.lock() else {
        return;
    };
    let now = Instant::now();
    match guard.as_mut() {
        Some((built, map)) if built.elapsed() <= KEYSCAN_CACHE_TTL => {
            map.insert(keyscan_cache_key(host, port), text.to_string());
        }
        _ => {
            let mut map = HashMap::new();
            map.insert(keyscan_cache_key(host, port), text.to_string());
            *guard = Some((now, map));
        }
    }
}

fn display_host(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("{host}:{port}")
    }
}

pub fn unable_to_connect(host: &str, port: u16, cause: &str, reason: &str) -> LateError {
    LateError::UnableToConnect {
        host: display_host(host, port),
        reason: reason.to_string(),
        cause: cause.to_string(),
    }
}

/// Map I/O / OpenSSH text to a canned reason. Never returns caller secrets.
pub fn classify_connect_io(err: &std::io::Error) -> (&'static str, &'static str) {
    classify_connect_text(&err.to_string()).unwrap_or_else(|| match err.kind() {
        std::io::ErrorKind::TimedOut => ("timeout", "connection timed out"),
        std::io::ErrorKind::ConnectionRefused => ("refused", "connection refused"),
        std::io::ErrorKind::ConnectionReset => ("failed", "connection reset"),
        std::io::ErrorKind::AddrNotAvailable => ("unreachable", "address not available"),
        _ => ("failed", "unable to connect"),
    })
}

pub fn classify_connect_text(text: &str) -> Option<(&'static str, &'static str)> {
    let s = text.to_ascii_lowercase();
    if s.contains("permission denied")
        || s.contains("authentication failed")
        || s.contains("too many authentication")
        || s.contains("auth fail")
    {
        Some(("auth", "authentication failed"))
    } else if s.contains("no matching key exchange method") || s.contains("no matching host key type") {
        Some(("failed", "the server offers none of the allowed SSH algorithms"))
    } else if s.contains("timed out") || s.contains("timeout") || s.contains("connection timed out")
    {
        Some(("timeout", "connection timed out"))
    } else if s.contains("connection refused") || s.contains("actively refused") {
        Some(("refused", "connection refused"))
    } else if s.contains("no route to host")
        || s.contains("network is unreachable")
        || s.contains("host is unreachable")
        || s.contains("network unreachable")
    {
        Some(("unreachable", "no route to host"))
    } else if s.contains("name or service not known")
        || s.contains("nodename nor servname")
        || s.contains("temporary failure in name resolution")
        || s.contains("not known")
    {
        Some(("failed", "could not resolve host"))
    } else {
        None
    }
}

fn resolve_addrs(host: &str, port: u16, timeout: Duration) -> Result<Vec<std::net::SocketAddr>> {
    let host_owned = host.to_string();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let r = (host_owned.as_str(), port)
            .to_socket_addrs()
            .map(|i| i.collect::<Vec<_>>());
        let _ = tx.send(r);
    });
    match rx.recv_timeout(timeout) {
        Ok(Ok(addrs)) if !addrs.is_empty() => Ok(addrs),
        Ok(Ok(_)) => Err(unable_to_connect(
            host,
            port,
            "failed",
            "could not resolve host",
        )),
        Ok(Err(e)) => {
            let (cause, reason) = classify_connect_io(&e);
            Err(unable_to_connect(host, port, cause, reason))
        }
        Err(_) => Err(unable_to_connect(
            host,
            port,
            "timeout",
            "connection timed out",
        )),
    }
}

/// TCP connect with a finite timeout. One attempt per resolved address, then fail.
pub fn preflight_tcp(host: &str, port: u16, timeout: Duration) -> Result<()> {
    let addrs = resolve_addrs(host, port, timeout)?;
    let start = Instant::now();
    let mut last: Option<std::io::Error> = None;
    for addr in addrs {
        let remain = timeout.saturating_sub(start.elapsed());
        if remain.is_zero() {
            return Err(unable_to_connect(
                host,
                port,
                "timeout",
                "connection timed out",
            ));
        }
        match TcpStream::connect_timeout(&addr, remain) {
            Ok(stream) => {
                drop(stream);
                return Ok(());
            }
            Err(e) => last = Some(e),
        }
    }
    match last {
        Some(e) => {
            let (cause, reason) = classify_connect_io(&e);
            Err(unable_to_connect(host, port, cause, reason))
        }
        None => Err(unable_to_connect(host, port, "failed", "unable to connect")),
    }
}

fn wait_command(
    mut cmd: Command,
    timeout: Duration,
    host: &str,
    port: u16,
) -> Result<(Vec<u8>, Vec<u8>, bool)> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| LateError::Ssh(format!("ssh: {e}")))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_h = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stdout {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let err_h = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut r) = stderr {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = out_h.join().unwrap_or_default();
                let err = err_h.join().unwrap_or_default();
                return Ok((out, err, status.success()));
            }
            Ok(None) => {
                if start.elapsed() > timeout {
                    let _ = child.kill();
                    let give_up = Instant::now() + Duration::from_millis(400);
                    let mut reaped = false;
                    while Instant::now() < give_up {
                        if child.try_wait().ok().flatten().is_some() {
                            reaped = true;
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(15));
                    }
                    if reaped {
                        let _ = out_h.join();
                        let _ = err_h.join();
                    } else {
                        // Child::drop waits; do not block the connect attempt.
                        std::mem::forget(child);
                    }
                    return Err(unable_to_connect(
                        host,
                        port,
                        "timeout",
                        "connection timed out",
                    ));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(LateError::Ssh(format!("ssh: {e}")));
            }
        }
    }
}

fn probe_keyscan_text_uncached(host: &str, port: u16) -> Result<String> {
    preflight_tcp(host, port, SSH_CONNECT_TIMEOUT)?;
    let mut cmd = Command::new("ssh-keyscan");
    cmd.args([
        "-T",
        "5",
        "-t",
        "ed25519,ecdsa,rsa",
        "-p",
        &port.to_string(),
        host,
    ]);
    let (stdout, stderr, _ok) = wait_command(cmd, KEYSCAN_TIMEOUT, host, port)?;
    let text = String::from_utf8_lossy(&stdout).into_owned();
    if !parse_keyscan_entries(&text).is_empty() {
        return Ok(text);
    }
    let combined = format!("{text}\n{}", String::from_utf8_lossy(&stderr));
    if let Some((cause, reason)) = classify_connect_text(&combined) {
        return Err(unable_to_connect(host, port, cause, reason));
    }
    Err(unable_to_connect(host, port, "failed", "no SSH banner"))
}

fn probe_keyscan_text(host: &str, port: u16) -> Result<String> {
    if let Some(cached) = keyscan_cache_get(host, port) {
        return Ok(cached);
    }
    let _gate = KEYSCAN_GATE
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = keyscan_cache_get(host, port) {
        return Ok(cached);
    }
    let text = probe_keyscan_text_uncached(host, port)?;
    keyscan_cache_put(host, port, &text);
    Ok(text)
}

fn matches_host_key(algorithm: &str, key_type: &str) -> bool {
    algorithm == key_type
        || (key_type == "ssh-rsa" && matches!(algorithm, "rsa-sha2-512" | "rsa-sha2-256"))
}

fn select_keyscan_entry(
    text: &str,
    entries: &[KeyscanEntry],
    pinned: Option<&str>,
    allowed: &[String],
) -> Result<KeyscanEntry> {
    if allowed.is_empty() {
        return pick_keyscan_entry_for_pin(text, pinned);
    }
    if let Some(key) = pinned.and_then(|fp| entries.iter().find(|key| key.fingerprint == fp)) {
        if allowed.iter().any(|algo| matches_host_key(algo, &key.algo)) {
            return Ok(key.clone());
        }
        return Err(LateError::Ssh(format!(
            "The pinned {} host key is excluded by Advanced SSH settings.",
            key.algo
        )));
    }
    for algo in allowed {
        if let Some(key) = entries.iter().find(|key| matches_host_key(algo, &key.algo)) {
            return Ok(key.clone());
        }
    }
    Err(LateError::Ssh(
        "The server presents none of the host key types selected in Advanced SSH settings.".into(),
    ))
}

fn probe_keyscan_for_pin(
    host: &str,
    port: u16,
    pinned: Option<&str>,
    crypto: &SshCryptoPolicy,
) -> Result<KeyscanEntry> {
    let mut text = probe_keyscan_text(host, port)?;
    let mut entries = parse_keyscan_entries(&text);
    // If the pin is missing from a partial scan (common under concurrent keyscan
    // pressure), bypass the cache and retry a few times before declaring mismatch.
    if let Some(pinned) = pinned {
        let mut tries = 0;
        while !entries.iter().any(|e| e.fingerprint == pinned) && tries < KEYSCAN_PIN_RETRIES {
            tries += 1;
            std::thread::sleep(Duration::from_millis(120 * tries as u64));
            text = probe_keyscan_text_uncached(host, port)?;
            keyscan_cache_put(host, port, &text);
            entries = parse_keyscan_entries(&text);
        }
    }
    if entries.is_empty() {
        return Err(unable_to_connect(host, port, "failed", "no SSH banner"));
    }
    select_keyscan_entry(&text, &entries, pinned, crypto.host_keys())
}

pub(crate) fn confined_identity(profile: &AuthProfile) -> Result<Option<PathBuf>> {
    match profile
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(key) => Ok(Some(crate::confine::confine_identity_path(key)?)),
        None => Ok(None),
    }
}

fn write_openssh_known_hosts(
    paths: &LatePaths,
    line: &str,
) -> Result<PathBuf> {
    let dir = paths.data.join("ssh-known");
    crate::fsutil::mkdir_private(&dir)?;
    // Each process verifies the exact key selected for that attempt.
    let path = dir.join(format!("{:x}.known", Sha256::digest(line.as_bytes())));
    crate::fsutil::write_private(&path, format!("{line}\n"))?;
    Ok(path)
}

/// OpenSSH will only connect if this host was already pinned in Late's TOML store.
fn pinned_known_hosts_file(
    host: &str,
    port: u16,
    jump: Option<&str>,
    paths: &LatePaths,
    crypto: &SshCryptoPolicy,
) -> Result<(PathBuf, String)> {
    let known = KnownHosts::load(paths)?;
    let hk = routed_host_key(host, port, jump);
    let pinned = known.pins.get(&hk).cloned();
    let chosen = match jump {
        Some(jump) => probe_keyscan_via_jump(host, port, pinned.as_deref(), jump, crypto)?,
        None => probe_keyscan_for_pin(host, port, pinned.as_deref(), crypto)?,
    };
    match known.check(&hk, &chosen.fingerprint) {
        HostKeyCheck::Match => {}
        HostKeyCheck::Unknown => {
            return Err(LateError::Ssh(format!(
                "host {hk} is not pinned; open an SSH session first"
            )));
        }
        HostKeyCheck::Mismatch { pinned, presented } => {
            return Err(LateError::HostKeyMismatch {
                host: hk,
                pinned,
                presented,
            });
        }
    }
    let path = write_openssh_known_hosts(paths, &chosen.line)?;
    Ok((path, chosen.algo))
}

fn check_host_key(
    known: &KnownHosts,
    host: &str,
    presented: &str,
    opts: &SshConnectOpts<'_>,
) -> Result<()> {
    if let Some(expected) = opts.expected_host_key {
        if expected != presented {
            return Err(match known.pins.get(host) {
                Some(pinned) => LateError::HostKeyMismatch {
                    host: host.into(),
                    pinned: pinned.clone(),
                    presented: presented.into(),
                },
                None => LateError::HostKeyUntrusted {
                    host: host.into(),
                    presented: presented.into(),
                },
            });
        }
    }
    match known.check(host, presented) {
        HostKeyCheck::Match => Ok(()),
        HostKeyCheck::Unknown if opts.accept_unknown_host => Ok(()),
        HostKeyCheck::Unknown => Err(LateError::HostKeyUntrusted {
            host: host.into(),
            presented: presented.into(),
        }),
        HostKeyCheck::Mismatch { .. } if opts.replace_host_key && opts.expected_host_key.is_some() => Ok(()),
        HostKeyCheck::Mismatch { pinned, presented } => Err(LateError::HostKeyMismatch {
            host: host.into(),
            pinned,
            presented,
        }),
    }
}

pub fn open_ssh(
    device: &Device,
    profile: &AuthProfile,
    secrets: &SecretStore,
    known: &KnownHosts,
    paths: &LatePaths,
    opts: SshConnectOpts<'_>,
    confirm_pin: impl FnOnce(&str, Option<&str>, &str) -> Result<()>,
    crypto: &SshCryptoPolicy,
    cols: u32,
    rows: u32,
    session_password: Option<String>,
) -> Result<(SshIo, String)> {
    let host = device
        .host
        .clone()
        .ok_or_else(|| LateError::Ssh("device has no host".into()))?;
    let port = device.port.unwrap_or(22);
    let jump = device
        .jump_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    if let Some(ref j) = jump {
        validate_jump(j)?;
    }
    let hk = routed_host_key(&host, port, jump.as_deref());
    let pinned = known.pins.get(&hk).map(String::as_str);
    let chosen = match &jump {
        Some(j) => probe_keyscan_via_jump(&host, port, pinned, j, crypto)?,
        None => probe_keyscan_for_pin(&host, port, pinned, crypto)?,
    };
    let presented = chosen.fingerprint.clone();
    let algo = chosen.algo.clone();
    check_host_key(known, &hk, &presented, &opts)?;
    confirm_pin(&hk, pinned, &presented)?;
    let kh = write_openssh_known_hosts(paths, &chosen.line)?;

    let mut password = match session_password.filter(|s| !s.is_empty()) {
        Some(p) => Some(p),
        None if profile.has_password => secrets.get(&profile.id)?,
        None => None,
    };
    let using_password = password.as_ref().is_some_and(|s| !s.is_empty());

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows as u16,
            cols: cols as u16,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| LateError::Ssh(e.to_string()))?;

    let mut cmd = CommandBuilder::new("ssh");
    cmd.arg("-tt");
    apply_strict_host_opts_pty(&mut cmd, &kh);
    if let Some(ref j) = jump {
        cmd.arg("-o");
        cmd.arg(proxy_jump_option(j, crypto)?);
    }
    apply_crypto_pty(&mut cmd, crypto, &algo, jump.is_some());
    cmd.arg("-p");
    cmd.arg(port.to_string());
    if let Some(key) = confined_identity(profile)? {
        cmd.arg("-i");
        cmd.arg(key.as_os_str());
    }
    if !profile.use_agent {
        cmd.arg("-o");
        cmd.arg("IdentitiesOnly=yes");
    }
    cmd.arg(format!("{}@{}", profile.username, host));
    if using_password {
        cmd.arg("-o");
        cmd.arg("PreferredAuthentications=keyboard-interactive,password");
        cmd.arg("-o");
        cmd.arg("NumberOfPasswordPrompts=1");
    }
    let _askpass = if let Some(ref pw) = password {
        let (wrapped, guard) = wrap_pty_password(cmd, pw)?;
        cmd = wrapped;
        guard
    } else {
        AskpassCleanup::none()
    };
    if let Some(mut pw) = password.take() {
        pw.zeroize();
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| LateError::Ssh(e.to_string()))?;

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| LateError::Ssh(e.to_string()))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| LateError::Ssh(e.to_string()))?;
    let master = pair.master;

    let (in_tx, in_rx) = mpsc::channel::<Vec<u8>>(256);
    let (out_tx, out_rx) = broadcast::channel::<Vec<u8>>(256);
    let (resize_tx, resize_rx) = mpsc::channel::<(u32, u32)>(8);
    let (close_tx, close_rx) = mpsc::channel::<()>(1);
    let reader_close = close_tx.clone();
    let io_handle = tokio::runtime::Handle::try_current().ok();

    std::thread::spawn(move || {
        crate::pty_io::pump_writes(
            writer,
            in_rx,
            resize_rx,
            close_rx,
            |(c, r)| {
                let _ = master.resize(PtySize {
                    rows: r as u16,
                    cols: c as u16,
                    pixel_width: 0,
                    pixel_height: 0,
                });
            },
            io_handle,
        );
        let _ = child.kill();
        let _ = child.wait();
    });

    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let _ = out_tx.send(buf[..n].to_vec());
                }
                Err(_) => break,
            }
        }
        let _ = reader_close.try_send(());
    });

    Ok((
        SshIo {
            tx: in_tx,
            rx: out_rx,
            resize: resize_tx,
            close: close_tx,
        },
        presented,
    ))
}

pub fn exec_bytes(
    device: &Device,
    profile: &AuthProfile,
    secrets: &SecretStore,
    command: &str,
    timeout: std::time::Duration,
    max_stdout: usize,
) -> Result<(Vec<u8>, String)> {
    let crypto = crate::config::load_settings_for(secrets.paths())?.ssh_crypto.resolve()?;
    let (out, err, ok) = exec_bytes_result(device, profile, secrets, command, timeout, max_stdout, &crypto)?;
    if !ok && !crate::pcap::looks_like_pcap(&out) {
        return Err(LateError::Ssh(crate::pcap::explain_remote_capture_failure(
            &out, &err,
        )));
    }
    Ok((out, err))
}

pub fn exec_bytes_result(
    device: &Device,
    profile: &AuthProfile,
    secrets: &SecretStore,
    command: &str,
    timeout: std::time::Duration,
    max_stdout: usize,
    crypto: &SshCryptoPolicy,
) -> Result<(Vec<u8>, String, bool)> {
    let host = device
        .host
        .clone()
        .ok_or_else(|| LateError::Ssh("device has no host".into()))?;
    let port = device.port.unwrap_or(22);
    let mut password = if profile.has_password {
        secrets.get(&profile.id)?
    } else {
        None
    };
    let mut cmd = ssh_command_with_secret("ssh", password.as_deref())?;
    cmd.arg("-T");
    if profile.has_password {
        cmd.arg("-o")
            .arg("PreferredAuthentications=keyboard-interactive,password");
        cmd.arg("-o").arg("NumberOfPasswordPrompts=1");
    } else {
        cmd.arg("-o").arg("BatchMode=yes");
    }
    apply_strict_host_opts_std(&mut cmd, &host, port, device.jump_host.as_deref(), secrets.paths(), crypto)?;
    cmd.arg("-o").arg("LogLevel=ERROR");
    cmd.arg("-o")
        .arg("ConnectTimeout=8")
        .arg("-p")
        .arg(port.to_string());
    if let Some(key) = confined_identity(profile)? {
        cmd.arg("-i").arg(key);
    }
    if !profile.use_agent {
        cmd.arg("-o").arg("IdentitiesOnly=yes");
    }
    cmd.arg(format!("{}@{}", profile.username, host));
    cmd.arg(command);
    if let Some(mut pw) = password.take() {
        pw.zeroize();
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| LateError::Ssh(format!("ssh exec: {e}")))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_h = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = stdout {
            use std::io::Read;
            let _ = r.take(max_stdout as u64 + 1).read_to_end(&mut buf);
        }
        buf
    });
    let err_h = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stderr {
            use std::io::Read;
            let _ = r.read_to_string(&mut s);
        }
        s
    });
    let start = std::time::Instant::now();
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| LateError::Ssh(e.to_string()))?
        {
            let out = out_h.join().unwrap_or_default();
            let err = err_h.join().unwrap_or_default();
            if out.len() > max_stdout {
                return Err(LateError::Ssh("remote capture exceeded size limit".into()));
            }
            return Ok((out, err, status.success()));
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            let out = out_h.join().unwrap_or_default();
            let err = err_h.join().unwrap_or_default();
            if crate::pcap::looks_like_pcap(&out) {
                return Ok((out, err, true));
            }
            return Err(LateError::Ssh(format!(
                "remote capture timed out: {}",
                crate::pcap::explain_remote_capture_failure(&out, &err)
            )));
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
}

pub fn spawn_exec(
    device: &Device,
    profile: &AuthProfile,
    secrets: &SecretStore,
    command: &str,
    crypto: &SshCryptoPolicy,
) -> Result<std::process::Child> {
    let host = device
        .host
        .clone()
        .ok_or_else(|| LateError::Ssh("device has no host".into()))?;
    let port = device.port.unwrap_or(22);
    let mut password = if profile.has_password {
        secrets.get(&profile.id)?
    } else {
        None
    };
    let mut cmd = ssh_command_with_secret("ssh", password.as_deref())?;
    cmd.arg("-T");
    if profile.has_password {
        cmd.arg("-o")
            .arg("PreferredAuthentications=keyboard-interactive,password");
        cmd.arg("-o").arg("NumberOfPasswordPrompts=1");
    } else {
        cmd.arg("-o").arg("BatchMode=yes");
    }
    apply_strict_host_opts_std(&mut cmd, &host, port, device.jump_host.as_deref(), secrets.paths(), crypto)?;
    cmd.arg("-o").arg("LogLevel=ERROR");
    cmd.arg("-o")
        .arg("ConnectTimeout=8")
        .arg("-p")
        .arg(port.to_string());
    if let Some(key) = confined_identity(profile)? {
        cmd.arg("-i").arg(key);
    }
    if !profile.use_agent {
        cmd.arg("-o").arg("IdentitiesOnly=yes");
    }
    cmd.arg(format!("{}@{}", profile.username, host));
    cmd.arg(command);
    if let Some(mut pw) = password.take() {
        pw.zeroize();
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    cmd.spawn()
        .map_err(|e| LateError::Ssh(format!("ssh exec: {e}")))
}

/// Interactive SSH CLI (network OS or unix). Used when `ssh -T` cannot run a unix one-liner.
pub struct CliSession {
    child: Box<dyn portable_pty::Child + Send>,
    writer: Box<dyn Write + Send>,
    rx: std::sync::mpsc::Receiver<Vec<u8>>,
    acc: Vec<u8>,
}

impl Drop for CliSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

impl CliSession {
    pub fn open(device: &Device, profile: &AuthProfile, secrets: &SecretStore, crypto: &SshCryptoPolicy) -> Result<Self> {
        let host = device
            .host
            .clone()
            .ok_or_else(|| LateError::Ssh("device has no host".into()))?;
        let port = device.port.unwrap_or(22);
        let mut password = if profile.has_password {
            secrets.get(&profile.id)?
        } else {
            None
        };
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 40,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| LateError::Ssh(e.to_string()))?;
        let jump = device.jump_host.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let (kh, algo) = pinned_known_hosts_file(&host, port, jump, secrets.paths(), crypto)?;
        let mut cmd = CommandBuilder::new("ssh");
        cmd.arg("-tt");
        apply_strict_host_opts_pty(&mut cmd, &kh);
        if let Some(jump) = jump {
            cmd.arg("-o");
            cmd.arg(proxy_jump_option(jump, crypto)?);
        }
        apply_crypto_pty(&mut cmd, crypto, &algo, jump.is_some());
        cmd.arg("-p");
        cmd.arg(port.to_string());
        if let Some(key) = confined_identity(profile)? {
            cmd.arg("-i");
            cmd.arg(key.as_os_str());
        }
        if !profile.use_agent {
            cmd.arg("-o");
            cmd.arg("IdentitiesOnly=yes");
        }
        cmd.arg(format!("{}@{}", profile.username, host));
        if profile.has_password {
            cmd.arg("-o");
            cmd.arg("PreferredAuthentications=keyboard-interactive,password");
            cmd.arg("-o");
            cmd.arg("NumberOfPasswordPrompts=1");
        } else {
            // Agent/key only: never block on an interactive password prompt (that
            // made SSH packet capture look "live" while wait_prompt spun 20s).
            cmd.arg("-o");
            cmd.arg("BatchMode=yes");
            cmd.arg("-o");
            cmd.arg("NumberOfPasswordPrompts=0");
        }
        let _askpass = if let Some(ref pw) = password {
            let (wrapped, guard) = wrap_pty_password(cmd, pw)?;
            cmd = wrapped;
            guard
        } else {
            AskpassCleanup::none()
        };
        if let Some(mut pw) = password.take() {
            pw.zeroize();
        }
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| LateError::Ssh(e.to_string()))?;
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| LateError::Ssh(e.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| LateError::Ssh(e.to_string()))?;
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            child,
            writer,
            rx,
            acc: Vec::new(),
        })
    }

    pub fn len(&self) -> usize {
        self.acc.len()
    }

    pub fn since(&self, mark: usize) -> String {
        String::from_utf8_lossy(&self.acc.get(mark..).unwrap_or(&[])).into_owned()
    }

    pub fn send(&mut self, line: &str) -> Result<()> {
        self.writer
            .write_all(line.as_bytes())
            .and_then(|_| self.writer.write_all(b"\r\n"))
            .and_then(|_| self.writer.flush())
            .map_err(|e| LateError::Ssh(e.to_string()))
    }

    pub fn interrupt(&mut self) -> Result<()> {
        self.writer
            .write_all(&[0x03])
            .and_then(|_| self.writer.flush())
            .map_err(|e| LateError::Ssh(e.to_string()))
    }

    pub fn wait(&mut self, timeout: std::time::Duration) -> String {
        let mark = self.acc.len();
        self.pump(timeout);
        self.since(mark)
    }

    pub fn wait_until(
        &mut self,
        timeout: std::time::Duration,
        pred: impl Fn(&str) -> bool,
    ) -> String {
        let mark = self.acc.len();
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            self.pump(std::time::Duration::from_millis(120));
            if pred(&self.since(mark)) {
                break;
            }
        }
        self.since(mark)
    }

    pub fn wait_prompt(&mut self, timeout: std::time::Duration) -> Result<()> {
        let start = std::time::Instant::now();
        while start.elapsed() < timeout {
            self.pump(std::time::Duration::from_millis(120));
            let t = String::from_utf8_lossy(&self.acc);
            if looks_like_cli_prompt(&t) {
                return Ok(());
            }
            if let Some(msg) = ssh_auth_failure_message(&t) {
                return Err(LateError::Ssh(msg));
            }
            // ssh exited without a prompt (BatchMode auth fail, etc.)
            if self.child.try_wait().ok().flatten().is_some() {
                break;
            }
        }
        let t = String::from_utf8_lossy(&self.acc);
        if let Some(msg) = ssh_auth_failure_message(&t) {
            return Err(LateError::Ssh(msg));
        }
        Err(LateError::Ssh(
            "no CLI prompt from SSH target (login banner only?)".into(),
        ))
    }

    fn pump(&mut self, slice: std::time::Duration) {
        let start = std::time::Instant::now();
        while start.elapsed() < slice {
            match self.rx.recv_timeout(std::time::Duration::from_millis(40)) {
                Ok(chunk) => {
                    let text = String::from_utf8_lossy(&chunk);
                    self.acc.extend_from_slice(&chunk);
                    let tail =
                        String::from_utf8_lossy(&self.acc[self.acc.len().saturating_sub(240)..]);
                    // AOS-CX uses `-- MORE --`; NX-OS/IOS use `--More--`.
                    if looks_like_more_prompt(&text) || looks_like_more_prompt(&tail) {
                        let _ = self.writer.write_all(b" ");
                        let _ = self.writer.flush();
                    }
                    if self.acc.len() > 2 * 1024 * 1024 {
                        let drop = self.acc.len() - 1024 * 1024;
                        self.acc.drain(..drop);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    }
}

pub(crate) fn looks_like_cli_prompt(text: &str) -> bool {
    if looks_like_more_prompt(text) {
        return false;
    }
    let line = text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim_end();
    line.ends_with('#')
        || line.ends_with('>')
        || line.ends_with('$')
        || line.ends_with("% ")
        || line.ends_with('%')
}

pub(crate) fn looks_like_more_prompt(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    l.contains("--more--") || l.contains("-- more --")
}

fn ssh_auth_failure_message(text: &str) -> Option<String> {
    let l = text.to_ascii_lowercase();
    if l.contains("permission denied") {
        return Some(
            "SSH auth failed (permission denied — check key/agent or saved password)".into(),
        );
    }
    // Interactive password prompt with no askpass / BatchMode should not sit here.
    let line = text
        .lines()
        .rev()
        .find(|ln| !ln.trim().is_empty())
        .unwrap_or("")
        .to_ascii_lowercase();
    if line.contains("password:") || line.contains("'s password") {
        return Some(
            "SSH asked for a password but this login has no saved password (agent/key failed)"
                .into(),
        );
    }
    None
}

#[cfg(test)]
mod prompt_tests {
    use super::*;

    #[test]
    fn aos_cx_more_prompt() {
        assert!(looks_like_more_prompt(
            "-- MORE --, next page: Space, next line: Enter, quit: q"
        ));
        assert!(looks_like_more_prompt("--More--"));
        assert!(!looks_like_cli_prompt("-- MORE --"));
        assert!(looks_like_cli_prompt("6200F#"));
    }

    #[test]
    fn auth_failure_from_banner() {
        assert!(ssh_auth_failure_message("Permission denied (publickey).")
            .unwrap()
            .contains("permission denied"));
        assert!(ssh_auth_failure_message("random@10.1.0.10's password: ")
            .unwrap()
            .contains("no saved password"));
        assert!(ssh_auth_failure_message("6200F#").is_none());
    }
}

#[cfg(test)]
mod askpass_tests {
    use super::*;

    #[test]
    fn askpass_guard_does_not_delete_before_ssh_can_exec() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = LatePaths {
            config: tmp.path().to_path_buf(),
            data: tmp.path().to_path_buf(),
        };
        let (script, guard) = write_askpass_in("secret", &paths).unwrap();
        let pwfile = script.with_extension("pw");
        assert!(script.is_file());
        assert!(pwfile.is_file());
        drop(guard);
        assert!(
            script.is_file(),
            "ASKPASS script must still exist when connect() returns so OpenSSH can exec it"
        );
        assert!(pwfile.is_file());
        remove_askpass_files(&[script.clone(), pwfile.clone()]);
        assert!(!script.exists());
        assert!(!pwfile.exists());
    }

    #[test]
    fn askpass_sweep_removes_stale_files() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("askpass");
        crate::fsutil::mkdir_private(&dir).unwrap();
        let leftover = dir.join("old.pw");
        crate::fsutil::write_private(&leftover, b"x").unwrap();
        sweep_stale_askpass(&dir, Duration::ZERO);
        assert!(!leftover.exists());
    }
}

#[cfg(test)]
mod connect_timeout_tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn classify_timeout_refused_unreachable_auth_no_password_leak() {
        assert_eq!(
            classify_connect_text("ssh: connect to host 10.1.0.10 port 9: Connection timed out"),
            Some(("timeout", "connection timed out"))
        );
        assert_eq!(
            classify_connect_text("Connection refused"),
            Some(("refused", "connection refused"))
        );
        assert_eq!(
            classify_connect_text("No route to host"),
            Some(("unreachable", "no route to host"))
        );
        assert_eq!(
            classify_connect_text("Permission denied (publickey,password)"),
            Some(("auth", "authentication failed"))
        );
        let msg = unable_to_connect("10.1.0.12", 22, "auth", "authentication failed").to_string();
        assert!(msg.contains("Unable to Connect"));
        assert!(msg.contains("10.1.0.12"));
        assert!(!msg.to_lowercase().contains("secret"));
        assert!(!msg.contains("admin-password"));
        let io = std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out");
        assert_eq!(
            classify_connect_io(&io),
            ("timeout", "connection timed out")
        );
    }

    #[test]
    fn preflight_ok_on_local_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        preflight_tcp("127.0.0.1", port, Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn preflight_refused_on_closed_port() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let err = preflight_tcp("127.0.0.1", port, Duration::from_secs(2)).unwrap_err();
        match err {
            LateError::UnableToConnect { cause, reason, host } => {
                assert!(
                    cause == "refused" || cause == "failed" || cause == "timeout",
                    "cause={cause}"
                );
                assert!(reason.contains("connect") || reason.contains("refused") || reason.contains("timed out"));
                assert!(host.contains("127.0.0.1"));
            }
            other => panic!("expected UnableToConnect, got {other}"),
        }
    }

    #[test]
    fn preflight_times_out_on_documentation_black_hole() {
        let start = Instant::now();
        let err = preflight_tcp("192.0.2.1", 22, Duration::from_millis(400)).unwrap_err();
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "must fail once, not loop ({:?})",
            start.elapsed()
        );
        match err {
            LateError::UnableToConnect { cause, .. } => {
                assert!(
                    ["timeout", "unreachable", "refused", "failed"].contains(&cause.as_str()),
                    "cause={cause}"
                );
            }
            other => panic!("expected UnableToConnect, got {other}"),
        }
    }

    #[test]
    fn wait_command_kills_hung_process() {
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("30");
        let start = Instant::now();
        let err = wait_command(cmd, Duration::from_millis(250), "192.0.2.1", 22).unwrap_err();
        assert!(start.elapsed() < Duration::from_secs(2));
        match err {
            LateError::UnableToConnect { cause, .. } => assert_eq!(cause, "timeout"),
            other => panic!("{other}"),
        }
    }

    #[test]
    fn wait_command_success_unchanged() {
        let cmd = Command::new("/bin/true");
        let (out, err, ok) = wait_command(cmd, Duration::from_secs(2), "127.0.0.1", 22).unwrap();
        assert!(ok);
        assert!(out.is_empty());
        assert!(err.is_empty());
    }
}

/// Password file + helper live until OpenSSH execs the script (which self-deletes)
/// or until a delayed reap. Immediate Drop after spawn races pre-auth banners
/// (e.g. Aruba) and yields `ssh_askpass: No such file or directory`.
const ASKPASS_REAP: Duration = Duration::from_secs(120);

struct AskpassCleanup {
    files: Vec<PathBuf>,
}

impl AskpassCleanup {
    fn none() -> Self {
        Self { files: Vec::new() }
    }
}

impl Drop for AskpassCleanup {
    fn drop(&mut self) {
        schedule_askpass_reap(std::mem::take(&mut self.files), ASKPASS_REAP);
    }
}

fn remove_askpass_files(files: &[PathBuf]) {
    for path in files {
        let _ = fs::remove_file(path);
    }
}

fn schedule_askpass_reap(files: Vec<PathBuf>, delay: Duration) {
    if files.is_empty() {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("late-askpass-reap".into())
        .spawn(move || {
            std::thread::sleep(delay);
            remove_askpass_files(&files);
        });
}

fn sweep_stale_askpass(dir: &Path, max_age: Duration) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for ent in rd.flatten() {
        let path = ent.path();
        let ext = path.extension().and_then(|e| e.to_str());
        if ext != Some("pw") && ext != Some("sh") {
            continue;
        }
        let Ok(meta) = ent.metadata() else { continue };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now.duration_since(modified).unwrap_or(Duration::ZERO) >= max_age {
            let _ = fs::remove_file(path);
        }
    }
}

/// `Command` plus ASKPASS files reaped after a delay (or by the helper itself).
pub(crate) struct SecretCommand {
    cmd: Command,
    _askpass: AskpassCleanup,
}

impl Deref for SecretCommand {
    type Target = Command;
    fn deref(&self) -> &Command {
        &self.cmd
    }
}

impl DerefMut for SecretCommand {
    fn deref_mut(&mut self) -> &mut Command {
        &mut self.cmd
    }
}

fn write_askpass(password: &str) -> Result<(PathBuf, AskpassCleanup)> {
    write_askpass_in(password, &LatePaths::discover())
}

fn write_askpass_in(password: &str, paths: &LatePaths) -> Result<(PathBuf, AskpassCleanup)> {
    let id = uuid::Uuid::new_v4();
    let dir = paths.data.join("askpass");
    crate::fsutil::mkdir_private(&dir)?;
    sweep_stale_askpass(&dir, ASKPASS_REAP);
    let pwfile = dir.join(format!("{id}.pw"));
    let script = dir.join(format!("{id}.sh"));
    let guard = AskpassCleanup {
        files: vec![pwfile.clone(), script.clone()],
    };
    crate::fsutil::write_private(&pwfile, password.as_bytes())?;
    let body = format!(
        "#!/bin/sh\ncat \"{pw}\"\n: > \"{pw}\"\nrm -f \"{pw}\" \"$0\"\n",
        pw = pwfile.display()
    );
    crate::fsutil::write_private(&script, body.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&script)?.permissions();
        perms.set_mode(0o700);
        fs::set_permissions(&script, perms)?;
    }
    Ok((script, guard))
}

fn wrap_pty_password(
    existing: CommandBuilder,
    pw: &str,
) -> Result<(CommandBuilder, AskpassCleanup)> {
    let (script, guard) = write_askpass(pw)?;
    let mut c = existing;
    c.env("SSH_ASKPASS", script.to_string_lossy().as_ref());
    c.env("SSH_ASKPASS_REQUIRE", "force");
    if std::env::var_os("DISPLAY").is_none() {
        c.env("DISPLAY", ":0");
    }
    Ok((c, guard))
}

pub(crate) fn ssh_command_with_secret(
    program: &str,
    password: Option<&str>,
) -> Result<SecretCommand> {
    let mut cmd = Command::new(program);
    let askpass = if let Some(pw) = password {
        let (script, guard) = write_askpass(pw)?;
        cmd.env("SSH_ASKPASS", script.as_os_str());
        cmd.env("SSH_ASKPASS_REQUIRE", "force");
        if std::env::var_os("DISPLAY").is_none() {
            cmd.env("DISPLAY", ":0");
        }
        guard
    } else {
        AskpassCleanup::none()
    };
    Ok(SecretCommand {
        cmd,
        _askpass: askpass,
    })
}

pub(crate) fn apply_strict_host_opts_std(
    cmd: &mut Command,
    host: &str,
    port: u16,
    jump: Option<&str>,
    paths: &LatePaths,
    crypto: &SshCryptoPolicy,
) -> Result<()> {
    let jump = jump.map(str::trim).filter(|s| !s.is_empty());
    let (kh, algo) = pinned_known_hosts_file(host, port, jump, paths, crypto)?;
    apply_strict_std(cmd, &kh);
    if let Some(jump) = jump {
        cmd.arg("-o").arg(proxy_jump_option(jump, crypto)?);
    }
    for option in crypto_options(crypto, Some(&algo), jump.is_some()) {
        cmd.arg("-o").arg(option);
    }
    Ok(())
}

fn apply_strict_std(cmd: &mut Command, kh: &Path) {
    cmd.arg("-o").arg("StrictHostKeyChecking=yes");
    cmd.arg("-o").arg("ControlPath=none");
    cmd.arg("-o").arg("ControlMaster=no");
    cmd.arg("-o").arg(known_hosts_option(kh));
    cmd.arg("-o").arg("GlobalKnownHostsFile=/dev/null");
    cmd.arg("-o").arg("UpdateHostKeys=no");
    cmd.arg("-o")
        .arg(format!("ConnectTimeout={}", SSH_CONNECT_TIMEOUT.as_secs()));
    cmd.arg("-o").arg("ConnectionAttempts=1");
}

fn apply_strict_host_opts_pty(cmd: &mut CommandBuilder, kh: &Path) {
    cmd.arg("-o");
    cmd.arg("StrictHostKeyChecking=yes");
    cmd.arg("-o");
    cmd.arg("ControlPath=none");
    cmd.arg("-o");
    cmd.arg("ControlMaster=no");
    cmd.arg("-o");
    cmd.arg(known_hosts_option(kh));
    cmd.arg("-o");
    cmd.arg("GlobalKnownHostsFile=/dev/null");
    cmd.arg("-o");
    cmd.arg("UpdateHostKeys=no");
    cmd.arg("-o");
    cmd.arg("IPQoS=lowdelay");
    // Interactive PTY: never pay zlib latency even if the user's ssh_config enables it.
    cmd.arg("-o");
    cmd.arg("Compression=no");
    cmd.arg("-o");
    cmd.arg("TCPKeepAlive=yes");
    cmd.arg("-o");
    cmd.arg("ServerAliveInterval=15");
    cmd.arg("-o");
    cmd.arg("ServerAliveCountMax=3");
    // GUI terminal owns the session; disable OpenSSH ~. escape scanning.
    cmd.arg("-o");
    cmd.arg("EscapeChar=none");
    cmd.arg("-o");
    cmd.arg(format!("ConnectTimeout={}", SSH_CONNECT_TIMEOUT.as_secs()));
    cmd.arg("-o");
    cmd.arg("ConnectionAttempts=1");
}

fn known_hosts_option(path: &Path) -> String {
    let path = path.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    format!("UserKnownHostsFile=\"{path}\"")
}

fn crypto_options(
    crypto: &SshCryptoPolicy,
    pinned_type: Option<&str>,
    explicit_proxy: bool,
) -> Vec<String> {
    let mut options = Vec::new();
    let kex = crypto.kex_option();
    let host_keys = crypto.host_keys();
    if kex.is_some() || !host_keys.is_empty() {
        if pinned_type.is_none() {
            // A reused master could have negotiated algorithms under different settings.
            options.extend(["ControlPath=none".into(), "ControlMaster=no".into()]);
        }
        // Downstream OpenSSH builds can prepend separate GSS algorithms.
        options.extend(["IgnoreUnknown=gssapikeyexchange".into(), "GSSAPIKeyExchange=no".into()]);
    }
    if let Some(kex) = kex {
        options.push(kex);
    }
    if crypto.requires_post_quantum() && !explicit_proxy {
        // An implicit OpenSSH proxy child would not inherit this policy.
        options.push("ProxyCommand=none".into());
    }
    let hosts = if host_keys.is_empty() {
        match pinned_type.and_then(sanitized_host_key_algo) {
            Some("ssh-rsa") => "rsa-sha2-512,rsa-sha2-256,ssh-rsa".into(),
            Some(algo) => algo.to_string(),
            None => String::new(),
        }
    } else {
        host_keys.iter()
            .filter(|algo| pinned_type.is_none_or(|key| matches_host_key(algo, key)))
            .cloned()
            .collect::<Vec<_>>()
            .join(",")
    };
    if !hosts.is_empty() {
        options.push(format!("HostKeyAlgorithms={hosts}"));
    }
    options
}

fn apply_crypto_pty(
    cmd: &mut CommandBuilder,
    crypto: &SshCryptoPolicy,
    pinned_type: &str,
    explicit_proxy: bool,
) {
    for option in crypto_options(crypto, Some(pinned_type), explicit_proxy) {
        cmd.arg("-o");
        cmd.arg(option);
    }
}

pub(crate) fn apply_managed_ssh_crypto(cmd: &mut Command, crypto: &SshCryptoPolicy) {
    for option in crypto_options(crypto, None, false) {
        cmd.arg("-o").arg(option);
    }
}

/// Lab host or device address. One hop, no shell metacharacters, not an ssh flag.
pub(crate) fn validate_jump(jump: &str) -> Result<()> {
    if jump.is_empty()
        || jump.len() > 200
        || jump.starts_with('-')
        || !jump
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | ':'))
    {
        return Err(LateError::Message(
            "jump host must look like user@lab-host".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_scan_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() < 253
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' ))
}

pub(crate) fn proxy_jump_option(jump: &str, crypto: &SshCryptoPolicy) -> Result<String> {
    validate_jump(jump)?;
    let mut policy = String::new();
    for option in crypto_options(crypto, None, false) {
        policy.push_str(" -o ");
        policy.push_str(&option);
    }
    Ok(format!(
        "ProxyCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UpdateHostKeys=no -o ConnectTimeout=8{policy} -W %h:%p {jump}"
    ))
}

pub(crate) fn run_capturing(cmd: Command, timeout: Duration) -> Result<(Vec<u8>, Vec<u8>)> {
    let (out, err, _ok) = wait_command(cmd, timeout, "host", 22)?;
    Ok((out, err))
}

fn probe_keyscan_via_jump(
    host: &str,
    port: u16,
    pinned: Option<&str>,
    jump: &str,
    crypto: &SshCryptoPolicy,
) -> Result<KeyscanEntry> {
    validate_jump(jump)?;
    if !validate_scan_host(host) {
        return Err(LateError::Message("device address is not a hostname or IP".into()));
    }
    let remote = format!("ssh-keyscan -T 5 -t ed25519,ecdsa,rsa -p {port} {host}");
    let mut cmd = Command::new("ssh");
    apply_managed_ssh_crypto(&mut cmd, crypto);
    cmd.args([
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ConnectTimeout=8",
        jump,
        &remote,
    ]);
    let (stdout, stderr, _ok) = wait_command(cmd, KEYSCAN_TIMEOUT, host, port)?;
    let text = String::from_utf8_lossy(&stdout).into_owned();
    let entries = parse_keyscan_entries(&text);
    if entries.is_empty() {
        let combined = format!("{text}\n{}", String::from_utf8_lossy(&stderr));
        if let Some((cause, reason)) = classify_connect_text(&combined) {
            return Err(unable_to_connect(host, port, cause, reason));
        }
        return Err(unable_to_connect(
            host,
            port,
            "failed",
            "no SSH banner via the lab host",
        ));
    }
    select_keyscan_entry(&text, &entries, pinned, crypto.host_keys())
}

#[cfg(test)]
mod jump_tests {
    use super::*;

    #[test]
    fn jump_option_is_batchmode_and_has_no_password_slot() {
        let crypto = SshCryptoPolicy::default();
        let opt = proxy_jump_option("lab@192.0.2.10", &crypto).unwrap();
        assert!(opt.contains("BatchMode=yes"));
        assert!(opt.contains("-W %h:%p lab@192.0.2.10"));
        assert!(proxy_jump_option("lab;rm", &crypto).is_err());
        assert!(proxy_jump_option("-oProxyCommand=evil", &crypto).is_err());
    }

    #[test]
    fn rotating_a_pin_requires_the_exact_confirmed_fingerprint() {
        let mut known = KnownHosts::default();
        let target = routed_host_key("router", 22, Some("user@lab"));
        known.pin(&target, "SHA256:first");
        let mut opts = SshConnectOpts {
            accept_unknown_host: true,
            replace_host_key: true,
            expected_host_key: Some("SHA256:second"),
        };
        assert!(check_host_key(&known, &target, "SHA256:second", &opts).is_ok());
        assert!(matches!(
            check_host_key(&known, &target, "SHA256:third", &opts),
            Err(LateError::HostKeyMismatch { .. })
        ));
        opts.expected_host_key = None;
        assert!(check_host_key(&known, &target, "SHA256:second", &opts).is_err());
        assert!(matches!(known.check("router", "SHA256:first"), HostKeyCheck::Unknown));
    }

    #[test]
    fn openssh_pin_files_are_isolated_by_key() {
        let state = tempfile::tempdir().unwrap();
        let paths = LatePaths { config: state.path().into(), data: state.path().into() };
        let first_line = "router ssh-ed25519 YQ==";
        let first = write_openssh_known_hosts(&paths, first_line).unwrap();
        let second = write_openssh_known_hosts(&paths, "router ssh-ed25519 Yg==").unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read_to_string(first).unwrap().trim_end(), first_line);
    }

    #[test]
    fn custom_host_key_preference_uses_compatible_rsa_signatures_and_preserves_pins() {
        let text = "router ssh-ed25519 YQ==\nrouter ssh-rsa Yg==\n";
        let keys = parse_keyscan_entries(text);
        let allowed = vec!["rsa-sha2-512".into(), "ssh-ed25519".into()];
        assert_eq!(select_keyscan_entry(text, &keys, None, &allowed).unwrap().algo, "ssh-rsa");
        assert_eq!(
            select_keyscan_entry(text, &keys, Some(&keys[0].fingerprint), &allowed).unwrap().algo,
            "ssh-ed25519"
        );
        assert!(select_keyscan_entry(text, &keys, Some(&keys[0].fingerprint), &allowed[..1]).is_err());
    }
}
