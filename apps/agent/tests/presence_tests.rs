use shadowshield_agent::ipc::presence::{ClientRegistry, PresenceConfig, PresenceError};
use shadowshield_agent::ipc::{IpcClient, IpcServer, IpcServerConfig};
use shadowshield_protocol::ipc::{
    ClientAggregateState, ClientHeartbeatRequest, ClientReadiness, ClientType, IpcRequest,
    RegisterClientRequest, UnregisterClientRequest, CAPABILITY_CLIENT_PRESENCE,
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

struct RuntimeDirGuard {
    path: PathBuf,
}

impl RuntimeDirGuard {
    fn new(prefix: &str) -> Self {
        let idx = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = PathBuf::from(format!(
            "/tmp/ss-pres-{}-{}-{}",
            prefix,
            std::process::id(),
            idx
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp runtime dir");
        Self { path }
    }
}

impl Drop for RuntimeDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn fast_presence_config() -> PresenceConfig {
    PresenceConfig {
        heartbeat_interval_secs: 1,
        stale_threshold: Duration::from_secs(2),
        expired_cleanup: Duration::from_secs(6),
        min_heartbeat_interval: Duration::from_secs(1),
        max_sessions: 64,
        max_sessions_per_connection: 8,
    }
}

#[test]
fn unit_registry_lifecycle_and_monotonic_transitions() {
    let reg = ClientRegistry::new(PresenceConfig::default());
    let t0 = Instant::now();

    let initial = reg.status_at(t0);
    assert_eq!(initial.browser.state, ClientAggregateState::Unknown);
    assert_eq!(initial.ide.state, ClientAggregateState::Unknown);
    assert_eq!(initial.ide.latest_heartbeat_age_ms, None);

    let reg_resp = reg
        .register_client_at(
            1,
            RegisterClientRequest {
                client_type: ClientType::Ide,
                client_version: "0.1.0".to_string(),
                readiness: ClientReadiness::Initializing,
            },
            t0,
        )
        .expect("register ide");
    assert!(!reg_resp.session_id.is_empty());
    assert_eq!(reg_resp.heartbeat_interval_secs, 15);
    assert_eq!(reg_resp.stale_threshold_secs, 45);

    // Initializing counts as Degraded until Ready arrives
    let s1 = reg.status_at(t0);
    assert_eq!(s1.ide.state, ClientAggregateState::Degraded);
    assert_eq!(s1.ide.degraded_count, 1);

    // Immediate transition Initializing -> Ready succeeds cleanly
    reg.heartbeat_at(
        1,
        ClientHeartbeatRequest {
            session_id: reg_resp.session_id.clone(),
            readiness: ClientReadiness::Ready,
        },
        t0 + Duration::from_millis(50),
    )
    .expect("ready heartbeat");

    let s2 = reg.status_at(t0 + Duration::from_millis(200));
    assert_eq!(s2.ide.state, ClientAggregateState::Connected);
    assert_eq!(s2.ide.connected_count, 1);
    assert_eq!(s2.ide.latest_heartbeat_age_ms, Some(150));

    // Monotonic expiry into Stale at stale_threshold (45s)
    let s3 = reg.status_at(t0 + Duration::from_secs(46));
    assert_eq!(s3.ide.state, ClientAggregateState::Stale);
    assert_eq!(s3.ide.stale_count, 1);
    assert_eq!(s3.ide.connected_count, 0);

    // Monotonic purge after expired_cleanup (120s) returns cleanly to Unknown
    let s4 = reg.status_at(t0 + Duration::from_secs(121));
    assert_eq!(s4.ide.state, ClientAggregateState::Unknown);
    assert_eq!(s4.ide.stale_count, 0);
}

#[test]
fn unit_registry_explicit_disconnect_vs_multi_instance_aggregation() {
    let reg = ClientRegistry::new(PresenceConfig::default());
    let t0 = Instant::now();

    let ide1 = reg
        .register_client_at(
            10,
            RegisterClientRequest {
                client_type: ClientType::Ide,
                client_version: "0.1.0".to_string(),
                readiness: ClientReadiness::Ready,
            },
            t0,
        )
        .unwrap();
    let ide2 = reg
        .register_client_at(
            11,
            RegisterClientRequest {
                client_type: ClientType::Ide,
                client_version: "0.1.0".to_string(),
                readiness: ClientReadiness::Ready,
            },
            t0,
        )
        .unwrap();
    assert_ne!(ide1.session_id, ide2.session_id);

    // Both healthy -> Connected (2)
    let both = reg.status_at(t0);
    assert_eq!(both.ide.state, ClientAggregateState::Connected);
    assert_eq!(both.ide.connected_count, 2);

    // One degrades -> aggregate is Degraded (never masked by healthy sibling)
    reg.heartbeat_at(
        11,
        ClientHeartbeatRequest {
            session_id: ide2.session_id.clone(),
            readiness: ClientReadiness::Degraded,
        },
        t0 + Duration::from_secs(2),
    )
    .unwrap();
    let mixed_deg = reg.status_at(t0 + Duration::from_secs(2));
    assert_eq!(mixed_deg.ide.state, ClientAggregateState::Degraded);
    assert_eq!(mixed_deg.ide.connected_count, 1);
    assert_eq!(mixed_deg.ide.degraded_count, 1);

    // Unregister degraded instance -> remaining healthy instance restores Connected
    reg.unregister_client_at(
        11,
        UnregisterClientRequest {
            session_id: ide2.session_id.clone(),
        },
        t0 + Duration::from_secs(3),
    )
    .unwrap();
    let one_conn_one_disc = reg.status_at(t0 + Duration::from_secs(3));
    assert_eq!(one_conn_one_disc.ide.state, ClientAggregateState::Connected);
    assert_eq!(one_conn_one_disc.ide.connected_count, 1);
    assert_eq!(one_conn_one_disc.ide.disconnected_count, 1);

    // Unregister last healthy instance -> immediately Disconnected
    reg.unregister_client_at(
        10,
        UnregisterClientRequest {
            session_id: ide1.session_id.clone(),
        },
        t0 + Duration::from_secs(4),
    )
    .unwrap();
    let all_disc = reg.status_at(t0 + Duration::from_secs(4));
    assert_eq!(all_disc.ide.state, ClientAggregateState::Disconnected);
    assert_eq!(all_disc.ide.disconnected_count, 2);
    assert_eq!(all_disc.ide.latest_heartbeat_age_ms, None);
}

#[test]
fn unit_registry_security_validation_ownership_rate_limit_and_capacity() {
    let reg = ClientRegistry::new(PresenceConfig::default());
    let t0 = Instant::now();

    // 1. Oversized / invalid client_version rejected
    assert_eq!(
        reg.register_client_at(
            1,
            RegisterClientRequest {
                client_type: ClientType::Browser,
                client_version: "/Users/krish/bad".to_string(),
                readiness: ClientReadiness::Ready,
            },
            t0,
        ),
        Err(PresenceError::InvalidVersion)
    );
    assert_eq!(
        reg.register_client_at(
            1,
            RegisterClientRequest {
                client_type: ClientType::Browser,
                client_version: "1".repeat(65),
                readiness: ClientReadiness::Ready,
            },
            t0,
        ),
        Err(PresenceError::InvalidVersion)
    );

    // 2. Spoofed / invalid session_id rejected
    assert_eq!(
        reg.heartbeat_at(
            1,
            ClientHeartbeatRequest {
                session_id: "../bad".to_string(),
                readiness: ClientReadiness::Ready,
            },
            t0,
        ),
        Err(PresenceError::InvalidSessionId)
    );
    assert_eq!(
        reg.heartbeat_at(
            1,
            ClientHeartbeatRequest {
                session_id: "0123456789abcdef".to_string(),
                readiness: ClientReadiness::Ready,
            },
            t0,
        ),
        Err(PresenceError::UnknownOrExpiredSession)
    );

    // 3. Valid registration on conn 1, cross-connection spoof from conn 2 rejected
    let br = reg
        .register_client_at(
            1,
            RegisterClientRequest {
                client_type: ClientType::Browser,
                client_version: "0.1.0".to_string(),
                readiness: ClientReadiness::Ready,
            },
            t0,
        )
        .unwrap();

    assert_eq!(
        reg.heartbeat_at(
            2,
            ClientHeartbeatRequest {
                session_id: br.session_id.clone(),
                readiness: ClientReadiness::Ready,
            },
            t0 + Duration::from_secs(2),
        ),
        Err(PresenceError::UnauthorizedSession)
    );
    assert_eq!(
        reg.unregister_client_at(
            2,
            UnregisterClientRequest {
                session_id: br.session_id.clone(),
            },
            t0 + Duration::from_secs(2),
        ),
        Err(PresenceError::UnauthorizedSession)
    );

    // 4. Rate limit on rapid same-state heartbeats
    assert_eq!(
        reg.heartbeat_at(
            1,
            ClientHeartbeatRequest {
                session_id: br.session_id.clone(),
                readiness: ClientReadiness::Ready,
            },
            t0 + Duration::from_millis(100),
        ),
        Err(PresenceError::RateLimited)
    );

    // 5. Unregister replay & post-unregister heartbeat rejected
    reg.unregister_client_at(
        1,
        UnregisterClientRequest {
            session_id: br.session_id.clone(),
        },
        t0 + Duration::from_secs(3),
    )
    .unwrap();
    assert_eq!(
        reg.unregister_client_at(
            1,
            UnregisterClientRequest {
                session_id: br.session_id.clone(),
            },
            t0 + Duration::from_secs(4),
        ),
        Err(PresenceError::AlreadyUnregistered)
    );
    assert_eq!(
        reg.heartbeat_at(
            1,
            ClientHeartbeatRequest {
                session_id: br.session_id.clone(),
                readiness: ClientReadiness::Ready,
            },
            t0 + Duration::from_secs(4),
        ),
        Err(PresenceError::AlreadyUnregistered)
    );

    // 6. Per-connection and global capacity enforced cleanly
    for conn in 100..110u64 {
        for slot in 0..8 {
            let res = reg.register_client_at(
                conn,
                RegisterClientRequest {
                    client_type: ClientType::Ide,
                    client_version: "0.1.0".to_string(),
                    readiness: ClientReadiness::Ready,
                },
                t0,
            );
            let active_so_far = ((conn - 100) * 8 + slot) as usize;
            if active_so_far < 64 {
                assert!(res.is_ok(), "slot {} should fit", active_so_far);
            } else {
                assert_eq!(res, Err(PresenceError::CapacityExceeded));
            }
        }
        if (conn - 100) * 8 < 64 {
            // 9th session on same connection fails per-connection cap (8)
            assert_eq!(
                reg.register_client_at(
                    conn,
                    RegisterClientRequest {
                        client_type: ClientType::Ide,
                        client_version: "0.1.0".to_string(),
                        readiness: ClientReadiness::Ready,
                    },
                    t0,
                ),
                Err(PresenceError::CapacityExceeded)
            );
        }
    }
}

#[test]
fn unit_registry_concurrent_hammer_safe() {
    let reg = Arc::new(ClientRegistry::new(PresenceConfig::default()));
    let mut handles = Vec::new();
    for conn in 1..=16u64 {
        let reg_clone = Arc::clone(&reg);
        handles.push(thread::spawn(move || {
            let t0 = Instant::now();
            let r = reg_clone
                .register_client_at(
                    conn,
                    RegisterClientRequest {
                        client_type: if conn % 2 == 0 {
                            ClientType::Browser
                        } else {
                            ClientType::Ide
                        },
                        client_version: "0.1.0".to_string(),
                        readiness: ClientReadiness::Ready,
                    },
                    t0,
                )
                .unwrap();
            let _ = reg_clone.heartbeat_at(
                conn,
                ClientHeartbeatRequest {
                    session_id: r.session_id.clone(),
                    readiness: ClientReadiness::Ready,
                },
                t0 + Duration::from_secs(2),
            );
            let _ = reg_clone.status_at(t0 + Duration::from_secs(2));
            reg_clone
                .unregister_client_at(
                    conn,
                    UnregisterClientRequest {
                        session_id: r.session_id,
                    },
                    t0 + Duration::from_secs(3),
                )
                .unwrap();
        }));
    }
    for h in handles {
        h.join().expect("thread finished");
    }
    let final_status = reg.status();
    assert_eq!(
        final_status.browser.state,
        ClientAggregateState::Disconnected
    );
    assert_eq!(final_status.ide.state, ClientAggregateState::Disconnected);
}

#[test]
fn integration_ipc_server_presence_auth_impersonation_and_lifecycle() {
    let guard = RuntimeDirGuard::new("ipc");
    let config = IpcServerConfig {
        runtime_dir: guard.path.clone(),
        max_clients: 16,
        handshake_timeout: Duration::from_secs(2),
        idle_timeout: Duration::from_secs(30),
        frame_timeout: Duration::from_secs(2),
        shutdown_grace_period: Duration::from_secs(1),
    };

    let server = IpcServer::with_inspector_and_presence_config(
        config,
        Arc::new(shadowshield_core::Inspector::new()),
        fast_presence_config(),
    )
    .expect("start server");
    let sock_path = server.socket_path();
    let token = server.token().to_string();
    let shutdown = server.shutdown_handle();
    let server_handle = thread::spawn(move || server.run());

    // 1. Pre-auth RegisterClient MUST fail with unauthorized
    let mut pre_auth = IpcClient::connect(&sock_path).unwrap();
    pre_auth
        .send_request(&IpcRequest {
            protocol_version: 1,
            request_id: "preauth-reg".to_string(),
            msg_type: "RegisterClient".to_string(),
            payload: serde_json::json!({
                "client_type": "ide",
                "client_version": "0.1.0",
                "readiness": "ready"
            }),
        })
        .unwrap();
    let pre_auth_resp = pre_auth.read_response().unwrap();
    assert_eq!(pre_auth_resp.msg_type, "Error");
    assert_eq!(pre_auth_resp.payload["code"], "unauthorized");

    // 2. Authenticate + Hello checks capabilities + operational presence lifecycle
    let mut client1 = IpcClient::connect(&sock_path).unwrap();
    assert!(client1.authenticate(&token).unwrap());
    let hello = client1.hello("0.1.0", 1).unwrap();
    assert!(hello.compatible);
    assert!(hello
        .capabilities
        .as_deref()
        .unwrap_or(&[])
        .contains(&CAPABILITY_CLIENT_PRESENCE.to_string()));

    // Health remains strictly 3 fields!
    let health = client1.health().unwrap();
    assert!(health.agent_running);

    let reg = client1
        .register_client(ClientType::Ide, "0.1.0", ClientReadiness::Ready)
        .expect("register ide");

    let mut observer = IpcClient::connect(&sock_path).unwrap();
    assert!(observer.authenticate(&token).unwrap());
    let _ = observer.hello("0.1.0", 1).unwrap();

    let st1 = observer.get_client_status().unwrap();
    assert_eq!(st1.ide.state, ClientAggregateState::Connected);
    assert_eq!(st1.ide.connected_count, 1);

    // 3. Cross-connection impersonation over real UDS rejected with unauthorized
    observer
        .send_request(&IpcRequest {
            protocol_version: 1,
            request_id: "hijack-hb".to_string(),
            msg_type: "ClientHeartbeat".to_string(),
            payload: serde_json::json!({
                "session_id": reg.session_id,
                "readiness": "degraded"
            }),
        })
        .unwrap();
    let hijack_resp = observer.read_response().unwrap();
    assert_eq!(hijack_resp.msg_type, "Error");
    assert_eq!(hijack_resp.payload["code"], "unauthorized");

    // 4. Abruptly drop client1 WITHOUT unregister -> becomes Stale after stale_threshold (2s)
    drop(client1);
    thread::sleep(Duration::from_millis(2200));
    let st2 = observer.get_client_status().unwrap();
    assert_eq!(st2.ide.state, ClientAggregateState::Stale);
    assert_eq!(st2.ide.stale_count, 1);

    shutdown.shutdown();
    server_handle.join().unwrap();
}

#[test]
fn integration_native_host_offline_daemon_continues_inspection() {
    let guard = RuntimeDirGuard::new("nh-offline");
    let config = shadowshield_agent::native_presence::NativePresenceConfig {
        runtime_dir: guard.path.clone(),
        reconnect_interval: Duration::from_millis(100),
        socket_timeout: Duration::from_millis(100),
        unregister_timeout: Duration::from_millis(100),
    };

    let (host_in_read, mut host_in_write) = std::os::unix::net::UnixStream::pair().unwrap();
    let (mut host_out_read, host_out_write) = std::os::unix::net::UnixStream::pair().unwrap();

    let worker = thread::spawn(move || {
        shadowshield_agent::protocol_handler::run_host_mode_with_io(
            host_in_read,
            host_out_write,
            config,
        );
    });

    let hello_req = IpcRequest {
        protocol_version: 1,
        request_id: "nh-hello-1".to_string(),
        msg_type: "Hello".to_string(),
        payload: serde_json::json!({
            "extension_version": "0.1.0",
            "protocol_version": 1
        }),
    };
    shadowshield_agent::native_messaging::write_message(&mut host_in_write, &hello_req).unwrap();
    let hello_resp: shadowshield_protocol::ipc::IpcResponse =
        shadowshield_agent::native_messaging::read_message(&mut host_out_read)
            .unwrap()
            .unwrap();
    assert_eq!(hello_resp.msg_type, "HelloResponse");
    assert_eq!(hello_resp.payload["compatible"], true);

    let inspect_req = IpcRequest {
        protocol_version: 1,
        request_id: "nh-inspect-1".to_string(),
        msg_type: "Inspect".to_string(),
        payload: serde_json::json!({
            "source": "Chrome",
            "ai_service": "chatgpt",
            "content": "Safe message without sensitive content.",
            "timestamp": 1728691200000u64
        }),
    };
    shadowshield_agent::native_messaging::write_message(&mut host_in_write, &inspect_req).unwrap();
    let inspect_resp: shadowshield_protocol::ipc::IpcResponse =
        shadowshield_agent::native_messaging::read_message(&mut host_out_read)
            .unwrap()
            .unwrap();
    assert_eq!(inspect_resp.msg_type, "InspectResponse");
    assert_eq!(inspect_resp.payload["action"], "Allow");

    drop(host_in_write);
    worker.join().unwrap();
}

#[test]
fn integration_native_host_registers_and_unregisters_with_daemon() {
    let guard = RuntimeDirGuard::new("nh-live");
    let server = IpcServer::with_inspector_and_presence_config(
        IpcServerConfig {
            runtime_dir: guard.path.clone(),
            max_clients: 16,
            handshake_timeout: Duration::from_secs(2),
            idle_timeout: Duration::from_secs(30),
            frame_timeout: Duration::from_secs(2),
            shutdown_grace_period: Duration::from_secs(1),
        },
        Arc::new(shadowshield_core::Inspector::new()),
        fast_presence_config(),
    )
    .expect("start server");
    let sock_path = server.socket_path();
    let token = server.token().to_string();
    let shutdown = server.shutdown_handle();
    let registry = server.presence_registry();
    let server_handle = thread::spawn(move || server.run());

    let nh_config = shadowshield_agent::native_presence::NativePresenceConfig {
        runtime_dir: guard.path.clone(),
        reconnect_interval: Duration::from_millis(100),
        socket_timeout: Duration::from_secs(1),
        unregister_timeout: Duration::from_millis(300),
    };

    let (host_in_read, mut host_in_write) = std::os::unix::net::UnixStream::pair().unwrap();
    let (mut host_out_read, host_out_write) = std::os::unix::net::UnixStream::pair().unwrap();
    let nh_thread = thread::spawn(move || {
        shadowshield_agent::protocol_handler::run_host_mode_with_io(
            host_in_read,
            host_out_write,
            nh_config,
        );
    });

    // Incompatible Hello MUST NOT register Browser presence
    let bad_hello = IpcRequest {
        protocol_version: 99,
        request_id: "nh-bad".to_string(),
        msg_type: "Hello".to_string(),
        payload: serde_json::json!({ "extension_version": "0.1.0", "protocol_version": 99 }),
    };
    shadowshield_agent::native_messaging::write_message(&mut host_in_write, &bad_hello).unwrap();
    let bad_resp: shadowshield_protocol::ipc::IpcResponse =
        shadowshield_agent::native_messaging::read_message(&mut host_out_read)
            .unwrap()
            .unwrap();
    assert_eq!(bad_resp.msg_type, "Error");
    thread::sleep(Duration::from_millis(150));
    assert_eq!(
        registry.status().browser.state,
        ClientAggregateState::Unknown
    );

    // Valid compatible Hello registers Browser -> Connected cleanly on daemon
    let good_hello = IpcRequest {
        protocol_version: 1,
        request_id: "nh-good".to_string(),
        msg_type: "Hello".to_string(),
        payload: serde_json::json!({ "extension_version": "0.1.0", "protocol_version": 1 }),
    };
    shadowshield_agent::native_messaging::write_message(&mut host_in_write, &good_hello).unwrap();
    let good_resp: shadowshield_protocol::ipc::IpcResponse =
        shadowshield_agent::native_messaging::read_message(&mut host_out_read)
            .unwrap()
            .unwrap();
    assert_eq!(good_resp.msg_type, "HelloResponse");

    // Wait briefly for background reporter thread to finish UDS handshake + RegisterClient
    let mut observed_connected = false;
    for _ in 0..20 {
        if registry.status().browser.state == ClientAggregateState::Connected {
            observed_connected = true;
            break;
        }
        thread::sleep(Duration::from_millis(50));
    }
    assert!(
        observed_connected,
        "expected browser to register as Connected"
    );

    // Query via observer UDS client
    let mut observer = IpcClient::connect(&sock_path).unwrap();
    assert!(observer.authenticate(&token).unwrap());
    let _ = observer.hello("0.1.0", 1).unwrap();
    let st = observer.get_client_status().unwrap();
    assert_eq!(st.browser.state, ClientAggregateState::Connected);
    assert_eq!(st.browser.connected_count, 1);

    // Clean Chrome disconnect (stdin EOF) triggers graceful UnregisterClient -> Disconnected
    drop(host_in_write);
    nh_thread.join().unwrap();

    let st_after = observer.get_client_status().unwrap();
    assert_eq!(st_after.browser.state, ClientAggregateState::Disconnected);
    assert_eq!(st_after.browser.disconnected_count, 1);

    shutdown.shutdown();
    server_handle.join().unwrap();
}
