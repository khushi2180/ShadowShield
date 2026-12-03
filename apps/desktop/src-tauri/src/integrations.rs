use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use crate::agent_manager::{AgentLifecycleResult, AgentManager};
use crate::ipc::client::IpcPaths;
use crate::ipc::protocol::{
    ClientAggregateState, GetClientStatusResponse, SanitizedHealthStatus, TrayHealthState,
};
use crate::paths::{
    chrome_extensions_dir, chrome_native_messaging_dir, is_strict_executable, redact_home_prefix,
    resolve_bundled_vsix, resolve_chrome_app, resolve_extension_bundle_dir, resolve_sidecar_binary,
    resolve_vscode_app, resolve_vscode_cli,
};
use crate::settings::DesktopSettings;

pub const NATIVE_HOST_MANIFEST_NAME: &str = "com.shadowshield.agent.json";
pub const NATIVE_HOST_ID: &str = "com.shadowshield.agent";
pub const VSCODE_EXTENSION_ID: &str = "shadowshield.shadowshield-vscode";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChromeIntegrationStatus {
    pub chrome_installed: bool,
    pub chrome_path_hint: Option<String>,
    pub native_host_binary_ready: bool,
    pub native_host_path_hint: Option<String>,
    pub manifest_installed: bool,
    pub manifest_valid: bool,
    pub manifest_matches_bundled_host: bool,
    pub configured_extension_ids: Vec<String>,
    pub extension_detected_in_profile: bool,
    pub extension_bundle_available: bool,
    pub extension_bundle_hint: Option<String>,
    pub browser_client_state: ClientAggregateState,
    pub connected_count: usize,
    pub status_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VscodeIntegrationStatus {
    pub vscode_installed: bool,
    pub cli_available: bool,
    pub vsix_packaged: bool,
    pub vsix_path_hint: Option<String>,
    pub extension_installed: Option<bool>,
    pub ide_client_state: ClientAggregateState,
    pub connected_count: usize,
    pub status_summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IntegrationActionResult {
    pub ok: bool,
    pub error_category: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComponentLaunchStatus {
    pub attempted: bool,
    pub skipped: bool,
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LaunchAllResult {
    pub ok: bool,
    pub agent: AgentLifecycleResult,
    pub chrome: ComponentLaunchStatus,
    pub vscode: ComponentLaunchStatus,
    pub client_status: Option<GetClientStatusResponse>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopDiagnostics {
    pub agent_binary_available: bool,
    pub agent_binary_source: String,
    pub native_host_binary_available: bool,
    pub native_host_binary_source: String,
    pub runtime_socket_present: bool,
    pub auth_token_present: bool,
    pub agent_state: TrayHealthState,
    pub ipc_authenticated: bool,
    pub inspection_engine_available: bool,
    pub client_presence_supported: bool,
    pub chrome_installed: bool,
    pub native_messaging_ready: bool,
    pub vscode_installed: bool,
    pub vscode_extension_installed: Option<bool>,
    pub last_error_category: Option<String>,
    pub last_error_message: Option<String>,
}

/// Validates a Chrome Extension ID strictly (`32` lowercase `a..=p` chars, rejecting known placeholders).
pub fn validate_chrome_extension_id(raw: &str) -> Result<&str, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Chrome extension ID is required");
    }
    let upper = trimmed.to_ascii_uppercase();
    if trimmed == "test-ext-id"
        || upper == "YOUR_ACTUAL_EXTENSION_ID"
        || upper == "YOUR_REAL_EXTENSION_ID"
        || upper == "CURRENT_EXTENSION_ID"
    {
        return Err("Placeholder Chrome extension ID rejected");
    }
    if trimmed.len() != 32 || !trimmed.bytes().all(|b| matches!(b, b'a'..=b'p')) {
        return Err("Invalid Chrome extension ID format (expected 32 lowercase characters a-p)");
    }
    Ok(trimmed)
}

/// Inspects real macOS Chrome installation, Native Messaging manifest, bundled host binary, and presence state.
pub fn inspect_chrome_setup(
    resource_dir: Option<&Path>,
    latest_status: Option<&SanitizedHealthStatus>,
) -> ChromeIntegrationStatus {
    let chrome_app = resolve_chrome_app();
    let nh_res = resolve_sidecar_binary(
        "shadowshield-native-host",
        "SHADOWSHIELD_NATIVE_HOST_BIN",
        resource_dir,
    );
    let ext_bundle = resolve_extension_bundle_dir(resource_dir);
    let manifest_path = chrome_native_messaging_dir().join(NATIVE_HOST_MANIFEST_NAME);

    let mut manifest_installed = false;
    let mut manifest_valid = false;
    let mut manifest_matches_bundled_host = false;
    let mut configured_extension_ids: Vec<String> = Vec::new();

    if manifest_path.is_file() {
        manifest_installed = true;
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                let name_ok = val.get("name").and_then(|v| v.as_str()) == Some(NATIVE_HOST_ID);
                let type_ok = val.get("type").and_then(|v| v.as_str()) == Some("stdio");
                let path_val = val.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let manifest_host_path = Path::new(path_val);
                let host_exec_ok = !path_val.is_empty() && is_strict_executable(manifest_host_path);

                if let Some(origins) = val.get("allowed_origins").and_then(|v| v.as_array()) {
                    for origin in origins {
                        if let Some(s) = origin.as_str() {
                            if let Some(id_part) = s
                                .strip_prefix("chrome-extension://")
                                .and_then(|r| r.strip_suffix('/'))
                            {
                                if validate_chrome_extension_id(id_part).is_ok() {
                                    configured_extension_ids.push(id_part.to_string());
                                }
                            }
                        }
                    }
                }

                manifest_valid =
                    name_ok && type_ok && host_exec_ok && !configured_extension_ids.is_empty();

                if let Some(bundled_path) = nh_res.path.as_ref() {
                    let canon_manifest = fs::canonicalize(manifest_host_path).ok();
                    let canon_bundled = fs::canonicalize(bundled_path).ok();
                    manifest_matches_bundled_host =
                        canon_manifest.is_some() && canon_manifest == canon_bundled;
                }
            }
        }
    }

    // Check only configured IDs inside Chrome Default/Extensions (never assuming installed just because Chrome exists).
    let ext_dir = chrome_extensions_dir();
    let extension_detected_in_profile = configured_extension_ids
        .iter()
        .any(|id| ext_dir.join(id).is_dir());

    let browser_group = latest_status
        .and_then(|s| s.client_status.as_ref())
        .map(|cs| &cs.browser);

    let (browser_client_state, connected_count) = match browser_group {
        Some(bg) => (bg.state, bg.connected_count),
        None => (ClientAggregateState::Unknown, 0),
    };

    let status_summary = if !chrome_app.is_some() {
        "Google Chrome not detected in standard Applications folders".to_string()
    } else if !nh_res.executable {
        "Bundled shadowshield-native-host binary unavailable".to_string()
    } else if !manifest_installed {
        "Chrome detected; Native Messaging manifest not installed yet".to_string()
    } else if !manifest_valid {
        "Native Messaging manifest exists but requires repair".to_string()
    } else if !manifest_matches_bundled_host {
        "Native Messaging manifest points to a different host executable; repair recommended"
            .to_string()
    } else if browser_client_state == ClientAggregateState::Connected {
        format!("Browser extension connected ({} active)", connected_count)
    } else {
        "Native Messaging configured; waiting for Chrome extension connection".to_string()
    };

    ChromeIntegrationStatus {
        chrome_installed: chrome_app.is_some(),
        chrome_path_hint: chrome_app.as_deref().map(redact_home_prefix),
        native_host_binary_ready: nh_res.executable,
        native_host_path_hint: nh_res.path.as_deref().map(redact_home_prefix),
        manifest_installed,
        manifest_valid,
        manifest_matches_bundled_host,
        configured_extension_ids,
        extension_detected_in_profile,
        extension_bundle_available: ext_bundle.is_some(),
        extension_bundle_hint: ext_bundle.as_deref().map(redact_home_prefix),
        browser_client_state,
        connected_count,
        status_summary,
    }
}

/// Installs or repairs `com.shadowshield.agent.json` in Chrome's NativeMessagingHosts directory
/// referencing the verified bundled `shadowshield-native-host` executable and validated extension ID.
pub fn install_native_messaging_manifest(
    extension_id: &str,
    resource_dir: Option<&Path>,
) -> IntegrationActionResult {
    let valid_id = match validate_chrome_extension_id(extension_id) {
        Ok(id) => id,
        Err(msg) => {
            return IntegrationActionResult {
                ok: false,
                error_category: Some("invalid_extension_id".to_string()),
                message: msg.to_string(),
            };
        }
    };

    let nh_res = resolve_sidecar_binary(
        "shadowshield-native-host",
        "SHADOWSHIELD_NATIVE_HOST_BIN",
        resource_dir,
    );
    let Some(host_path) = nh_res.path.filter(|_| nh_res.executable) else {
        return IntegrationActionResult {
            ok: false,
            error_category: Some("native_host_missing".to_string()),
            message: "Bundled shadowshield-native-host executable not found or not executable"
                .to_string(),
        };
    };

    let host_abs = fs::canonicalize(&host_path).unwrap_or(host_path);
    let manifest = serde_json::json!({
        "name": NATIVE_HOST_ID,
        "description": "ShadowShield Enterprise AI Data Protection",
        "path": host_abs.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": [
            format!("chrome-extension://{}/", valid_id)
        ]
    });

    let nm_dir = chrome_native_messaging_dir();
    if let Err(e) = fs::create_dir_all(&nm_dir) {
        return IntegrationActionResult {
            ok: false,
            error_category: Some("manifest_write_failed".to_string()),
            message: format!("Failed preparing NativeMessagingHosts directory: {}", e),
        };
    }

    let dest = nm_dir.join(NATIVE_HOST_MANIFEST_NAME);
    let tmp = nm_dir.join(format!("{}.tmp", NATIVE_HOST_MANIFEST_NAME));
    let json_bytes = match serde_json::to_string_pretty(&manifest) {
        Ok(s) => format!("{}\n", s),
        Err(e) => {
            return IntegrationActionResult {
                ok: false,
                error_category: Some("manifest_serialize_failed".to_string()),
                message: format!("Failed serializing Native Messaging manifest: {}", e),
            };
        }
    };

    if let Err(e) = fs::write(&tmp, json_bytes.as_bytes()).and_then(|_| fs::rename(&tmp, &dest)) {
        return IntegrationActionResult {
            ok: false,
            error_category: Some("manifest_write_failed".to_string()),
            message: format!("Failed writing Native Messaging manifest: {}", e),
        };
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o644));
    }

    IntegrationActionResult {
        ok: true,
        error_category: None,
        message: "Chrome Native Messaging manifest installed and verified".to_string(),
    }
}

/// Opens Google Chrome cleanly (optionally targeting `chrome://extensions/` page via Chrome CLI flag/arg).
pub fn open_chrome(open_extensions_page: bool) -> IntegrationActionResult {
    let Some(chrome_app) = resolve_chrome_app() else {
        return IntegrationActionResult {
            ok: false,
            error_category: Some("chrome_not_installed".to_string()),
            message: "Google Chrome is not installed in Applications".to_string(),
        };
    };

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/open");
        cmd.arg("-a").arg(&chrome_app);
        if open_extensions_page {
            cmd.args(["--args", "chrome://extensions/"]);
        }
        match cmd.status() {
            Ok(s) if s.success() => IntegrationActionResult {
                ok: true,
                error_category: None,
                message: if open_extensions_page {
                    "Opened Chrome Extensions management page".to_string()
                } else {
                    "Launched Google Chrome".to_string()
                },
            },
            _ => IntegrationActionResult {
                ok: false,
                error_category: Some("chrome_launch_failed".to_string()),
                message: "Failed launching Google Chrome".to_string(),
            },
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (chrome_app, open_extensions_page);
        IntegrationActionResult {
            ok: false,
            error_category: Some("unsupported_platform".to_string()),
            message: "Opening Chrome via Finder LaunchServices is supported on macOS".to_string(),
        }
    }
}

/// Inspects VS Code application, CLI, packaged VSIX availability, and extension installation status.
pub fn inspect_vscode_setup(
    resource_dir: Option<&Path>,
    latest_status: Option<&SanitizedHealthStatus>,
) -> VscodeIntegrationStatus {
    let app = resolve_vscode_app();
    let cli = resolve_vscode_cli();
    let vsix = resolve_bundled_vsix(resource_dir);

    let extension_installed = cli.as_ref().and_then(|cli_path| {
        Command::new(cli_path)
            .arg("--list-extensions")
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| {
                let text = String::from_utf8_lossy(&out.stdout);
                text.lines()
                    .any(|line| line.trim().eq_ignore_ascii_case(VSCODE_EXTENSION_ID))
            })
    });

    let ide_group = latest_status
        .and_then(|s| s.client_status.as_ref())
        .map(|cs| &cs.ide);
    let (ide_client_state, connected_count) = match ide_group {
        Some(ig) => (ig.state, ig.connected_count),
        None => (ClientAggregateState::Unknown, 0),
    };

    let vscode_installed = app.is_some() || cli.is_some();
    let status_summary = if !vscode_installed {
        "Visual Studio Code not detected".to_string()
    } else if extension_installed == Some(false) {
        "VS Code detected; ShadowShield extension not installed yet".to_string()
    } else if ide_client_state == ClientAggregateState::Connected {
        format!("VS Code extension active ({} connected)", connected_count)
    } else if extension_installed == Some(true) {
        "ShadowShield VS Code extension installed; open VS Code to connect".to_string()
    } else {
        "VS Code detected; install CLI to verify installed extensions".to_string()
    };

    VscodeIntegrationStatus {
        vscode_installed,
        cli_available: cli.is_some(),
        vsix_packaged: vsix.is_some(),
        vsix_path_hint: vsix.as_deref().map(redact_home_prefix),
        extension_installed,
        ide_client_state,
        connected_count,
        status_summary,
    }
}

/// Installs ONLY the bundled `shadowshield.vsix` via VS Code CLI after explicit user confirmation.
pub fn install_vscode_extension(resource_dir: Option<&Path>) -> IntegrationActionResult {
    let Some(cli_path) = resolve_vscode_cli() else {
        return IntegrationActionResult {
            ok: false,
            error_category: Some("vscode_cli_missing".to_string()),
            message: "VS Code CLI (`code`) not found. Install 'code' in PATH from VS Code Command Palette.".to_string(),
        };
    };

    let Some(vsix_path) = resolve_bundled_vsix(resource_dir) else {
        return IntegrationActionResult {
            ok: false,
            error_category: Some("vsix_not_found".to_string()),
            message: "Bundled ShadowShield VSIX package not found".to_string(),
        };
    };

    match Command::new(&cli_path)
        .args([
            "--install-extension",
            vsix_path.to_string_lossy().as_ref(),
            "--force",
        ])
        .output()
    {
        Ok(out) if out.status.success() => IntegrationActionResult {
            ok: true,
            error_category: None,
            message: "ShadowShield VS Code extension installed cleanly from bundled VSIX"
                .to_string(),
        },
        Ok(_) => IntegrationActionResult {
            ok: false,
            error_category: Some("vsix_install_failed".to_string()),
            message: "VS Code extension installation exited with an error".to_string(),
        },
        Err(_) => IntegrationActionResult {
            ok: false,
            error_category: Some("vsix_install_failed".to_string()),
            message: "Failed invoking VS Code CLI for VSIX installation".to_string(),
        },
    }
}

/// Opens Visual Studio Code cleanly without arbitrary workspace paths or prompts.
pub fn open_vscode() -> IntegrationActionResult {
    #[cfg(target_os = "macos")]
    if let Some(app_path) = resolve_vscode_app() {
        return match Command::new("/usr/bin/open")
            .arg("-a")
            .arg(&app_path)
            .status()
        {
            Ok(s) if s.success() => IntegrationActionResult {
                ok: true,
                error_category: None,
                message: "Launched Visual Studio Code".to_string(),
            },
            _ => IntegrationActionResult {
                ok: false,
                error_category: Some("vscode_launch_failed".to_string()),
                message: "Failed launching Visual Studio Code".to_string(),
            },
        };
    }

    if let Some(cli) = resolve_vscode_cli() {
        return match Command::new(&cli).status() {
            Ok(s) if s.success() => IntegrationActionResult {
                ok: true,
                error_category: None,
                message: "Launched Visual Studio Code".to_string(),
            },
            _ => IntegrationActionResult {
                ok: false,
                error_category: Some("vscode_launch_failed".to_string()),
                message: "Failed launching Visual Studio Code".to_string(),
            },
        };
    }

    IntegrationActionResult {
        ok: false,
        error_category: Some("vscode_not_installed".to_string()),
        message: "Visual Studio Code is not installed".to_string(),
    }
}

/// Orchestrates unified Launch All respecting user startup settings and bounded presence checks.
pub fn launch_all(
    agent_manager: &AgentManager,
    settings: &DesktopSettings,
    resource_dir: Option<&Path>,
    presence_wait: Duration,
) -> LaunchAllResult {
    let agent = agent_manager.ensure_started(resource_dir);
    if !agent.ok {
        return LaunchAllResult {
            ok: false,
            agent,
            chrome: ComponentLaunchStatus {
                attempted: false,
                skipped: true,
                ok: false,
                message: "Skipped because core agent failed to start".to_string(),
            },
            vscode: ComponentLaunchStatus {
                attempted: false,
                skipped: true,
                ok: false,
                message: "Skipped because core agent failed to start".to_string(),
            },
            client_status: None,
            summary: "Launch All aborted: core agent unavailable".to_string(),
        };
    }

    let chrome = if settings.launch_chrome_on_launch_all {
        let res = open_chrome(false);
        ComponentLaunchStatus {
            attempted: true,
            skipped: false,
            ok: res.ok,
            message: res.message,
        }
    } else {
        ComponentLaunchStatus {
            attempted: false,
            skipped: true,
            ok: true,
            message: "Skipped (disabled in Settings)".to_string(),
        }
    };

    let vscode = if settings.launch_vscode_on_launch_all {
        let res = open_vscode();
        ComponentLaunchStatus {
            attempted: true,
            skipped: false,
            ok: res.ok,
            message: res.message,
        }
    } else {
        ComponentLaunchStatus {
            attempted: false,
            skipped: true,
            ok: true,
            message: "Skipped (disabled in Settings)".to_string(),
        }
    };

    // Wait briefly within bounded window for launched integrations to register real presence (never fabricated).
    let mut latest_client_status = agent.status.as_ref().and_then(|s| s.client_status.clone());

    if (chrome.attempted && chrome.ok) || (vscode.attempted && vscode.ok) {
        let wait_deadline = Instant::now() + presence_wait;
        while Instant::now() < wait_deadline {
            let poll = agent_manager.probe_fresh_health();
            if let Some(cs) = poll.client_status {
                let want_browser = !chrome.attempted
                    || !chrome.ok
                    || cs.browser.state == ClientAggregateState::Connected;
                let want_ide = !vscode.attempted
                    || !vscode.ok
                    || cs.ide.state == ClientAggregateState::Connected;
                latest_client_status = Some(cs);
                if want_browser && want_ide {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(150));
        }
    }

    let all_ok = agent.ok && chrome.ok && vscode.ok;
    let summary = if all_ok {
        "Launch All completed; check live client presence tiles for extension registration"
            .to_string()
    } else {
        "Launch All completed with partial component warnings".to_string()
    };

    LaunchAllResult {
        ok: all_ok,
        agent,
        chrome,
        vscode,
        client_status: latest_client_status,
        summary,
    }
}

/// Builds a sanitized local diagnostics report without exposing tokens, prompts, or raw frames.
pub fn collect_diagnostics(
    paths: &IpcPaths,
    agent_manager: &AgentManager,
    resource_dir: Option<&Path>,
) -> DesktopDiagnostics {
    let ownership = agent_manager.ownership_summary(resource_dir);
    let nh_res = resolve_sidecar_binary(
        "shadowshield-native-host",
        "SHADOWSHIELD_NATIVE_HOST_BIN",
        resource_dir,
    );
    let health = agent_manager.probe_fresh_health();
    let chrome = inspect_chrome_setup(resource_dir, Some(&health));
    let vscode = inspect_vscode_setup(resource_dir, Some(&health));

    let ipc_authenticated = matches!(
        health.state,
        TrayHealthState::Online | TrayHealthState::Degraded
    );
    let inspection_engine_available = health
        .health
        .as_ref()
        .is_some_and(|h| h.inspection_engine_available);
    let client_presence_supported = health.client_status.is_some();

    DesktopDiagnostics {
        agent_binary_available: ownership.binary_available,
        agent_binary_source: ownership.binary_source,
        native_host_binary_available: nh_res.executable,
        native_host_binary_source: nh_res.source.to_string(),
        runtime_socket_present: paths.socket_path.exists(),
        auth_token_present: paths.token_path.is_file(),
        agent_state: health.state,
        ipc_authenticated,
        inspection_engine_available,
        client_presence_supported,
        chrome_installed: chrome.chrome_installed,
        native_messaging_ready: chrome.manifest_installed
            && chrome.manifest_valid
            && chrome.manifest_matches_bundled_host,
        vscode_installed: vscode.vscode_installed,
        vscode_extension_installed: vscode.extension_installed,
        last_error_category: ownership.last_error_category,
        last_error_message: ownership.last_error_message,
    }
}
