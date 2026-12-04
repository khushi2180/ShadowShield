#[cfg(unix)]
mod unix_live_recovery {
    use shadowshield_desktop_lib::ipc::client::{
        IpcHealthClient, IpcPaths, UnixIpcTransport, TRAY_HEALTH_TIMEOUT,
    };
    use shadowshield_desktop_lib::ipc::protocol::{
        ClientAggregateState, TrayHealthState, UNMONITORED_LABEL,
    };
    use shadowshield_desktop_lib::lifecycle::{
        CloseAction, ExitAction, ShowAction, TrayLifecycleState,
    };
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    struct IsolatedAgentGuard {
        runtime_dir: PathBuf,
        child: Option<Child>,
    }

    impl IsolatedAgentGuard {
        fn new() -> Self {
            let runtime_dir = PathBuf::from(format!("/tmp/ss-desktop-m7-{}", std::process::id()));
            let _ = fs::remove_dir_all(&runtime_dir);
            fs::create_dir_all(&runtime_dir).expect("create isolated runtime dir");
            fs::set_permissions(&runtime_dir, fs::Permissions::from_mode(0o700))
                .expect("chmod 0700 isolated runtime dir");
            Self {
                runtime_dir,
                child: None,
            }
        }

        fn start(&mut self, bin_path: &PathBuf) {
            let child = Command::new(bin_path)
                .env("SHADOWSHIELD_RUNTIME_DIR", &self.runtime_dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn shadowshield-agent");
            self.child = Some(child);
        }

        fn crash(&mut self) {
            if let Some(mut c) = self.child.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    impl Drop for IsolatedAgentGuard {
        fn drop(&mut self) {
            self.crash();
            let _ = fs::remove_dir_all(&self.runtime_dir);
        }
    }

    fn resolve_agent_binary() -> PathBuf {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let target_root = manifest_dir.join("..").join("..").join("..").join("target");
        for profile in ["debug", "release"] {
            let candidate = target_root.join(profile).join("shadowshield-agent");
            if candidate.exists() {
                return candidate;
            }
        }
        panic!(
            "Expected built shadowshield-agent under {:?}/{{debug,release}}; run `cargo build --workspace` first",
            target_root
        );
    }

    #[test]
    fn desktop_health_client_recovers_against_real_agent_restart_and_token_rotation() {
        let bin_path = resolve_agent_binary();
        let mut agent = IsolatedAgentGuard::new();
        agent.start(&bin_path);

        let paths = IpcPaths::from_runtime_dir(agent.runtime_dir.clone());
        let mut client = IpcHealthClient::with_timeout_and_backoff(
            UnixIpcTransport::new(paths.clone()),
            TRAY_HEALTH_TIMEOUT,
            Duration::from_millis(50),
            Duration::from_millis(100),
        );

        // Wait up to 5s for daemon readiness -> Online
        let deadline = Instant::now() + Duration::from_secs(5);
        let first_status = loop {
            let status = client.poll_health();
            if status.state == TrayHealthState::Online {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "Desktop client failed to reach Online against real agent: {:?}",
                status
            );
            std::thread::sleep(Duration::from_millis(60));
        };

        assert_eq!(first_status.state, TrayHealthState::Online);
        assert!(client.has_active_session());
        assert_eq!(first_status.browser_protection, "Unknown");
        assert_eq!(first_status.ide_protection, "Unknown");
        let first_cs = first_status.client_status.as_ref().expect("client_status");
        assert_eq!(first_cs.browser.state, ClientAggregateState::Unknown);
        assert_eq!(first_cs.ide.state, ClientAggregateState::Unknown);
        let token_before = fs::read_to_string(&paths.token_path).expect("read initial token");

        // Inject real daemon crash -> Offline (fail closed, session and presence cleared)
        agent.crash();
        let offline_status = client.poll_health();
        assert_eq!(offline_status.state, TrayHealthState::Offline);
        assert!(!client.has_active_session());
        assert!(offline_status.client_status.is_none());
        assert_eq!(offline_status.browser_protection, UNMONITORED_LABEL);
        assert_eq!(offline_status.ide_protection, UNMONITORED_LABEL);

        // Restart real agent -> rotates auth.token, desktop client recovers seamlessly
        std::thread::sleep(Duration::from_millis(80));
        agent.start(&bin_path);

        let recovery_deadline = Instant::now() + Duration::from_secs(5);
        let recovered_status = loop {
            let status = client.poll_health();
            if status.state == TrayHealthState::Online {
                break status;
            }
            assert!(
                Instant::now() < recovery_deadline,
                "Desktop client did not recover after daemon restart: {:?}",
                status
            );
            std::thread::sleep(Duration::from_millis(60));
        };

        let token_after = fs::read_to_string(&paths.token_path).expect("read rotated token");
        assert_ne!(
            token_before, token_after,
            "daemon restart must rotate auth token"
        );
        assert_eq!(recovered_status.state, TrayHealthState::Online);
        assert!(client.has_active_session());

        // Lifecycle window-close/reopen/quit invariants alongside clean IPC shutdown
        let lifecycle = TrayLifecycleState::new(true);
        assert_eq!(lifecycle.on_close_requested(), CloseAction::HideToTray);
        assert_eq!(lifecycle.on_exit_requested(), ExitAction::PreventExit);
        assert_eq!(lifecycle.on_show_status(), ShowAction::ShowAndFocus);
        lifecycle.on_quit_requested();
        client.shutdown();
        assert!(!client.has_active_session());
        assert_eq!(lifecycle.on_exit_requested(), ExitAction::AllowExit);
    }
}
