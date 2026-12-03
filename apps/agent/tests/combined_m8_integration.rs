#![cfg(unix)]

use shadowshield_agent::ipc::IpcClient;
use shadowshield_agent::native_messaging::{read_message, write_message};
use shadowshield_protocol::ipc::{
    ClientAggregateState, ClientReadiness, ClientType, HelloResponse, IpcRequest, IpcResponse,
    CAPABILITY_CLIENT_PRESENCE,
};
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

static COUNTER: AtomicU64 = AtomicU64::new(1);

struct CleanDirGuard(PathBuf);

impl CleanDirGuard {
    fn new(name: &str) -> Self {
        let idx = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = PathBuf::from(format!(
            "/tmp/ss-comb-{}-{}-{}",
            name,
            std::process::id(),
            idx
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp runtime dir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        Self(dir)
    }
}

impl Drop for CleanDirGuard {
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

fn wait_for_agent_ready(runtime_dir: &PathBuf, timeout: Duration) -> (PathBuf, String) {
    let sock = runtime_dir.join("agent.sock");
    let tok_path = runtime_dir.join("auth.token");
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if sock.exists() && tok_path.exists() {
            if let Ok(tok) = fs::read_to_string(&tok_path) {
                let trimmed = tok.trim().to_string();
                if trimmed.len() == 64 && IpcClient::connect(&sock).is_ok() {
                    return (sock, trimmed);
                }
            }
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!(
        "Timed out waiting for agent socket + token at {:?}",
        runtime_dir
    );
}

#[test]
fn combined_agent_native_host_ide_and_desktop_presence_flow() {
    let agent_bin = env!("CARGO_BIN_EXE_shadowshield-agent");
    let nh_bin = env!("CARGO_BIN_EXE_shadowshield-native-host");
    let guard = CleanDirGuard::new("m8");

    // 1. Spawn native host BEFORE agent starts: V1 stdio inspection must still succeed offline
    let mut nh = ChildGuard(Some(
        Command::new(nh_bin)
            .env("SHADOWSHIELD_RUNTIME_DIR", &guard.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn shadowshield-native-host"),
    ));

    let mut nh_stdin = nh.0.as_mut().unwrap().stdin.take().unwrap();
    let mut nh_stdout = nh.0.as_mut().unwrap().stdout.take().unwrap();

    write_message(
        &mut nh_stdin,
        &IpcRequest {
            protocol_version: 1,
            request_id: "comb-nh-hello".to_string(),
            msg_type: "Hello".to_string(),
            payload: serde_json::json!({
                "extension_version": "0.1.0",
                "protocol_version": 1
            }),
        },
    )
    .unwrap();
    let nh_hello: IpcResponse = read_message(&mut nh_stdout).unwrap().unwrap();
    assert_eq!(nh_hello.msg_type, "HelloResponse");
    assert_eq!(nh_hello.payload["compatible"], true);

    write_message(
        &mut nh_stdin,
        &IpcRequest {
            protocol_version: 1,
            request_id: "comb-nh-inspect".to_string(),
            msg_type: "Inspect".to_string(),
            payload: serde_json::json!({
                "source": "Chrome",
                "ai_service": "chatgpt",
                "content": "Safe message before daemon startup.",
                "timestamp": 1728691200000u64
            }),
        },
    )
    .unwrap();
    let nh_inspect: IpcResponse = read_message(&mut nh_stdout).unwrap().unwrap();
    assert_eq!(nh_inspect.msg_type, "InspectResponse");
    assert_eq!(nh_inspect.payload["action"], "Allow");

    // 2. Start daemon subprocess and wait for Desktop-style observer handshake
    let mut agent = ChildGuard(Some(
        Command::new(agent_bin)
            .env("SHADOWSHIELD_RUNTIME_DIR", &guard.0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn shadowshield-agent"),
    ));
    let (sock_path, token) = wait_for_agent_ready(&guard.0, Duration::from_secs(5));

    let mut observer = IpcClient::connect(&sock_path).unwrap();
    assert!(observer.authenticate(&token).unwrap());
    let obs_hello = observer.hello("0.1.0", 1).unwrap();
    assert!(obs_hello
        .capabilities
        .as_deref()
        .unwrap_or(&[])
        .contains(&CAPABILITY_CLIENT_PRESENCE.to_string()));

    // Wait for native host to auto-register Browser presence within reconnect backoff
    let deadline = Instant::now() + Duration::from_secs(7);
    let mut browser_connected = false;
    while Instant::now() < deadline {
        if let Ok(st) = observer.get_client_status() {
            if st.browser.state == ClientAggregateState::Connected
                && st.browser.connected_count == 1
            {
                browser_connected = true;
                break;
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    assert!(
        browser_connected,
        "Native host must auto-register browser presence"
    );

    // 3. Register two simulated IDE sessions -> verify aggregation & degraded priority
    let mut ide1 = IpcClient::connect(&sock_path).unwrap();
    assert!(ide1.authenticate(&token).unwrap());
    let _ = ide1.hello("0.1.0", 1).unwrap();
    let reg1 = ide1
        .register_client(ClientType::Ide, "0.1.0", ClientReadiness::Ready)
        .unwrap();

    let mut ide2 = IpcClient::connect(&sock_path).unwrap();
    assert!(ide2.authenticate(&token).unwrap());
    let _ = ide2.hello("0.1.0", 1).unwrap();
    let reg2 = ide2
        .register_client(ClientType::Ide, "0.1.0", ClientReadiness::Degraded)
        .unwrap();

    let combined_st = observer.get_client_status().unwrap();
    assert_eq!(combined_st.browser.state, ClientAggregateState::Connected);
    assert_eq!(combined_st.ide.state, ClientAggregateState::Degraded);
    assert_eq!(combined_st.ide.connected_count, 1);
    assert_eq!(combined_st.ide.degraded_count, 1);

    // 4. Cleanly unregister IDE sessions & close Native Host stdin EOF -> Disconnected
    ide2.unregister_client(&reg2.session_id).unwrap();
    let after_ide2 = observer.get_client_status().unwrap();
    assert_eq!(after_ide2.ide.state, ClientAggregateState::Connected);
    assert_eq!(after_ide2.ide.connected_count, 1);

    ide1.unregister_client(&reg1.session_id).unwrap();
    drop(nh_stdin);
    let _ = nh.0.take().unwrap().wait();

    let after_shutdown = observer.get_client_status().unwrap();
    assert_eq!(after_shutdown.ide.state, ClientAggregateState::Disconnected);
    assert_eq!(
        after_shutdown.browser.state,
        ClientAggregateState::Disconnected
    );

    // 5. Verify daemon crash + restart rotates token and agent.lock holds PID cleanly
    let lock_pid_str = fs::read_to_string(guard.0.join("agent.lock")).unwrap();
    assert_eq!(
        lock_pid_str.trim().parse::<u32>().ok(),
        Some(agent.0.as_ref().unwrap().id())
    );
    drop(observer);
    if let Some(mut old_agent) = agent.0.take() {
        let _ = old_agent.kill();
        let _ = old_agent.wait();
    }

    let _agent2 = ChildGuard(Some(
        Command::new(agent_bin)
            .env("SHADOWSHIELD_RUNTIME_DIR", &guard.0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("restart shadowshield-agent"),
    ));
    let (_, token2) = wait_for_agent_ready(&guard.0, Duration::from_secs(5));
    assert_ne!(token, token2);
}

#[test]
fn hello_response_backward_compatible_without_capabilities_field() {
    let legacy_json = r#"{"agent_version":"0.1.0-dev","protocol_version":1,"compatible":true}"#;
    let parsed: HelloResponse = serde_json::from_str(legacy_json).unwrap();
    assert!(parsed.compatible);
    assert!(parsed.capabilities.is_none());

    let serialized = serde_json::to_value(&parsed).unwrap();
    assert!(serialized.get("capabilities").is_none());
}
