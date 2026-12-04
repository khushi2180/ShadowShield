use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use log::{debug, warn};
use shadowshield_protocol::ipc::{
    ClientReadiness, ClientType, CAPABILITY_CLIENT_PRESENCE, MAX_CLIENT_VERSION_LEN,
};

use crate::ipc::auth;
use crate::ipc::transport::default_runtime_dir;
use crate::ipc::IpcClient;

const NATIVE_HOST_PROTOCOL_VERSION: u32 = 1;
const DEFAULT_EXTENSION_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Configuration for best-effort browser presence reporting from `shadowshield-native-host` to `shadowshield-agent`.
#[derive(Debug, Clone)]
pub struct NativePresenceConfig {
    pub runtime_dir: PathBuf,
    pub reconnect_interval: Duration,
    pub socket_timeout: Duration,
    pub unregister_timeout: Duration,
}

impl Default for NativePresenceConfig {
    fn default() -> Self {
        Self {
            runtime_dir: default_runtime_dir(),
            reconnect_interval: Duration::from_secs(5),
            socket_timeout: Duration::from_secs(2),
            unregister_timeout: Duration::from_millis(400),
        }
    }
}

#[derive(Debug)]
struct PresenceWorkerState {
    activated: bool,
    shutdown: bool,
    extension_version: String,
}

/// Manages a background UDS presence reporting thread for `shadowshield-native-host`.
///
/// Never blocks stdio inspection and never writes to stdout; if `shadowshield-agent`
/// is offline or incompatible, browser inspection over stdio continues unimpeded.
pub struct NativeHostPresenceReporter {
    shared: Arc<(Mutex<PresenceWorkerState>, Condvar)>,
    worker: Option<JoinHandle<()>>,
}

impl NativeHostPresenceReporter {
    /// Spawns the background reporter worker (idle until `activate` is signaled).
    pub fn start(config: NativePresenceConfig) -> Self {
        let shared = Arc::new((
            Mutex::new(PresenceWorkerState {
                activated: false,
                shutdown: false,
                extension_version: DEFAULT_EXTENSION_VERSION.to_string(),
            }),
            Condvar::new(),
        ));
        let shared_worker = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("ss-native-presence".to_string())
            .spawn(move || run_presence_worker(shared_worker, config))
            .ok();

        Self { shared, worker }
    }

    /// Activates presence reporting after valid browser-extension stdio activity.
    pub fn activate(&self, extension_version: Option<&str>) {
        let safe_version = sanitize_version(extension_version);
        let (lock, cvar) = &*self.shared;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.activated = true;
        if let Some(ver) = safe_version {
            guard.extension_version = ver;
        }
        cvar.notify_all();
    }

    /// Signals shutdown and joins the background worker thread within a bounded grace period.
    pub fn shutdown(mut self) {
        {
            let (lock, cvar) = &*self.shared;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutdown = true;
            cvar.notify_all();
        }

        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for NativeHostPresenceReporter {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.shared;
        {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutdown = true;
            cvar.notify_all();
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

fn sanitize_version(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CLIENT_VERSION_LEN {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn run_presence_worker(
    shared: Arc<(Mutex<PresenceWorkerState>, Condvar)>,
    config: NativePresenceConfig,
) {
    let (lock, cvar) = &*shared;

    // Wait until either activated by Chrome stdio traffic or shut down on EOF.
    let client_version = {
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.activated && !guard.shutdown {
            guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        if guard.shutdown {
            return;
        }
        guard.extension_version.clone()
    };

    loop {
        if is_shutdown(lock) {
            return;
        }

        // Refresh latest version in case Hello updated it cleanly.
        let version = {
            let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard.shutdown {
                return;
            }
            if guard.extension_version.is_empty() {
                client_version.clone()
            } else {
                guard.extension_version.clone()
            }
        };

        match connect_and_register(&config, &version) {
            Ok(Some(mut active)) => {
                debug!("Native host registered browser presence session");
                run_heartbeat_loop(&mut active, &config, lock, cvar);
            }
            Ok(None) => {
                // Daemon reachable but lacks client_presence capability; retry slowly in case upgraded.
                debug!("Daemon does not advertise client_presence capability");
            }
            Err(err) => {
                debug!("Daemon unavailable for native-host presence: {}", err);
            }
        }

        if wait_for_shutdown(lock, cvar, config.reconnect_interval) {
            return;
        }
    }
}

struct ActiveSession {
    client: IpcClient,
    session_id: String,
    heartbeat_interval: Duration,
}

fn connect_and_register(
    config: &NativePresenceConfig,
    client_version: &str,
) -> Result<Option<ActiveSession>, String> {
    let socket_path = config.runtime_dir.join("agent.sock");
    let token_path = config.runtime_dir.join("auth.token");

    let token = auth::read_token_file(&token_path).map_err(|e| format!("token read: {}", e))?;
    let mut client =
        IpcClient::connect(&socket_path).map_err(|e| format!("socket connect: {}", e))?;
    client
        .set_timeouts(Some(config.socket_timeout))
        .map_err(|e| format!("set timeout: {}", e))?;

    let authenticated = client
        .authenticate(&token)
        .map_err(|e| format!("authenticate: {:?}", e))?;
    if !authenticated {
        return Err("authentication rejected".to_string());
    }

    let hello = client
        .hello(client_version, NATIVE_HOST_PROTOCOL_VERSION)
        .map_err(|e| format!("hello: {:?}", e))?;
    if !hello.compatible {
        return Err("incompatible protocol".to_string());
    }

    let supports_presence = hello
        .capabilities
        .as_deref()
        .is_some_and(|caps| caps.iter().any(|c| c == CAPABILITY_CLIENT_PRESENCE));
    if !supports_presence {
        return Ok(None);
    }

    let reg = client
        .register_client(ClientType::Browser, client_version, ClientReadiness::Ready)
        .map_err(|e| format!("register_client: {:?}", e))?;

    let interval_secs = reg.heartbeat_interval_secs.max(1);
    Ok(Some(ActiveSession {
        client,
        session_id: reg.session_id,
        heartbeat_interval: Duration::from_secs(interval_secs),
    }))
}

fn run_heartbeat_loop(
    active: &mut ActiveSession,
    config: &NativePresenceConfig,
    lock: &Mutex<PresenceWorkerState>,
    cvar: &Condvar,
) {
    let mut next_hb = Instant::now() + active.heartbeat_interval;

    loop {
        let now = Instant::now();
        if now < next_hb {
            let remaining = next_hb.saturating_duration_since(now);
            if wait_for_shutdown(lock, cvar, remaining) {
                best_effort_unregister(active, config.unregister_timeout);
                return;
            }
            continue;
        }

        if is_shutdown(lock) {
            best_effort_unregister(active, config.unregister_timeout);
            return;
        }

        if let Err(err) = active
            .client
            .client_heartbeat(&active.session_id, ClientReadiness::Ready)
        {
            warn!(
                "Native host browser heartbeat failed; will reconnect: {:?}",
                err
            );
            return;
        }

        next_hb = Instant::now() + active.heartbeat_interval;
    }
}

fn best_effort_unregister(active: &mut ActiveSession, timeout: Duration) {
    let _ = active.client.set_timeouts(Some(timeout));
    let _ = active.client.unregister_client(&active.session_id);
}

fn is_shutdown(lock: &Mutex<PresenceWorkerState>) -> bool {
    lock.lock().unwrap_or_else(|e| e.into_inner()).shutdown
}

fn wait_for_shutdown(
    lock: &Mutex<PresenceWorkerState>,
    cvar: &Condvar,
    duration: Duration,
) -> bool {
    let start = Instant::now();
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    while !guard.shutdown {
        let elapsed = start.elapsed();
        if elapsed >= duration {
            return false;
        }
        let rem = duration.saturating_sub(elapsed);
        let (next_guard, _) = cvar
            .wait_timeout(guard, rem)
            .unwrap_or_else(|e| e.into_inner());
        guard = next_guard;
    }
    true
}
