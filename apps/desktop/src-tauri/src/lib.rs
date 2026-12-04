pub mod agent_manager;
pub mod integrations;
pub mod ipc;
pub mod lifecycle;
pub mod paths;
pub mod settings;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agent_manager::AgentManager;
use ipc::client::{default_runtime_dir, default_transport, DefaultTransport, IpcPaths};
use ipc::IpcHealthClient;
use lifecycle::{CloseAction, ExitAction, TrayLifecycleState};
use settings::{DesktopInstanceLock, SettingsStore, WindowBounds};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    LogicalPosition, LogicalSize, Manager, RunEvent, WindowEvent,
};

pub struct TrayClientState(pub Arc<Mutex<IpcHealthClient<DefaultTransport>>>);
pub struct AgentManagerState(pub Arc<AgentManager>);
pub struct SettingsStoreState(pub SettingsStore);

struct BoundsDebounce {
    pending: Option<WindowBounds>,
    last_saved: Instant,
}

pub struct WindowBoundsState(Mutex<BoundsDebounce>);

pub mod commands {
    use std::path::PathBuf;
    use std::time::Duration;
    use tauri::Manager;

    use super::{AgentManagerState, SettingsStoreState, TrayClientState};
    use crate::agent_manager::{AgentLifecycleResult, AgentOwnershipSummary};
    use crate::integrations::{
        self, ChromeIntegrationStatus, DesktopDiagnostics, IntegrationActionResult,
        LaunchAllResult, VscodeIntegrationStatus,
    };
    use crate::ipc::client::default_runtime_dir;
    use crate::ipc::client::IpcPaths;
    use crate::ipc::SanitizedHealthStatus;
    use crate::settings::DesktopSettings;

    fn resource_dir_for<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
        app.path().resource_dir().ok()
    }

    /// T2/T3/M8 health command: queries the Rust IPC health & presence client and returns
    /// sanitized operational status to the frontend. Never exposes auth tokens.
    #[tauri::command]
    pub fn get_health_status(state: tauri::State<'_, TrayClientState>) -> SanitizedHealthStatus {
        match state.0.lock() {
            Ok(mut client) => client.poll_health(),
            Err(_) => SanitizedHealthStatus {
                state: crate::ipc::TrayHealthState::Offline,
                health: None,
                agent_version: None,
                browser_protection: crate::ipc::UNMONITORED_LABEL.to_string(),
                ide_protection: crate::ipc::UNMONITORED_LABEL.to_string(),
                status_reason: "Tray IPC client lock unavailable".to_string(),
                client_status: None,
            },
        }
    }

    #[tauri::command]
    pub fn get_agent_ownership(
        app: tauri::AppHandle,
        manager: tauri::State<'_, AgentManagerState>,
    ) -> AgentOwnershipSummary {
        let res_dir = resource_dir_for(&app);
        manager.0.ownership_summary(res_dir.as_deref())
    }

    #[tauri::command]
    pub async fn start_agent(
        app: tauri::AppHandle,
        manager: tauri::State<'_, AgentManagerState>,
    ) -> Result<AgentLifecycleResult, String> {
        let mgr = manager.0.clone();
        let res_dir = resource_dir_for(&app);
        tauri::async_runtime::spawn_blocking(move || mgr.ensure_started(res_dir.as_deref()))
            .await
            .map_err(|_| "Agent startup task panicked".to_string())
    }

    #[tauri::command]
    pub async fn stop_agent(
        manager: tauri::State<'_, AgentManagerState>,
        confirm_external: bool,
    ) -> Result<AgentLifecycleResult, String> {
        let mgr = manager.0.clone();
        tauri::async_runtime::spawn_blocking(move || mgr.stop_agent(confirm_external))
            .await
            .map_err(|_| "Agent shutdown task panicked".to_string())
    }

    #[tauri::command]
    pub async fn restart_agent(
        app: tauri::AppHandle,
        manager: tauri::State<'_, AgentManagerState>,
        confirm_external: bool,
    ) -> Result<AgentLifecycleResult, String> {
        let mgr = manager.0.clone();
        let res_dir = resource_dir_for(&app);
        tauri::async_runtime::spawn_blocking(move || {
            mgr.restart_agent(confirm_external, res_dir.as_deref())
        })
        .await
        .map_err(|_| "Agent restart task panicked".to_string())
    }

    #[tauri::command]
    pub fn get_settings(store: tauri::State<'_, SettingsStoreState>) -> DesktopSettings {
        store.0.load()
    }

    #[tauri::command]
    pub fn save_settings(
        store: tauri::State<'_, SettingsStoreState>,
        settings: DesktopSettings,
    ) -> Result<DesktopSettings, String> {
        let previous = store.0.load();
        if settings.launch_at_login != previous.launch_at_login {
            let exe = std::env::current_exe()
                .map_err(|_| "Unable to locate desktop executable".to_string())?;
            store
                .0
                .apply_launch_at_login(settings.launch_at_login, &exe)?;
        }

        let mut merged = settings;
        if merged.remember_window_size && merged.window_bounds.is_none() {
            merged.window_bounds = previous.window_bounds;
        }
        store.0.save(&merged)?;
        Ok(store.0.load())
    }

    #[tauri::command]
    pub fn get_chrome_status(
        app: tauri::AppHandle,
        tray_state: tauri::State<'_, TrayClientState>,
    ) -> ChromeIntegrationStatus {
        let res_dir = resource_dir_for(&app);
        let latest = tray_state.0.lock().ok().map(|mut c| c.poll_health());
        integrations::inspect_chrome_setup(res_dir.as_deref(), latest.as_ref())
    }

    #[tauri::command]
    pub fn install_native_messaging(
        app: tauri::AppHandle,
        extension_id: String,
    ) -> IntegrationActionResult {
        let res_dir = resource_dir_for(&app);
        integrations::install_native_messaging_manifest(&extension_id, res_dir.as_deref())
    }

    #[tauri::command]
    pub fn open_chrome_app(open_extensions_page: bool) -> IntegrationActionResult {
        integrations::open_chrome(open_extensions_page)
    }

    #[tauri::command]
    pub async fn get_vscode_status(
        app: tauri::AppHandle,
        tray_state: tauri::State<'_, TrayClientState>,
    ) -> Result<VscodeIntegrationStatus, String> {
        let res_dir = resource_dir_for(&app);
        let latest = tray_state.0.lock().ok().map(|mut c| c.poll_health());
        tauri::async_runtime::spawn_blocking(move || {
            integrations::inspect_vscode_setup(res_dir.as_deref(), latest.as_ref())
        })
        .await
        .map_err(|_| "VS Code inspection task panicked".to_string())
    }

    #[tauri::command]
    pub async fn install_vscode_extension_cmd(
        app: tauri::AppHandle,
    ) -> Result<IntegrationActionResult, String> {
        let res_dir = resource_dir_for(&app);
        tauri::async_runtime::spawn_blocking(move || {
            integrations::install_vscode_extension(res_dir.as_deref())
        })
        .await
        .map_err(|_| "VS Code install task panicked".to_string())
    }

    #[tauri::command]
    pub fn open_vscode_app() -> IntegrationActionResult {
        integrations::open_vscode()
    }

    #[tauri::command]
    pub async fn launch_all_components(
        app: tauri::AppHandle,
        manager: tauri::State<'_, AgentManagerState>,
        store: tauri::State<'_, SettingsStoreState>,
    ) -> Result<LaunchAllResult, String> {
        let mgr = manager.0.clone();
        let settings = store.0.load();
        let res_dir = resource_dir_for(&app);
        tauri::async_runtime::spawn_blocking(move || {
            integrations::launch_all(&mgr, &settings, res_dir.as_deref(), Duration::from_secs(3))
        })
        .await
        .map_err(|_| "Launch All task panicked".to_string())
    }

    #[tauri::command]
    pub async fn get_diagnostics(
        app: tauri::AppHandle,
        manager: tauri::State<'_, AgentManagerState>,
    ) -> Result<DesktopDiagnostics, String> {
        let mgr = manager.0.clone();
        let res_dir = resource_dir_for(&app);
        let paths = IpcPaths::from_runtime_dir(default_runtime_dir());
        tauri::async_runtime::spawn_blocking(move || {
            integrations::collect_diagnostics(&paths, &mgr, res_dir.as_deref())
        })
        .await
        .map_err(|_| "Diagnostics task panicked".to_string())
    }
}

fn show_and_focus_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    app.state::<TrayLifecycleState>().on_show_status();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn capture_and_persist_bounds<R: tauri::Runtime>(app: &tauri::AppHandle<R>, force: bool) {
    let store = app.state::<SettingsStoreState>();
    let mut settings = store.0.load();
    if !settings.remember_window_size {
        return;
    }

    let bounds_state = app.state::<WindowBoundsState>();
    let mut guard = bounds_state.0.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(bounds) = guard.pending.clone() {
        if force || guard.last_saved.elapsed() >= Duration::from_millis(400) {
            settings.window_bounds = Some(bounds.sanitized());
            let _ = store.0.save(&settings);
            guard.last_saved = Instant::now();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let settings_store = SettingsStore::default();
    let Ok(_instance_lock) = DesktopInstanceLock::acquire(&settings_store.config_dir) else {
        // Single desktop instance already running; avoid duplicate tray/windows cleanly.
        return;
    };

    let tray_client = Arc::new(Mutex::new(IpcHealthClient::new(default_transport())));
    let runtime_paths = IpcPaths::from_runtime_dir(default_runtime_dir());
    let custom_runtime = std::env::var_os("SHADOWSHIELD_RUNTIME_DIR").is_some();
    let agent_manager = Arc::new(AgentManager::new(
        runtime_paths,
        custom_runtime,
        tray_client.clone(),
    ));

    let app = tauri::Builder::default()
        .manage(TrayClientState(tray_client.clone()))
        .manage(AgentManagerState(agent_manager.clone()))
        .manage(SettingsStoreState(settings_store.clone()))
        .manage(WindowBoundsState(Mutex::new(BoundsDebounce {
            pending: None,
            last_saved: Instant::now(),
        })))
        .manage(TrayLifecycleState::new(true))
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            // Restore non-sensitive window geometry if enabled cleanly.
            let initial_settings = app.state::<SettingsStoreState>().0.load();
            if initial_settings.remember_window_size {
                if let Some(bounds) = initial_settings.window_bounds {
                    let clean = bounds.sanitized();
                    if let Some(win) = app.get_webview_window("main") {
                        let _ =
                            win.set_size(LogicalSize::new(clean.width as f64, clean.height as f64));
                        if let (Some(x), Some(y)) = (clean.x, clean.y) {
                            let _ = win.set_position(LogicalPosition::new(x as f64, y as f64));
                        }
                    }
                }
            }

            // Automatic non-blocking security engine startup if configured (never launches apps silently).
            if initial_settings.auto_start_agent {
                let mgr = app.state::<AgentManagerState>().0.clone();
                let res_dir = app.path().resource_dir().ok();
                std::thread::spawn(move || {
                    let _ = mgr.ensure_started(res_dir.as_deref());
                });
            }

            let lifecycle = app.state::<TrayLifecycleState>();
            if lifecycle.mark_tray_initialized() {
                let show_item = MenuItem::with_id(
                    app,
                    "show_status",
                    "Show Control Center",
                    true,
                    None::<&str>,
                )?;
                let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

                let mut tray_builder = TrayIconBuilder::with_id("shadowshield-tray")
                    .menu(&menu)
                    .tooltip("ShadowShield — Control Center & Tray")
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show_status" => {
                            show_and_focus_main_window(app);
                        }
                        "quit" => {
                            capture_and_persist_bounds(app, true);
                            app.state::<TrayLifecycleState>().on_quit_requested();
                            app.state::<AgentManagerState>()
                                .0
                                .shutdown_managed_on_quit();
                            if let Ok(mut client) = app.state::<TrayClientState>().0.lock() {
                                client.shutdown();
                            }
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_and_focus_main_window(tray.app_handle());
                        }
                    });

                if let Some(icon) = app.default_window_icon() {
                    tray_builder = tray_builder.icon(icon.clone());
                }

                tray_builder.build(app)?;
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        capture_and_persist_bounds(window.app_handle(), true);
                        let action = window
                            .app_handle()
                            .state::<TrayLifecycleState>()
                            .on_close_requested();
                        if action == CloseAction::HideToTray {
                            api.prevent_close();
                            let _ = window.hide();
                        }
                    }
                    WindowEvent::Resized(size) => {
                        let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
                        let logical = size.to_logical::<u32>(scale);
                        if logical.width > 0 && logical.height > 0 {
                            let bounds_state = window.app_handle().state::<WindowBoundsState>();
                            {
                                let mut guard =
                                    bounds_state.0.lock().unwrap_or_else(|e| e.into_inner());
                                let prev = guard.pending.clone();
                                guard.pending = Some(WindowBounds {
                                    width: logical.width,
                                    height: logical.height,
                                    x: prev.as_ref().and_then(|b| b.x),
                                    y: prev.as_ref().and_then(|b| b.y),
                                });
                            }
                            capture_and_persist_bounds(window.app_handle(), false);
                        }
                    }
                    WindowEvent::Moved(pos) => {
                        let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
                        let logical = pos.to_logical::<i32>(scale);
                        let bounds_state = window.app_handle().state::<WindowBoundsState>();
                        {
                            let mut guard =
                                bounds_state.0.lock().unwrap_or_else(|e| e.into_inner());
                            let current_size =
                                window.inner_size().ok().map(|s| s.to_logical::<u32>(scale));
                            let width = current_size
                                .map(|s| s.width)
                                .or_else(|| guard.pending.as_ref().map(|b| b.width))
                                .unwrap_or(settings::DEFAULT_WINDOW_WIDTH);
                            let height = current_size
                                .map(|s| s.height)
                                .or_else(|| guard.pending.as_ref().map(|b| b.height))
                                .unwrap_or(settings::DEFAULT_WINDOW_HEIGHT);
                            guard.pending = Some(WindowBounds {
                                width,
                                height,
                                x: Some(logical.x),
                                y: Some(logical.y),
                            });
                        }
                        capture_and_persist_bounds(window.app_handle(), false);
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_health_status,
            commands::get_agent_ownership,
            commands::start_agent,
            commands::stop_agent,
            commands::restart_agent,
            commands::get_settings,
            commands::save_settings,
            commands::get_chrome_status,
            commands::install_native_messaging,
            commands::open_chrome_app,
            commands::get_vscode_status,
            commands::install_vscode_extension_cmd,
            commands::open_vscode_app,
            commands::launch_all_components,
            commands::get_diagnostics,
        ])
        .build(tauri::generate_context!())
        .expect("error while building ShadowShield desktop application");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { api, .. } => {
            let action = app_handle.state::<TrayLifecycleState>().on_exit_requested();
            if action == ExitAction::PreventExit {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            capture_and_persist_bounds(app_handle, true);
            app_handle
                .state::<AgentManagerState>()
                .0
                .shutdown_managed_on_quit();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } if !has_visible_windows => {
            show_and_focus_main_window(app_handle);
        }
        _ => {}
    });
}
