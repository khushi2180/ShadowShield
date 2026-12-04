use shadowshield_desktop_lib::agent_manager::AgentManager;
use shadowshield_desktop_lib::integrations::{
    collect_diagnostics, inspect_chrome_setup, inspect_vscode_setup,
    install_native_messaging_manifest, install_vscode_extension, launch_all,
    validate_chrome_extension_id,
};
use shadowshield_desktop_lib::ipc::client::{IpcHealthClient, IpcPaths, UnixIpcTransport};
use shadowshield_desktop_lib::ipc::protocol::TrayHealthState;
use shadowshield_desktop_lib::settings::{
    DesktopInstanceLock, DesktopSettings, SettingsStore, WindowBounds, MIN_WINDOW_HEIGHT,
    MIN_WINDOW_WIDTH,
};
use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

static COUNTER: AtomicU64 = AtomicU64::new(1);
static ENV_MUTEX: Mutex<()> = Mutex::new(());

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let idx = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = PathBuf::from(format!(
            "/tmp/ss-m9-{}-{}-{}",
            prefix,
            std::process::id(),
            idx
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Option<Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

fn find_built_binary(name: &str) -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let target_dir = manifest_dir.join("..").join("..").join("..").join("target");
    for profile in ["debug", "release"] {
        let p = target_dir.join(profile).join(name);
        if p.exists() {
            return p;
        }
    }
    panic!("Expected {} under {:?}/{{debug,release}}", name, target_dir);
}

#[test]
fn tauri_conf_configures_resizable_window_and_sidecars() {
    let conf_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
    let raw = fs::read_to_string(&conf_path).unwrap();
    let json: serde_json::Value = serde_json::from_str(&raw).unwrap();

    let win = &json["app"]["windows"][0];
    assert_eq!(win["resizable"], true);
    assert_eq!(win["maximizable"], true);
    assert_eq!(win["minimizable"], true);
    assert!(win["minWidth"].as_u64().unwrap() >= 360);
    assert!(win["minHeight"].as_u64().unwrap() >= 460);
    assert!(win.get("maxWidth").is_none());
    assert!(win.get("maxHeight").is_none());

    let sidecars = json["bundle"]["externalBin"].as_array().unwrap();
    assert!(sidecars
        .iter()
        .any(|v| v.as_str() == Some("binaries/shadowshield-agent")));
    assert!(sidecars
        .iter()
        .any(|v| v.as_str() == Some("binaries/shadowshield-native-host")));
}

#[test]
fn settings_store_defaults_sanitization_permissions_and_instance_lock() {
    let dir = TempDirGuard::new("settings");
    let launch_dir = dir.0.join("LaunchAgents");
    let store = SettingsStore::new(dir.0.join("cfg"), launch_dir.clone());

    let defaults = store.load();
    assert!(defaults.auto_start_agent);
    assert!(defaults.launch_chrome_on_launch_all);
    assert!(defaults.launch_vscode_on_launch_all);
    assert!(defaults.remember_window_size);
    assert!(!defaults.launch_at_login);

    let mut custom = defaults;
    custom.auto_start_agent = false;
    custom.window_bounds = Some(WindowBounds {
        width: 120,
        height: 150,
        x: Some(40),
        y: Some(60),
    });
    store.save(&custom).unwrap();

    let loaded = store.load();
    assert!(!loaded.auto_start_agent);
    let bounds = loaded.window_bounds.as_ref().unwrap();
    assert_eq!(bounds.width, MIN_WINDOW_WIDTH);
    assert_eq!(bounds.height, MIN_WINDOW_HEIGHT);

    // Permissions strictly 0600 on persisted settings file
    let mode = fs::metadata(store.settings_path())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);

    // Disable remember_window_size drops stored bounds cleanly
    let mut no_bounds = loaded;
    no_bounds.remember_window_size = false;
    store.save(&no_bounds).unwrap();
    assert!(store.load().window_bounds.is_none());

    // Single desktop instance lock prevents duplicate process
    let lock1 = DesktopInstanceLock::acquire(&store.config_dir).expect("first instance lock");
    assert!(DesktopInstanceLock::acquire(&store.config_dir).is_err());
    drop(lock1);
    let _lock2 = DesktopInstanceLock::acquire(&store.config_dir).expect("re-acquire after drop");

    // Corrupt settings file safely falls back to defaults
    fs::write(store.settings_path(), b"{corrupt json").unwrap();
    assert_eq!(store.load(), DesktopSettings::default());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_launch_agent_plist_opt_in_and_cleanup() {
    let dir = TempDirGuard::new("plist");
    let store = SettingsStore::new(dir.0.join("cfg"), dir.0.join("LaunchAgents"));
    let fake_exe = dir.0.join("ShadowShield");
    fs::write(&fake_exe, b"#!/bin/sh\nexit 0\n").unwrap();

    store.apply_launch_at_login(true, &fake_exe).unwrap();
    let plist_path = store.launch_agent_plist_path();
    assert!(plist_path.is_file());
    let plist_body = fs::read_to_string(&plist_path).unwrap();
    assert!(plist_body.contains("com.shadowshield.desktop"));
    assert!(plist_body.contains("<true/>"));

    store.apply_launch_at_login(false, &fake_exe).unwrap();
    assert!(!plist_path.exists());
}

#[test]
fn agent_manager_handles_missing_early_exit_and_timeout_failures() {
    let _env_guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDirGuard::new("agent-fail");
    let paths = IpcPaths::from_runtime_dir(dir.0.join("run"));
    fs::create_dir_all(&paths.runtime_dir).unwrap();
    fs::set_permissions(&paths.runtime_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let tray_client = Arc::new(Mutex::new(IpcHealthClient::new(UnixIpcTransport::new(
        paths.clone(),
    ))));
    let mgr = AgentManager::with_timeouts(
        paths.clone(),
        true,
        Duration::from_millis(500),
        Duration::from_secs(1),
        tray_client.clone(),
    );

    // 1. Missing binary path
    env::set_var("SHADOWSHIELD_AGENT_BIN", dir.0.join("nonexistent-agent"));
    let missing_res = mgr.ensure_started(None);
    assert!(!missing_res.ok);
    assert_eq!(
        missing_res.error_category.as_deref(),
        Some("agent_binary_missing")
    );

    // 2. Premature exiting script
    let exit_script = dir.0.join("early-exit");
    fs::write(&exit_script, "#!/bin/sh\nexit 1\n").unwrap();
    fs::set_permissions(&exit_script, fs::Permissions::from_mode(0o755)).unwrap();
    env::set_var("SHADOWSHIELD_AGENT_BIN", &exit_script);
    let early_res = mgr.ensure_started(None);
    assert!(!early_res.ok);
    assert_eq!(
        early_res.error_category.as_deref(),
        Some("process_exited_early")
    );

    // 3. Unresponsive binary that never binds socket -> startup_timeout + clean kill
    let sleep_script = dir.0.join("hang-agent");
    fs::write(&sleep_script, "#!/bin/sh\nsleep 10\n").unwrap();
    fs::set_permissions(&sleep_script, fs::Permissions::from_mode(0o755)).unwrap();
    env::set_var("SHADOWSHIELD_AGENT_BIN", &sleep_script);
    let timeout_res = mgr.ensure_started(None);
    assert!(!timeout_res.ok);
    assert_eq!(
        timeout_res.error_category.as_deref(),
        Some("startup_timeout")
    );
    assert!(!mgr.ownership_summary(None).managed_by_desktop);

    env::remove_var("SHADOWSHIELD_AGENT_BIN");
}

#[test]
fn agent_manager_full_lifecycle_reuse_restart_rotation_and_external_confirm() {
    let _env_guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDirGuard::new("agent-life");
    let agent_bin = find_built_binary("shadowshield-agent");
    env::set_var("SHADOWSHIELD_AGENT_BIN", &agent_bin);

    let paths = IpcPaths::from_runtime_dir(dir.0.join("run"));
    let tray_client = Arc::new(Mutex::new(IpcHealthClient::new(UnixIpcTransport::new(
        paths.clone(),
    ))));
    let mgr = AgentManager::new(paths.clone(), true, tray_client.clone());

    // 1. Start managed agent
    let start1 = mgr.ensure_started(None);
    assert!(start1.ok, "start1 failed: {:?}", start1);
    assert_eq!(start1.state, TrayHealthState::Online);
    assert!(start1.managed_by_desktop);
    assert!(!start1.reused_existing);
    let token1 = fs::read_to_string(&paths.token_path).unwrap();

    // 2. Duplicate ensure_started reuses existing healthy agent cleanly without spawning another
    let start2 = mgr.ensure_started(None);
    assert!(start2.ok);
    assert!(start2.reused_existing);
    assert!(start2.managed_by_desktop);
    assert_eq!(fs::read_to_string(&paths.token_path).unwrap(), token1);

    // 3. Restart rotates auth token cleanly
    let restart = mgr.restart_agent(false, None);
    assert!(restart.ok, "restart failed: {:?}", restart);
    assert_eq!(restart.state, TrayHealthState::Online);
    let token2 = fs::read_to_string(&paths.token_path).unwrap();
    assert_ne!(token1, token2);

    // 4. Graceful shutdown of managed agent
    let stop_managed = mgr.stop_agent(false);
    assert!(stop_managed.ok);
    assert_eq!(stop_managed.state, TrayHealthState::Offline);
    assert!(!mgr.ownership_summary(None).managed_by_desktop);

    // 5. External daemon detection: must reuse cleanly and require confirmation before stopping
    let mut ext = ChildGuard(Some(
        Command::new(&agent_bin)
            .env("SHADOWSHIELD_RUNTIME_DIR", &paths.runtime_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    ));
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if matches!(
            mgr.probe_fresh_health().state,
            TrayHealthState::Online | TrayHealthState::Degraded
        ) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let reused_ext = mgr.ensure_started(None);
    assert!(reused_ext.ok);
    assert!(reused_ext.reused_existing);
    assert!(!reused_ext.managed_by_desktop);

    let denied_stop = mgr.stop_agent(false);
    assert!(!denied_stop.ok);
    assert!(denied_stop.requires_external_confirmation);

    let confirmed_stop = mgr.stop_agent(true);
    assert!(
        confirmed_stop.ok,
        "confirmed external stop failed: {:?}",
        confirmed_stop
    );
    let _ = ext.0.take().unwrap().wait();

    env::remove_var("SHADOWSHIELD_AGENT_BIN");
}

#[test]
fn chrome_nm_validation_vscode_setup_launch_all_and_diagnostics() {
    let _env_guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDirGuard::new("integ");
    let nm_dir = dir.0.join("ChromeNM");
    let chrome_ext_dir = dir.0.join("ChromeExtensions");
    let fake_chrome = dir.0.join("Google Chrome.app");
    fs::create_dir_all(&chrome_ext_dir).unwrap();
    fs::create_dir_all(&fake_chrome).unwrap();

    let nh_bin = find_built_binary("shadowshield-native-host");
    let fake_cli = dir.0.join("fake-code");
    let log_file = dir.0.join("vscode-install.log");
    let fake_vsix = dir.0.join("shadowshield.vsix");
    fs::write(
        &fake_vsix,
        b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0",
    )
    .unwrap();
    fs::write(
        &fake_cli,
        format!(
            "#!/bin/sh\nif [ \"$1\" = \"--list-extensions\" ]; then\n  echo \"shadowshield.shadowshield-vscode\"\n  exit 0\nfi\nif [ \"$1\" = \"--install-extension\" ]; then\n  echo \"$2\" > \"{}\"\n  exit 0\nfi\nexit 0\n",
            log_file.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_cli, fs::Permissions::from_mode(0o755)).unwrap();

    env::set_var("SHADOWSHIELD_CHROME_NM_DIR", &nm_dir);
    env::set_var("SHADOWSHIELD_CHROME_EXTENSIONS_DIR", &chrome_ext_dir);
    env::set_var("SHADOWSHIELD_CHROME_APP", &fake_chrome);
    env::set_var("SHADOWSHIELD_NATIVE_HOST_BIN", &nh_bin);
    env::set_var("SHADOWSHIELD_VSCODE_CLI", &fake_cli);
    env::set_var("SHADOWSHIELD_VSIX_PATH", &fake_vsix);

    // 1. Extension ID validation
    assert!(validate_chrome_extension_id("test-ext-id").is_err());
    assert!(validate_chrome_extension_id("YOUR_ACTUAL_EXTENSION_ID").is_err());
    assert!(validate_chrome_extension_id("abc").is_err());
    assert!(validate_chrome_extension_id("abcdefghijklmnopabcdefghijklmnop").is_ok());

    // Reject installing manifest for invalid ID
    let bad_nm = install_native_messaging_manifest("not_valid_id", None);
    assert!(!bad_nm.ok);

    // Chrome alone must NOT claim extension is installed before manifest/profile exists
    let ch0 = inspect_chrome_setup(None, None);
    assert!(ch0.chrome_installed);
    assert!(!ch0.manifest_installed);
    assert!(!ch0.extension_detected_in_profile);

    // Install NM manifest cleanly
    let valid_ext_id = "abcdefghijklmnopabcdefghijklmnop";
    let ok_nm = install_native_messaging_manifest(valid_ext_id, None);
    assert!(ok_nm.ok, "{:?}", ok_nm);
    let ch1 = inspect_chrome_setup(None, None);
    assert!(ch1.manifest_installed);
    assert!(ch1.manifest_valid);
    assert!(ch1.manifest_matches_bundled_host);
    assert!(!ch1.extension_detected_in_profile);

    // 2. VS Code setup & install
    let vs = inspect_vscode_setup(None, None);
    assert!(vs.vscode_installed);
    assert!(vs.vsix_packaged);
    assert_eq!(vs.extension_installed, Some(true));
    let install_vs = install_vscode_extension(None);
    assert!(install_vs.ok);
    assert_eq!(
        fs::read_to_string(&log_file).unwrap().trim(),
        fake_vsix.to_string_lossy()
    );

    // 3. Launch All skips disabled apps cleanly without silent launch
    let paths = IpcPaths::from_runtime_dir(dir.0.join("run"));
    let agent_bin = find_built_binary("shadowshield-agent");
    env::set_var("SHADOWSHIELD_AGENT_BIN", &agent_bin);
    let tray_client = Arc::new(Mutex::new(IpcHealthClient::new(UnixIpcTransport::new(
        paths.clone(),
    ))));
    let mgr = AgentManager::new(paths.clone(), true, tray_client);

    let settings = DesktopSettings {
        auto_start_agent: true,
        launch_chrome_on_launch_all: false,
        launch_vscode_on_launch_all: false,
        remember_window_size: true,
        launch_at_login: false,
        window_bounds: None,
    };
    let launch_res = launch_all(&mgr, &settings, None, Duration::from_millis(50));
    assert!(launch_res.ok, "{:?}", launch_res);
    assert!(launch_res.agent.ok);
    assert!(launch_res.chrome.skipped);
    assert!(launch_res.vscode.skipped);

    // 4. Diagnostics must never expose raw 64-hex auth token string
    let token_val = fs::read_to_string(&paths.token_path)
        .unwrap()
        .trim()
        .to_string();
    let diag = collect_diagnostics(&paths, &mgr, None);
    let diag_json = serde_json::to_string(&diag).unwrap();
    assert!(diag.auth_token_present);
    assert!(diag.ipc_authenticated);
    assert!(!diag_json.contains(&token_val));

    let _ = mgr.stop_agent(false);

    env::remove_var("SHADOWSHIELD_CHROME_NM_DIR");
    env::remove_var("SHADOWSHIELD_CHROME_EXTENSIONS_DIR");
    env::remove_var("SHADOWSHIELD_CHROME_APP");
    env::remove_var("SHADOWSHIELD_NATIVE_HOST_BIN");
    env::remove_var("SHADOWSHIELD_VSCODE_CLI");
    env::remove_var("SHADOWSHIELD_VSIX_PATH");
    env::remove_var("SHADOWSHIELD_AGENT_BIN");
}

#[test]
fn external_stop_fails_closed_on_unrelated_pid_or_unheld_lock() {
    extern "C" {
        fn flock(fd: std::os::raw::c_int, operation: std::os::raw::c_int) -> std::os::raw::c_int;
    }
    const LOCK_EX: i32 = 2;

    let _env_guard = ENV_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let dir = TempDirGuard::new("ext-pid-safety");
    let paths = IpcPaths::from_runtime_dir(dir.0.join("run"));
    fs::create_dir_all(&paths.runtime_dir).unwrap();
    fs::set_permissions(&paths.runtime_dir, fs::Permissions::from_mode(0o700)).unwrap();

    // Spawn an unrelated process (`/bin/sleep 10`) that must NEVER be signaled.
    let mut unrelated = ChildGuard(Some(
        Command::new("/bin/sleep")
            .arg("10")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep"),
    ));
    let sleep_pid = unrelated.0.as_ref().unwrap().id();

    let lock_path = paths.runtime_dir.join("agent.lock");
    {
        use std::io::Write;
        use std::os::unix::io::AsRawFd;
        let mut lock_file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&lock_path)
            .unwrap();
        let rc = unsafe { flock(lock_file.as_raw_fd(), LOCK_EX) };
        assert_eq!(rc, 0, "flock should succeed in test dir");
        write!(lock_file, "{}", sleep_pid).unwrap();
        lock_file.sync_all().unwrap();

        let tray_client = Arc::new(Mutex::new(IpcHealthClient::new(UnixIpcTransport::new(
            paths.clone(),
        ))));
        let mgr = AgentManager::new(paths.clone(), true, tray_client);

        let res = mgr.stop_agent(true);
        assert!(
            !res.ok,
            "stop_agent(true) must fail closed on non-agent PID"
        );
        assert_eq!(
            res.error_category.as_deref(),
            Some("external_identity_unverified")
        );
        // Unrelated process must still be running untouched.
        assert!(
            unrelated.0.as_mut().unwrap().try_wait().unwrap().is_none(),
            "Unrelated process must NOT have been killed"
        );
    }
}
