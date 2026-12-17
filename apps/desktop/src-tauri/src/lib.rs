use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::Manager;

struct Sidecars {
    children: Mutex<Vec<Child>>,
}

#[tauri::command]
fn late_token(window: tauri::WebviewWindow) -> Result<String, String> {
    let url = window.url().map_err(|err| err.to_string())?;
    let is_app = matches!(
        (url.scheme(), url.host_str(), url.port()),
        ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None)
    );
    let is_dev = cfg!(debug_assertions)
        && (url.scheme(), url.host_str(), url.port()) == ("http", Some("127.0.0.1"), Some(5173));
    if window.label() != "main" || !(is_app || is_dev) {
        return Err("Late token is only available to the main window".into());
    }
    let config = dirs::config_dir().ok_or("Late config directory is unavailable")?;
    std::fs::read_to_string(config.join("late").join("sidecar.token"))
        .map(|token| token.trim().to_string())
        .map_err(|err| err.to_string())
}

fn spawn_optional(bin: &str, args: &[&str]) -> Option<Child> {
    match Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(child) => {
            eprintln!("late: spawned {bin}");
            Some(child)
        }
        Err(err) => {
            eprintln!("late: did not spawn {bin}: {err}");
            None
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![late_token])
        .setup(|_app| {
            let mut kids = Vec::new();
            if std::env::var("LATE_SPAWN_SIDECARS").ok().as_deref() == Some("1") {
                if let Some(c) = spawn_optional("late-daemon", &[]) {
                    kids.push(c);
                }
                let sidecar = std::env::var("LATE_SIDECAR_JS").unwrap_or_else(|_| {
                    "apps/agent-sidecar/src/index.ts".into()
                });
                if let Some(c) = spawn_optional("npx", &["tsx", &sidecar]) {
                    kids.push(c);
                }
            }
            _app.manage(Sidecars {
                children: Mutex::new(kids),
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Late");
}
