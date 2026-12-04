use shadowshield_desktop_lib::ipc::client::{
    ConnectError, IpcHealthClient, IpcStream, IpcTransport,
};
use shadowshield_desktop_lib::ipc::framing::{read_message, write_message};
use shadowshield_desktop_lib::ipc::protocol::{
    AuthenticateResponse, ClientAggregateState, ClientGroupStatus, GetClientStatusResponse,
    HealthResponse, HelloResponse, IpcErrorPayload, IpcRequest, IpcResponse, TokenSecret,
    TrayHealthState, CAPABILITY_CLIENT_PRESENCE, PROTOCOL_VERSION, UNMONITORED_LABEL,
};
use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

struct PairStream(UnixStream);

impl Read for PairStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

impl Write for PairStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

impl IpcStream for PairStream {
    fn set_timeout(&mut self, timeout: Duration) -> io::Result<()> {
        self.0.set_read_timeout(Some(timeout))?;
        self.0.set_write_timeout(Some(timeout))?;
        Ok(())
    }
}

struct MockPresenceTransport {
    server_handler: Arc<Mutex<Option<UnixStream>>>,
}

impl IpcTransport for MockPresenceTransport {
    fn read_token(&self) -> Result<TokenSecret, ConnectError> {
        Ok(TokenSecret::new("0".repeat(64)))
    }

    fn connect(&self, _timeout: Duration) -> Result<Box<dyn IpcStream>, ConnectError> {
        let mut guard = self.server_handler.lock().unwrap();
        let stream = guard.take().ok_or(ConnectError::SocketUnavailable)?;
        Ok(Box::new(PairStream(stream)))
    }
}

#[test]
fn desktop_queries_live_client_presence_and_clears_when_offline() {
    let (client_stream, mut server_stream) = UnixStream::pair().unwrap();
    let shared_stream = Arc::new(Mutex::new(Some(client_stream)));

    let server_thread = thread::spawn(move || {
        // 1. Authenticate
        let auth_req: IpcRequest = read_message(&mut server_stream).unwrap();
        assert_eq!(auth_req.msg_type, "Authenticate");
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: auth_req.request_id,
                msg_type: "AuthenticateResponse".to_string(),
                payload: serde_json::to_value(AuthenticateResponse {
                    authenticated: true,
                })
                .unwrap(),
            },
        )
        .unwrap();

        // 2. Hello advertising client_presence capability
        let hello_req: IpcRequest = read_message(&mut server_stream).unwrap();
        assert_eq!(hello_req.msg_type, "Hello");
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: hello_req.request_id,
                msg_type: "HelloResponse".to_string(),
                payload: serde_json::to_value(HelloResponse {
                    agent_version: "0.1.0-m8".to_string(),
                    protocol_version: PROTOCOL_VERSION,
                    compatible: true,
                    capabilities: Some(vec![CAPABILITY_CLIENT_PRESENCE.to_string()]),
                })
                .unwrap(),
            },
        )
        .unwrap();

        // 3. Health poll #1 + GetClientStatus (#1) -> Browser Connected(1), IDE Degraded(1)
        let health1: IpcRequest = read_message(&mut server_stream).unwrap();
        assert_eq!(health1.msg_type, "Health");
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: health1.request_id,
                msg_type: "HealthResponse".to_string(),
                payload: serde_json::to_value(HealthResponse {
                    agent_running: true,
                    inspection_engine_available: true,
                    protocol_version: PROTOCOL_VERSION,
                })
                .unwrap(),
            },
        )
        .unwrap();

        let status1: IpcRequest = read_message(&mut server_stream).unwrap();
        assert_eq!(status1.msg_type, "GetClientStatus");
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: status1.request_id,
                msg_type: "GetClientStatusResponse".to_string(),
                payload: serde_json::to_value(GetClientStatusResponse {
                    browser: ClientGroupStatus {
                        state: ClientAggregateState::Connected,
                        connected_count: 1,
                        degraded_count: 0,
                        stale_count: 0,
                        disconnected_count: 0,
                        latest_heartbeat_age_ms: Some(350),
                        reason: "1 active instance".to_string(),
                    },
                    ide: ClientGroupStatus {
                        state: ClientAggregateState::Degraded,
                        connected_count: 1,
                        degraded_count: 1,
                        stale_count: 0,
                        disconnected_count: 0,
                        latest_heartbeat_age_ms: Some(500),
                        reason: "1 connected, 1 degraded".to_string(),
                    },
                    heartbeat_interval_secs: 15,
                    stale_threshold_secs: 45,
                })
                .unwrap(),
            },
        )
        .unwrap();

        // Next poll hits dropped stream -> simulates daemon stopping
        drop(server_stream);
    });

    let mut client = IpcHealthClient::new(MockPresenceTransport {
        server_handler: shared_stream,
    });

    let t0 = Instant::now();
    let res1 = client.poll_health_at(t0);
    assert_eq!(res1.state, TrayHealthState::Online);
    assert_eq!(res1.browser_protection, "Connected (1)");
    assert_eq!(res1.ide_protection, "Degraded (1 degraded, 1 ok)");
    let cs = res1.client_status.expect("client_status populated");
    assert_eq!(cs.browser.state, ClientAggregateState::Connected);
    assert_eq!(cs.ide.state, ClientAggregateState::Degraded);

    // Poll after server drops -> must go Offline and NEVER retain stale client_status!
    let res2 = client.poll_health_at(t0 + Duration::from_secs(6));
    assert_eq!(res2.state, TrayHealthState::Offline);
    assert!(res2.client_status.is_none());
    assert_eq!(res2.browser_protection, UNMONITORED_LABEL);
    assert_eq!(res2.ide_protection, UNMONITORED_LABEL);

    server_thread.join().unwrap();
}

#[test]
fn desktop_handles_legacy_agent_without_client_presence_cleanly() {
    let (client_stream, mut server_stream) = UnixStream::pair().unwrap();
    let shared_stream = Arc::new(Mutex::new(Some(client_stream)));

    let server_thread = thread::spawn(move || {
        let auth_req: IpcRequest = read_message(&mut server_stream).unwrap();
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: auth_req.request_id,
                msg_type: "AuthenticateResponse".to_string(),
                payload: serde_json::to_value(AuthenticateResponse {
                    authenticated: true,
                })
                .unwrap(),
            },
        )
        .unwrap();

        // Advertise capability erroneously or omit -> respond with invalid_request on GetClientStatus
        let hello_req: IpcRequest = read_message(&mut server_stream).unwrap();
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: hello_req.request_id,
                msg_type: "HelloResponse".to_string(),
                payload: serde_json::to_value(HelloResponse {
                    agent_version: "0.1.0-legacy".to_string(),
                    protocol_version: PROTOCOL_VERSION,
                    compatible: true,
                    capabilities: Some(vec![CAPABILITY_CLIENT_PRESENCE.to_string()]),
                })
                .unwrap(),
            },
        )
        .unwrap();

        let health_req: IpcRequest = read_message(&mut server_stream).unwrap();
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: health_req.request_id,
                msg_type: "HealthResponse".to_string(),
                payload: serde_json::to_value(HealthResponse {
                    agent_running: true,
                    inspection_engine_available: true,
                    protocol_version: PROTOCOL_VERSION,
                })
                .unwrap(),
            },
        )
        .unwrap();

        let status_req: IpcRequest = read_message(&mut server_stream).unwrap();
        assert_eq!(status_req.msg_type, "GetClientStatus");
        write_message(
            &mut server_stream,
            &IpcResponse {
                protocol_version: PROTOCOL_VERSION,
                request_id: status_req.request_id,
                msg_type: "Error".to_string(),
                payload: serde_json::to_value(IpcErrorPayload {
                    code: "invalid_request".to_string(),
                    message: "Unknown message type: GetClientStatus".to_string(),
                })
                .unwrap(),
            },
        )
        .unwrap();
    });

    let mut client = IpcHealthClient::new(MockPresenceTransport {
        server_handler: shared_stream,
    });
    let res = client.poll_health_at(Instant::now());
    assert_eq!(res.state, TrayHealthState::Online);
    assert!(res.client_status.is_none());
    assert_eq!(res.browser_protection, UNMONITORED_LABEL);
    assert_eq!(res.ide_protection, UNMONITORED_LABEL);

    server_thread.join().unwrap();
}
