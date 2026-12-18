use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use late_core::http_api::ApiRequest;
use late_core::{
    sftp, App, AppSettings, AuthProfile, CommandCollection, Device, LateError, OpenSession,
    SessionKind, Vendor, SCROLLBACK_BYTE_CAP,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::path::PathBuf;

#[derive(Deserialize)]
struct RpcReq {
    #[serde(default)]
    id: Value,
    #[serde(default)]
    method: String,
    #[serde(default)]
    params: Value,
}

pub async fn handle(app: &App, raw: &str) -> String {
    let parsed: Result<RpcReq, _> = serde_json::from_str(raw);
    let req = match parsed {
        Ok(r) => r,
        Err(e) => {
            return json!({"id": Value::Null, "error": {"code": -32700, "message": e.to_string()}})
                .to_string();
        }
    };
    let notify = is_rpc_notification(&req.id);
    if req.method.is_empty() {
        if notify {
            return String::new();
        }
        return json!({"id": req.id, "error": {"code": -32600, "message": "missing method"}})
            .to_string();
    }
    match dispatch(app, &req.method, to_snake(req.params)).await {
        Ok(result) => {
            let _ = late_core::audit::append(&app.paths, &req.method, true);
            if notify {
                return String::new();
            }
            json!({"id": req.id, "result": to_camel(result)}).to_string()
        }
        Err(e) => {
            let _ = late_core::audit::append(&app.paths, &req.method, false);
            if notify {
                return String::new();
            }
            let mut err = json!({"code": e.rpc_code(), "message": e.to_string()});
            if let Some(data) = e.rpc_data() {
                err["data"] = data;
            }
            json!({"id": req.id, "error": err}).to_string()
        }
    }
}

/// JSON-RPC notification: omitted or null `id` must not get a response.
pub fn is_rpc_notification(id: &Value) -> bool {
    id.is_null()
}

/// Fast-path terminal stdin: `sessionId\0raw-bytes` (not JSON, not base64).
/// Returns borrowed slices so `App::write` copies into the channel once — not twice.
pub fn parse_term_input_frame(buf: &[u8]) -> Option<(&str, &[u8])> {
    let z = buf.iter().position(|&b| b == 0)?;
    if z == 0 || z > 80 {
        return None;
    }
    let id = std::str::from_utf8(&buf[..z]).ok()?;
    if !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
        return None;
    }
    Some((id, &buf[z + 1..]))
}

/// PTY stdout WS frame — same layout as stdin (`sessionId\\0` + raw bytes).
pub fn encode_term_data_frame(session_id: &str, data: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(session_id.len() + 1 + data.len());
    buf.extend_from_slice(session_id.as_bytes());
    buf.push(0);
    buf.extend_from_slice(data);
    buf
}

/// Legacy JSON `session.data` fallback only.
pub fn decode_b64(b64: &str) -> Result<Vec<u8>, ()> {
    STANDARD.decode(b64).map_err(|_| ())
}

async fn dispatch(app: &App, method: &str, params: Value) -> Result<Value, LateError> {
    match method {
        "inventory.list" => Ok(serde_json::to_value(app.inventory.load()?)?),
        "inventory.upsert" => {
            let device: Device = serde_json::from_value(unwrap_obj(&params, "device"))?;
            Ok(serde_json::to_value(app.inventory.upsert_device(device)?)?)
        }
        "inventory.delete" => {
            let id = req_str(&params, &["id", "device_id"])?;
            app.inventory.delete_device(&id)?;
            Ok(json!({"ok": true}))
        }
        "inventory.folder.upsert" => {
            let path = req_str(&params, &["path", "folder"])?;
            Ok(serde_json::to_value(app.inventory.upsert_folder(&path)?)?)
        }
        "inventory.folder.rename" => {
            let from = req_str(&params, &["from", "old", "path"])?;
            let to = req_str(&params, &["to", "new", "name"])?;
            Ok(serde_json::to_value(
                app.inventory.rename_folder(&from, &to)?,
            )?)
        }
        "inventory.folder.delete" => {
            let path = req_str(&params, &["path", "folder"])?;
            Ok(serde_json::to_value(app.inventory.delete_folder(&path)?)?)
        }
        "auth.list" => Ok(serde_json::to_value(app.inventory.load_auth()?)?),
        "auth.upsert" => auth_upsert(app, params),
        "auth.delete" => {
            let id = req_str(&params, &["id", "profile_id"])?;
            let _ = app.secrets.delete(&id);
            app.inventory.delete_auth(&id)?;
            Ok(json!({"ok": true}))
        }
        "settings.get" => Ok(serde_json::to_value(app.settings())?),
        "settings.set" => {
            let values = unwrap_obj(&params, "settings");
            let preserve_ssh_crypto = values.get("ssh_crypto").is_none();
            let settings: AppSettings = serde_json::from_value(values)?;
            let app = app.clone();
            let settings = blocking(move || app.apply_settings(settings, preserve_ssh_crypto)).await?;
            Ok(serde_json::to_value(settings)?)
        }
        "providers.status" => app.provider_status(),
        "providers.set" => {
            let name = req_str(&params, &["name", "provider"])?;
            let key = req_str(&params, &["key", "token"])?;
            app.set_provider_key(&name, &key)?;
            Ok(json!({"ok": true}))
        }
        "providers.delete" => {
            app.delete_provider_key(&req_str(&params, &["name", "provider"])?)?;
            Ok(json!({"ok": true}))
        }
        "inference.status" => {
            let engine = late_core::weights::parse_engine(
                &pstr(&params, &["engine", "backend"]).unwrap_or_default(),
            )?;
            Ok(serde_json::to_value(late_core::weights::status_for(
                engine,
                &app.settings(),
            ))?)
        }
        "inference.start" => {
            let engine = late_core::weights::parse_engine(
                &pstr(&params, &["engine", "backend"]).unwrap_or_default(),
            )?;
            let settings = app.settings();
            let model =
                pstr(&params, &["model", "serve_model", "id"]).unwrap_or_else(|| match engine {
                    late_core::weights::Engine::Vllm => settings.vllm_model.clone(),
                    late_core::weights::Engine::LlamaCpp => settings.llama_cpp_model.clone(),
                    late_core::weights::Engine::Ollama => settings.ollama_model.clone(),
                });
            Ok(serde_json::to_value(late_core::weights::start(
                engine, &model, &settings,
            )?)?)
        }
        "inference.stop" => {
            let engine = late_core::weights::parse_engine(
                &pstr(&params, &["engine", "backend"]).unwrap_or_default(),
            )?;
            Ok(serde_json::to_value(late_core::weights::stop(engine)?)?)
        }
        "inference.download" => {
            let engine = late_core::weights::parse_engine(
                &pstr(&params, &["engine", "backend"]).unwrap_or_default(),
            )?;
            let model = req_str(&params, &["model", "id"])?;
            Ok(serde_json::to_value(late_core::weights::download(
                engine,
                &model,
                &app.settings(),
            )?)?)
        }
        "session.open" => {
            let spec = parse_open(&params)?;
            let app = app.clone();
            let info = blocking(move || app.open_session(spec)).await?;
            Ok(serde_json::to_value(info)?)
        }
        "ssh.algorithms" => blocking(|| {
            Ok(serde_json::to_value(late_core::ssh_crypto::supported_algorithms()?)?)
        }).await,
        "clab.config" => {
            if json_flag(&params, &["save"]) {
                let cfg = late_core::clab::ClabConfig {
                    host: pstr(&params, &["host", "clab_host"]).unwrap_or_default(),
                    ssh_user: pstr(&params, &["ssh_user", "sshUser"]).unwrap_or_default(),
                    device_user: pstr(&params, &["device_user", "deviceUser", "user"]).unwrap_or_default(),
                };
                late_core::clab::save_config(&cfg)?;
            }
            let cfg = late_core::clab::load_config();
            Ok(json!({
                "host": cfg.host,
                "ssh_user": cfg.ssh_user,
                "device_user": cfg.device_user,
            }))
        }
        "clab.discover" => {
            let host = req_str(&params, &["host", "clab_host"])?;
            let user = req_str(&params, &["ssh_user", "sshUser", "user"])?;
            let crypto = app.settings().ssh_crypto;
            let nodes = blocking(move || late_core::clab::discover(&host, &user, &crypto.resolve()?)).await?;
            let list: Vec<_> = nodes
                .into_iter()
                .map(|n| {
                    json!({
                        "long": n.long,
                        "short": n.short,
                        "kind": n.kind,
                        "ip": n.ip,
                        "vendor": n.vendor.as_str(),
                    })
                })
                .collect();
            Ok(json!({ "nodes": list }))
        }
        "desktop.open" => {
            let protocol = late_core::desktop::DesktopProto::parse(
                &req_str(&params, &["protocol"])?,
            )?;
            let host = req_str(&params, &["host"])?;
            let port = params
                .get("port")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u16;
            let username = pstr(&params, &["username", "user"]).unwrap_or_default();
            let password = pstr(&params, &["password"]);
            let jump = pstr(&params, &["jump", "jump_host", "jumpHost"]);
            let name = pstr(&params, &["name"]).unwrap_or_default();
            let app = app.clone();
            let info = blocking(move || {
                app.desktops.open(late_core::desktop::DesktopRequest {
                    protocol,
                    host,
                    port,
                    username,
                    password,
                    jump,
                    name,
                }, &app.settings().ssh_crypto)
            })
            .await?;
            Ok(serde_json::to_value(info)?)
        }
        "desktop.list" => Ok(serde_json::to_value(app.desktops.list())?),
        "desktop.close" => {
            app.desktops.close(&req_str(&params, &["id"])?)?;
            Ok(json!({"ok": true}))
        }
        "known_hosts.accept" | "knownHosts.accept" => {
            let host = req_str(&params, &["host"])?;
            let fp = req_str(&params, &["fingerprint", "presented"])?;
            app.accept_host_key(&host, &fp)?;
            Ok(json!({"ok": true}))
        }
        "session.close" => {
            app.close_session(&req_str(&params, &["id", "session_id"])?)?;
            Ok(json!({"ok": true}))
        }
        "session.input" | "session.write" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let data = req_str(&params, &["data"])?;
            let bytes = STANDARD
                .decode(data.trim())
                .map_err(|e| LateError::Message(format!("base64: {e}")))?;
            app.write(&id, &bytes)?;
            Ok(json!({"ok": true}))
        }
        "session.resize" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u32;
            let rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u32;
            app.resize(&id, cols, rows)?;
            Ok(json!({"ok": true}))
        }
        "session.reconnect" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let expected = pstr(&params, &["expected_host_key"]);
            let app = app.clone();
            let info = blocking(move || app.reconnect_with_host_key(&id, expected)).await?;
            Ok(serde_json::to_value(info)?)
        }
        "session.list" => Ok(serde_json::to_value(app.list_sessions())?),
        "session.break" | "session.interrupt" => {
            app.send_break(&req_str(&params, &["id", "session_id"])?)?;
            Ok(json!({"ok": true}))
        }
        "session.setLogging" | "session.set_logging" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let enabled = params
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if enabled {
                let override_dir = pstr(&params, &["log_dir", "logDir", "dir"])
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from);
                let path = app.resolve_session_log_path(&id, override_dir.as_deref())?;
                app.set_logging(&id, Some(path.clone()))?;
                Ok(json!({
                    "ok": true,
                    "logging": true,
                    "path": path.display().to_string(),
                    "log_path": path.display().to_string(),
                }))
            } else {
                app.set_logging(&id, None)?;
                Ok(json!({"ok": true, "logging": false}))
            }
        }
        "session.export" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let name = pstr(&params, &["name"]).unwrap_or_else(|| "session".into());
            let pass = pstr(&params, &["encrypt_passphrase", "passphrase", "password"]);
            let path = app.export_capture(&id, &name, pass.as_deref(), true)?;
            Ok(json!({"path": path}))
        }
        "session.scrollback" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let redacted = params
                .get("redacted")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            // Safe default tail when the client omits max_chars. Full ring buffer
            // only when explicitly opted in (`full` / `full_buffer`); export /
            // capture paths call App methods directly with None instead.
            let max_chars = scrollback_rpc_max_chars(&params);
            let text = if redacted {
                app.redacted_scrollback(&id, max_chars)?
            } else {
                app.raw_scrollback(&id, max_chars)?
            };
            Ok(json!({"id": id, "text": text}))
        }
        "policy.check" => {
            if let Some(sid) = pstr(&params, &["session_id", "id"]) {
                let cmd = req_str(&params, &["command", "cmd"])?;
                Ok(serde_json::to_value(app.check_command(&sid, &cmd)?)?)
            } else {
                let vendor = Vendor::parse(&req_str(&params, &["vendor"])?);
                let cmd = req_str(&params, &["command", "cmd"])?;
                Ok(serde_json::to_value(app.check_policy(vendor, &cmd))?)
            }
        }
        "policy.list" => Ok(serde_json::to_value(app.policy_list())?),
        "policy.get" => {
            let vendor = Vendor::parse(&req_str(&params, &["vendor"])?);
            Ok(serde_json::to_value(app.policy_get(vendor))?)
        }
        "policy.set" => {
            let vendor = Vendor::parse(&req_str(&params, &["vendor"])?);
            let allow = parse_string_list(&params, &["allow", "tokens"])?;
            Ok(serde_json::to_value(app.policy_set_allow(vendor, allow)?)?)
        }
        "sftp.list" | "sftp.ls" | "scp.list" | "scp.ls" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let path = pstr(&params, &["path"]).unwrap_or_else(|| "/".into());
            let app = app.clone();
            blocking(move || Ok(serde_json::to_value(app.sftp_list(&id, &path)?)?)).await
        }
        "sftp.local" | "sftp.local_list" | "scp.local" | "fs.list" => {
            let path = pstr(&params, &["path"]).unwrap_or_default();
            blocking(move || Ok(serde_json::to_value(sftp::list_local(&path)?)?)).await
        }
        "sftp.get" | "sftp.download" | "scp.get" | "scp.download" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let remote = req_str(&params, &["remote", "src"])?;
            let local = req_str(&params, &["local", "dst"])?;
            let recursive = json_flag(&params, &["recursive", "is_dir"]);
            let app = app.clone();
            blocking(move || {
                app.sftp_download(&id, &remote, &local, recursive)?;
                Ok(json!({"ok": true}))
            })
            .await
        }
        "sftp.put" | "sftp.upload" | "scp.put" | "scp.upload" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let local = req_str(&params, &["local", "src"])?;
            let remote = req_str(&params, &["remote", "dst"])?;
            let recursive = json_flag(&params, &["recursive", "is_dir"]);
            let app = app.clone();
            blocking(move || {
                app.sftp_upload(&id, &local, &remote, recursive)?;
                Ok(json!({"ok": true}))
            })
            .await
        }
        "sftp.mkdir" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let path = req_str(&params, &["path"])?;
            let app = app.clone();
            blocking(move || {
                app.sftp_mkdir(&id, &path)?;
                Ok(json!({"ok": true}))
            })
            .await
        }
        "sftp.rm" => {
            let dir = params.get("dir").and_then(|v| v.as_bool()).unwrap_or(false);
            let id = req_str(&params, &["id", "session_id"])?;
            let path = req_str(&params, &["path"])?;
            let app = app.clone();
            blocking(move || {
                app.sftp_remove(&id, &path, dir)?;
                Ok(json!({"ok": true}))
            })
            .await
        }
        "pcap.interfaces" | "pcap.ifs" | "pcap.nics" => Ok(json!(app.pcap_interfaces())),
        "serial.list" | "serial.ports" | "serial.enumerate" => Ok(json!(app.serial_ports())),
        "pcap.start" => {
            let iface = req_str(&params, &["iface", "interface"])?;
            let bpf = pstr(&params, &["bpf", "filter"]);
            let count = params
                .get("count")
                .and_then(|v| v.as_u64())
                .map(|n| n as u32);
            let app = app.clone();
            blocking(move || Ok(serde_json::to_value(app.start_pcap(&iface, bpf, count)?)?)).await
        }
        "pcap.stop" => {
            let id = req_str(&params, &["id", "session_id", "capture_id"])?;
            let app = app.clone();
            blocking(move || app.stop_pcap(&id)).await
        }
        "pcap.open" => {
            let path = PathBuf::from(req_str(&params, &["path"])?);
            let app = app.clone();
            blocking(move || app.open_pcap(path)).await
        }
        "pcap.list" | "pcap.files" | "pcap.saved" => {
            let app = app.clone();
            blocking(move || app.list_pcaps()).await
        }
        "pcap.remote.start" | "pcap.ssh.start" => {
            let device_id = pstr(&params, &["device_id"]);
            let session_id = pstr(&params, &["session_id"]);
            let auth_profile_id = pstr(&params, &["auth_profile_id"]);
            let iface = pstr(&params, &["iface", "interface"]).unwrap_or_else(|| "any".into());
            let bpf = pstr(&params, &["bpf", "filter"]);
            let app = app.clone();
            blocking(move || {
                app.start_ssh_pcap(
                    device_id.as_deref(),
                    session_id.as_deref(),
                    &iface,
                    bpf.as_deref(),
                    auth_profile_id.as_deref(),
                )
            })
            .await
        }
        "pcap.remote" | "pcap.ssh" => {
            let device_id = pstr(&params, &["device_id"]);
            let session_id = pstr(&params, &["session_id"]);
            let auth_profile_id = pstr(&params, &["auth_profile_id"]);
            let iface = pstr(&params, &["iface", "interface"]).unwrap_or_else(|| "any".into());
            let count = params.get("count").and_then(|v| v.as_u64()).unwrap_or(200) as u32;
            let bpf = pstr(&params, &["bpf", "filter"]);
            let app = app.clone();
            blocking(move || {
                app.capture_ssh_pcap(
                    device_id.as_deref(),
                    session_id.as_deref(),
                    &iface,
                    count,
                    bpf.as_deref(),
                    auth_profile_id.as_deref(),
                )
            })
            .await
        }
        "pcap.wireshark" | "pcap.open_wireshark" | "pcap.openWireshark" => {
            let session_id = pstr(&params, &["session_id", "id"]);
            let path = pstr(&params, &["path"]);
            let app = app.clone();
            blocking(move || {
                app.open_pcap_in_wireshark(session_id.as_deref(), path.as_deref())?;
                Ok(json!({"ok": true}))
            })
            .await
        }
        "pcap.packets" | "pcap.filter" => {
            let id = req_str(&params, &["id", "session_id"])?;
            if let Some(expr) = pstr(&params, &["filter", "expr"]) {
                Ok(serde_json::to_value(app.pcap_filter(&id, &expr)?)?)
            } else {
                Ok(serde_json::to_value(app.pcap_packets(&id)?)?)
            }
        }
        "pcap.findings" => {
            let id = req_str(&params, &["id", "session_id"])?;
            Ok(serde_json::to_value(app.pcap_findings(&id)?)?)
        }
        "pcap.query" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let q = req_str(&params, &["q", "query"])?;
            app.pcap_query(&id, &q)
        }
        "api.request" => {
            let device_id = if let Some(d) = pstr(&params, &["device_id"]) {
                d
            } else {
                app.session_device_id(&req_str(&params, &["session_id", "id"])?)?
            };
            let req = parse_api(&params)?;
            let agent = params
                .get("agent")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            Ok(serde_json::to_value(
                app.api_send(&device_id, req, agent).await?,
            )?)
        }
        "import.file" | "import.path" => {
            let path = PathBuf::from(req_str(&params, &["path"])?);
            let commit = params
                .get("commit")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            Ok(serde_json::to_value(app.import_file(&path, commit)?)?)
        }
        "collections.list" => Ok(serde_json::to_value(app.list_collections()?.collections)?),
        "collections.upsert" => {
            let col: CommandCollection = serde_json::from_value(unwrap_obj(&params, "collection"))?;
            Ok(serde_json::to_value(app.upsert_collection(col)?)?)
        }
        "collections.delete" => {
            app.delete_collection(&req_str(&params, &["id"])?)?;
            Ok(json!({"ok": true}))
        }
        "capture.list" => {
            // UI only needs id/name/timestamps for the picker; omit multi‑MiB
            // bodies so refreshAll cannot OOM the renderer.
            let mut caps = app.list_captures()?;
            for c in &mut caps {
                c.output.clear();
            }
            Ok(serde_json::to_value(caps)?)
        }
        "capture.save" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let name = pstr(&params, &["name"]).unwrap_or_else(|| "capture".into());
            let mut rec = app.save_capture(&id, &name)?;
            // Persist full body on disk; do not echo it back over RPC.
            rec.output.clear();
            Ok(serde_json::to_value(rec)?)
        }
        "capture.diff" => {
            let a = req_str(&params, &["a", "left"])?;
            let b = req_str(&params, &["b", "right"])?;
            Ok(serde_json::to_value(app.diff_captures(&a, &b)?)?)
        }
        "capture.export" => {
            let id = req_str(&params, &["id", "session_id"])?;
            let name = pstr(&params, &["name"]).unwrap_or_else(|| "session".into());
            let pass = pstr(&params, &["passphrase", "password"]);
            let redacted = params
                .get("redacted")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let path = app.export_capture(&id, &name, pass.as_deref(), redacted)?;
            Ok(json!({"path": path}))
        }
        "stage.render" => {
            let art = app.stage_render(
                &req_str(&params, &["format"])?,
                &pstr(&params, &["intent"]).unwrap_or_default(),
                pstr(&params, &["body"]).as_deref(),
                pstr(&params, &["device_id", "deviceId"]).as_deref(),
                pstr(&params, &["session_id", "sessionId"]).as_deref(),
            )?;
            Ok(serde_json::to_value(art)?)
        }
        "stage.save" => {
            let art = app.stage_save(
                &req_str(&params, &["format"])?,
                &pstr(&params, &["intent"]).unwrap_or_default(),
                pstr(&params, &["body"]).as_deref(),
                pstr(&params, &["device_id", "deviceId"]).as_deref(),
                pstr(&params, &["session_id", "sessionId"]).as_deref(),
                pstr(&params, &["id"]).as_deref(),
            )?;
            Ok(serde_json::to_value(art)?)
        }
        "stage.get" => Ok(serde_json::to_value(
            app.stage_get(&req_str(&params, &["id"])?)?,
        )?),
        "stage.list" => Ok(serde_json::to_value(app.stage_list()?)?),
        "stage.delete" => {
            app.stage_delete(&req_str(&params, &["id"])?)?;
            Ok(json!({"ok": true}))
        }
        "stage.plan" => Ok(serde_json::to_value(app.stage_plan(
            pstr(&params, &["id"]).as_deref(),
            &pstr(&params, &["format"]).unwrap_or_else(|| "cli".into()),
            &pstr(&params, &["intent"]).unwrap_or_default(),
            pstr(&params, &["body"]).as_deref(),
            pstr(&params, &["device_id", "deviceId"]).as_deref(),
            pstr(&params, &["session_id", "sessionId"]).as_deref(),
        )?)?),
        "stage.push" => {
            let app = app.clone();
            let id = pstr(&params, &["id"]);
            let format = pstr(&params, &["format"]).unwrap_or_else(|| "cli".into());
            let intent = pstr(&params, &["intent"]).unwrap_or_default();
            let body = pstr(&params, &["body"]);
            let device_id = pstr(&params, &["device_id", "deviceId"]);
            let session_id = pstr(&params, &["session_id", "sessionId"]);
            blocking(move || {
                Ok(serde_json::to_value(app.stage_push(
                    id.as_deref(),
                    &format,
                    &intent,
                    body.as_deref(),
                    device_id.as_deref(),
                    session_id.as_deref(),
                )?)?)
            })
            .await
        }
        other => Err(LateError::Message(format!("unknown method: {other}"))),
    }
}

fn auth_upsert(app: &App, mut params: Value) -> Result<Value, LateError> {
    let password = params
        .get("password")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    if let Some(obj) = params.as_object_mut() {
        obj.remove("password");
    }
    let mut profile: AuthProfile = serde_json::from_value(unwrap_obj(&params, "profile"))?;
    if let Some(pw) = password {
        if !pw.is_empty() {
            if profile.id.is_empty() {
                profile.id = uuid::Uuid::new_v4().to_string();
            }
            app.secrets.set(&profile.id, &pw)?;
            profile.has_password = true;
        }
    }
    let saved = app.inventory.upsert_auth(profile)?;
    Ok(serde_json::to_value(saved)?)
}

fn parse_open(params: &Value) -> Result<OpenSession, LateError> {
    let kind = parse_kind(&req_str(params, &["kind"])?)?;
    let mut req = OpenSession::empty();
    req.device_id = pstr(params, &["device_id"]);
    req.kind = kind;
    req.accept_unknown_host = json_flag(params, &["accept_unknown_host", "acceptUnknownHost"]);
    req.replace_host_key = json_flag(params, &["replace_host_key", "replaceHostKey"]);
    req.expected_host_key = pstr(params, &["expected_host_key"]);
    req.cols = params.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u32;
    req.rows = params.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u32;
    req.shell = pstr(params, &["shell"]);
    req.path = pstr(params, &["path"]).map(PathBuf::from);
    req.iface = pstr(params, &["iface", "interface"]);
    req.bpf = pstr(params, &["bpf", "filter"]);
    req.host = pstr(params, &["host"]);
    req.port = params.get("port").and_then(|v| {
        v.as_u64()
            .map(|n| n as u16)
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
    });
    req.username = pstr(params, &["username", "user"]);
    req.password = pstr(params, &["password"]);
    req.key_path = pstr(params, &["key_path"]);
    req.save_session = json_flag(params, &["save_session"]);
    req.save_password = json_flag(params, &["save_password"]);
    req.vendor = pstr(params, &["vendor"]).map(|s| Vendor::parse(&s));
    req.name = pstr(params, &["name"]);
    req.log_session = json_flag(params, &["log_session", "logSession", "logging"]);
    req.jump_host = pstr(params, &["jump_host", "jumpHost", "jump"]);
    req.folder = pstr(params, &["folder"]);
    req.allow_agent = json_flag(params, &["allow_agent", "allowAgent"]);
    Ok(req)
}

fn parse_kind(s: &str) -> Result<SessionKind, LateError> {
    match s.to_ascii_lowercase().as_str() {
        "ssh" => Ok(SessionKind::Ssh),
        "serial" => Ok(SessionKind::Serial),
        "local" => Ok(SessionKind::Local),
        "sftp" | "scp" => Ok(SessionKind::Sftp),
        "pcap" => Ok(SessionKind::Pcap),
        "api" => Ok(SessionKind::Api),
        other => Err(LateError::Message(format!("unknown session kind: {other}"))),
    }
}

fn parse_api(params: &Value) -> Result<ApiRequest, LateError> {
    let src = if params.get("method").is_some() && params.get("url").is_some() {
        params.clone()
    } else {
        unwrap_obj(params, "request")
    };
    serde_json::from_value(src).map_err(|e| LateError::Message(e.to_string()))
}

fn unwrap_obj(params: &Value, key: &str) -> Value {
    params.get(key).cloned().unwrap_or_else(|| params.clone())
}

fn json_flag(v: &Value, keys: &[&str]) -> bool {
    keys.iter()
        .any(|k| v.get(*k).and_then(|x| x.as_bool()) == Some(true))
}

/// Default RPC tail for `session.scrollback` when the client omits `max_chars`.
/// Large enough for hydrate / agent context; far below the 2 MiB ring so a
/// missing bound cannot push ~2 MiB JSON into the Electron renderer.
const SCROLLBACK_RPC_DEFAULT_MAX: usize = 256_000;

/// Resolve the scrollback tail bound for RPC.
/// - omitted / zero `max_chars` → [`SCROLLBACK_RPC_DEFAULT_MAX`]
/// - explicit positive `max_chars` / `maxChars` → that value, clamped to
///   [`SCROLLBACK_BYTE_CAP`] (client cannot ask past the ring)
/// - `full` / `full_buffer: true` → `None` (entire ring, up to `SCROLLBACK_BYTE_CAP`)
fn scrollback_rpc_max_chars(params: &Value) -> Option<usize> {
    if json_flag(params, &["full", "full_buffer"]) {
        return None;
    }
    match params
        .get("max_chars")
        .or_else(|| params.get("maxChars"))
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
    {
        Some(n) if n > 0 => Some(n.min(SCROLLBACK_BYTE_CAP)),
        _ => Some(SCROLLBACK_RPC_DEFAULT_MAX),
    }
}

fn pstr(v: &Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn req_str(v: &Value, keys: &[&str]) -> Result<String, LateError> {
    pstr(v, keys).ok_or_else(|| LateError::Message(format!("missing {}", keys.join("/"))))
}

fn parse_string_list(v: &Value, keys: &[&str]) -> Result<Vec<String>, LateError> {
    for k in keys {
        match v.get(*k) {
            Some(Value::Array(arr)) => {
                return Ok(arr
                    .iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect());
            }
            Some(Value::String(s)) => {
                return Ok(s
                    .split(',')
                    .map(|x| x.trim().to_string())
                    .filter(|x| !x.is_empty())
                    .collect());
            }
            _ => {}
        }
    }
    Err(LateError::Message(format!("missing {}", keys.join("/"))))
}

fn to_snake(v: Value) -> Value {
    map_keys(v, camel_to_snake, false)
}

fn to_camel(v: Value) -> Value {
    map_keys(v, snake_to_camel, false)
}

fn map_keys(v: Value, f: fn(&str) -> String, skip: bool) -> Value {
    match v {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, val) in map {
                let skip_children = skip
                    || k.eq_ignore_ascii_case("headers")
                    || k.eq_ignore_ascii_case("body")
                    || k.eq_ignore_ascii_case("redacted_body")
                    || k.eq_ignore_ascii_case("redactedBody")
                    || k.eq_ignore_ascii_case("query");
                let nk = if skip { k } else { f(&k) };
                out.insert(nk, map_keys(val, f, skip_children));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.into_iter().map(|x| map_keys(x, f, skip)).collect()),
        other => other,
    }
}

async fn blocking<T, F>(f: F) -> Result<T, LateError>
where
    F: FnOnce() -> Result<T, LateError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| LateError::Message(format!("background task: {e}")))?
}

fn camel_to_snake(s: &str) -> String {
    if s.contains('-') || s.contains('/') {
        return s.to_string();
    }
    let mut out = String::new();
    for c in s.chars() {
        if c.is_uppercase() {
            if !out.is_empty() {
                out.push('_');
            }
            out.extend(c.to_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

fn snake_to_camel(s: &str) -> String {
    let mut out = String::new();
    let mut up = false;
    for c in s.chars() {
        if c == '_' {
            up = true;
        } else if up {
            out.extend(c.to_uppercase());
            up = false;
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folder_rename_reads_to_not_new() {
        // UI store.ts sends { from, to, old: from }. `new` is a reserved-ish JS key
        // so the client prefers `to`; req_str must read that first.
        let params = to_snake(json!({
            "from": "Sites/NYC",
            "to": "Sites/Boston",
            "old": "Sites/NYC"
        }));
        assert_eq!(
            req_str(&params, &["from", "old", "path"]).unwrap(),
            "Sites/NYC"
        );
        assert_eq!(
            req_str(&params, &["to", "new", "name"]).unwrap(),
            "Sites/Boston"
        );
        assert_eq!(
            params.get("to").and_then(|v| v.as_str()),
            Some("Sites/Boston")
        );
        assert!(params.get("new").is_none());
    }

    #[test]
    fn folder_rename_aliases_old_new_path_name() {
        let params = to_snake(json!({
            "old": "Sites/NYC",
            "new": "Sites/Boston"
        }));
        assert_eq!(
            req_str(&params, &["from", "old", "path"]).unwrap(),
            "Sites/NYC"
        );
        assert_eq!(
            req_str(&params, &["to", "new", "name"]).unwrap(),
            "Sites/Boston"
        );
        let params = to_snake(json!({
            "path": "Sites/NYC",
            "name": "Sites/Boston"
        }));
        assert_eq!(
            req_str(&params, &["from", "old", "path"]).unwrap(),
            "Sites/NYC"
        );
        assert_eq!(
            req_str(&params, &["to", "new", "name"]).unwrap(),
            "Sites/Boston"
        );
    }

    #[test]
    fn folder_upsert_delete_aliases() {
        let params = to_snake(json!({ "path": "Sites/NYC", "folder": "Sites/NYC" }));
        assert_eq!(req_str(&params, &["path", "folder"]).unwrap(), "Sites/NYC");
    }

    #[test]
    fn parse_open_quick_connect_one_time() {
        let params = to_snake(json!({
            "kind": "ssh",
            "host": "10.1.0.12",
            "port": 22,
            "username": "admin",
            "password": "not-for-logs",
            "saveSession": false,
            "savePassword": true,
            "cols": 120,
            "rows": 36
        }));
        let req = parse_open(&params).unwrap();
        assert_eq!(req.host.as_deref(), Some("10.1.0.12"));
        assert_eq!(req.port, Some(22));
        assert_eq!(req.username.as_deref(), Some("admin"));
        assert_eq!(req.password.as_deref(), Some("not-for-logs"));
        assert!(!req.save_session);
        assert!(req.save_password); // backend still refuses to persist when save_session is false
        assert!(!req.log_session);
        assert!(req.device_id.is_none());
        let dbg = format!("{req:?}");
        assert!(
            !dbg.contains("not-for-logs"),
            "OpenSession Debug must redact passwords"
        );
    }

    #[test]
    fn parse_open_log_session_flag() {
        let params = to_snake(json!({
            "kind": "local",
            "shell": "/bin/sh",
            "logSession": true,
        }));
        let req = parse_open(&params).unwrap();
        assert!(req.log_session);
        assert_eq!(req.kind, late_core::SessionKind::Local);
    }

    #[test]
    fn parse_open_saved_device_still_works() {
        let params = to_snake(json!({
            "kind": "ssh",
            "deviceId": "f4e037d1-cd78-4bbc-8ce0-5a0b1e90a1fb",
            "cols": 120,
            "rows": 36
        }));
        let req = parse_open(&params).unwrap();
        assert_eq!(
            req.device_id.as_deref(),
            Some("f4e037d1-cd78-4bbc-8ce0-5a0b1e90a1fb")
        );
        assert!(req.password.is_none());
        assert!(!req.save_session);
    }

    #[test]
    fn parse_term_input_frame_splits_id_and_bytes() {
        let mut buf = b"a1b2c3d4-e5f6-7890-abcd-ef1234567890".to_vec();
        buf.push(0);
        buf.extend_from_slice(b"sh");
        let (id, data) = parse_term_input_frame(&buf).unwrap();
        assert_eq!(id, "a1b2c3d4-e5f6-7890-abcd-ef1234567890");
        assert_eq!(data, b"sh");
        assert!(parse_term_input_frame(b"no-null").is_none());
        assert!(parse_term_input_frame(b"not a uuid\0x").is_none());
    }

    #[test]
    fn encode_term_data_frame_matches_stdin_layout() {
        let frame = encode_term_data_frame("a1b2c3d4-e5f6-7890-abcd-ef1234567890", b"ok\r\n");
        let (id, data) = parse_term_input_frame(&frame).unwrap();
        assert_eq!(id, "a1b2c3d4-e5f6-7890-abcd-ef1234567890");
        assert_eq!(data, b"ok\r\n");
        assert!(!frame.contains(&b'{'), "must not be JSON");
    }

    #[test]
    fn rpc_null_id_is_a_notification() {
        assert!(is_rpc_notification(&Value::Null));
        assert!(!is_rpc_notification(&json!(1)));
    }

    #[test]
    fn scrollback_rpc_defaults_to_safe_tail() {
        assert_eq!(
            scrollback_rpc_max_chars(&json!({})),
            Some(SCROLLBACK_RPC_DEFAULT_MAX)
        );
        assert_eq!(
            scrollback_rpc_max_chars(&json!({"max_chars": 0})),
            Some(SCROLLBACK_RPC_DEFAULT_MAX)
        );
        assert_eq!(
            scrollback_rpc_max_chars(&json!({"max_chars": 12_000})),
            Some(12_000)
        );
        assert_eq!(
            scrollback_rpc_max_chars(&to_snake(json!({"maxChars": 4000}))),
            Some(4000)
        );
        assert_eq!(scrollback_rpc_max_chars(&json!({"full": true})), None);
        assert_eq!(
            scrollback_rpc_max_chars(&to_snake(json!({"fullBuffer": true}))),
            None
        );
        // Explicit full wins over a numeric max (export-style opt-in).
        assert_eq!(
            scrollback_rpc_max_chars(&json!({"full_buffer": true, "max_chars": 100})),
            None
        );
    }

    #[test]
    fn scrollback_rpc_clamps_max_chars_to_byte_cap() {
        assert_eq!(
            scrollback_rpc_max_chars(&json!({"max_chars": 10_000_000})),
            Some(SCROLLBACK_BYTE_CAP)
        );
        assert_eq!(
            scrollback_rpc_max_chars(&to_snake(json!({"maxChars": SCROLLBACK_BYTE_CAP + 1}))),
            Some(SCROLLBACK_BYTE_CAP)
        );
        assert_eq!(
            scrollback_rpc_max_chars(&json!({"max_chars": SCROLLBACK_BYTE_CAP})),
            Some(SCROLLBACK_BYTE_CAP)
        );
    }

    #[tokio::test]
    async fn session_input_notification_returns_no_body() {
        let dir = std::env::temp_dir().join(format!("late-input-notify-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let paths = late_core::LatePaths {
            config: dir.clone(),
            data: dir.clone(),
        };
        let app = App::boot_with(paths).unwrap();
        let empty = handle(
            &app,
            r#"{"method":"session.input","params":{"session_id":"missing","data":"YQ=="}}"#,
        )
        .await;
        assert_eq!(empty, "");
        let with_id = handle(
            &app,
            r#"{"id":7,"method":"session.input","params":{"session_id":"missing","data":"YQ=="}}"#,
        )
        .await;
        assert!(with_id.contains("\"id\":7"), "{with_id}");
        assert!(with_id.contains("error"), "{with_id}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn capture_list_omits_bodies_diff_still_works() {
        let dir = std::env::temp_dir().join(format!("late-cap-rpc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let paths = late_core::LatePaths {
            config: dir.clone(),
            data: dir.clone(),
        };
        let app = App::boot_with(paths).unwrap();
        let mut store = late_core::capture::CaptureStore::default();
        let ts = "2024-01-01T00:00:00Z";
        store.add(serde_json::from_value(json!({
            "id": "cap-a",
            "name": "before",
            "device_id": null,
            "command": "sess",
            "output": "line-OLD-unique-body\n",
            "created_at": ts,
        }))
        .unwrap());
        store.add(serde_json::from_value(json!({
            "id": "cap-b",
            "name": "after",
            "device_id": null,
            "command": "sess",
            "output": "line-NEW-unique-body\n",
            "created_at": ts,
        }))
        .unwrap());
        store.save(&app.paths).unwrap();

        let list = handle(&app, r#"{"id":1,"method":"capture.list","params":{}}"#).await;
        assert!(list.contains("before") && list.contains("after"), "{list}");
        assert!(
            !list.contains("unique-body"),
            "list must strip output bodies: {list}"
        );

        let diff = handle(
            &app,
            r#"{"id":2,"method":"capture.diff","params":{"a":"cap-a","b":"cap-b"}}"#,
        )
        .await;
        assert!(
            diff.contains("unique-body") || diff.contains("OLD") || diff.contains("NEW"),
            "diff must load bodies from disk: {diff}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
