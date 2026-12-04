use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::ipc::client::{IpcHealthClient, IpcPaths, UnixIpcTransport, TRAY_HEALTH_TIMEOUT};
use crate::ipc::protocol::{SanitizedHealthStatus, TrayHealthState};
use crate::paths::{resolve_sidecar_binary, BinaryResolution};

pub const DEFAULT_STARTUP_TIMEOUT: Duration = Duration::from_secs(6);
pub const DEFAULT_STOP_TIMEOUT: Duration = Duration::from_secs(3);
const POLL_STEP_DELAY: Duration = Duration::from_millis(60);

#[cfg(unix)]
const LOCK_EX: i32 = 2;
#[cfg(unix)]
const LOCK_NB: i32 = 4;
#[cfg(unix)]
const LOCK_UN: i32 = 8;
#[cfg(unix)]
const SIGTERM_NUM: i32 = 15;

#[cfg(unix)]
extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
    fn geteuid() -> u32;
}

/// Sanitized operational outcome returned for Start / Stop / Restart agent commands.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentLifecycleResult {
    pub ok: bool,
    pub state: TrayHealthState,
    pub managed_by_desktop: bool,
    pub reused_existing: bool,
    pub requires_external_confirmation: bool,
    pub error_category: Option<String>,
    pub message: String,
    pub status: Option<SanitizedHealthStatus>,
}

/// Sanitized ownership & last error summary exposed to control center / diagnostics.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentOwnershipSummary {
    pub managed_by_desktop: bool,
    pub managed_pid: Option<u32>,
    pub binary_available: bool,
    pub binary_source: String,
    pub last_error_category: Option<String>,
    pub last_error_message: Option<String>,
}

struct ManagedRuntime {
    child: Option<Child>,
    last_error_category: Option<String>,
    last_error_message: Option<String>,
}

/// Safe lifecycle manager for the local `shadowshield-agent` daemon.
///
/// Guarantees:
/// - Never deletes an active `agent.lock`.
/// - Never runs `sudo` or arbitrary shells.
/// - Never exposes `auth.token` values.
/// - Never terminates externally started processes without verified identity + explicit user confirmation.
pub struct AgentManager {
    paths: IpcPaths,
    pass_custom_runtime_env: bool,
    startup_timeout: Duration,
    stop_timeout: Duration,
    tray_client: Arc<Mutex<IpcHealthClient<UnixIpcTransport>>>,
    op_mutex: Mutex<()>,
    runtime: Mutex<ManagedRuntime>,
}

impl AgentManager {
    pub fn new(
        paths: IpcPaths,
        pass_custom_runtime_env: bool,
        tray_client: Arc<Mutex<IpcHealthClient<UnixIpcTransport>>>,
    ) -> Self {
        Self::with_timeouts(
            paths,
            pass_custom_runtime_env,
            DEFAULT_STARTUP_TIMEOUT,
            DEFAULT_STOP_TIMEOUT,
            tray_client,
        )
    }

    pub fn with_timeouts(
        paths: IpcPaths,
        pass_custom_runtime_env: bool,
        startup_timeout: Duration,
        stop_timeout: Duration,
        tray_client: Arc<Mutex<IpcHealthClient<UnixIpcTransport>>>,
    ) -> Self {
        Self {
            paths,
            pass_custom_runtime_env,
            startup_timeout,
            stop_timeout,
            tray_client,
            op_mutex: Mutex::new(()),
            runtime: Mutex::new(ManagedRuntime {
                child: None,
                last_error_category: None,
                last_error_message: None,
            }),
        }
    }

    /// Resolves bundled or staged `shadowshield-agent` executable cleanly.
    pub fn resolve_binary(&self, resource_dir: Option<&Path>) -> BinaryResolution {
        resolve_sidecar_binary("shadowshield-agent", "SHADOWSHIELD_AGENT_BIN", resource_dir)
    }

    /// Refreshes internal child tracking (reaping exited processes) and returns ownership summary.
    pub fn ownership_summary(&self, resource_dir: Option<&Path>) -> AgentOwnershipSummary {
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        reap_if_exited(&mut rt);
        let bin = self.resolve_binary(resource_dir);
        AgentOwnershipSummary {
            managed_by_desktop: rt.child.is_some(),
            managed_pid: rt.child.as_ref().map(Child::id),
            binary_available: bin.executable,
            binary_source: bin.source.to_string(),
            last_error_category: rt.last_error_category.clone(),
            last_error_message: rt.last_error_message.clone(),
        }
    }

    /// Probes daemon health immediately with fresh token/reconnect state.
    pub fn probe_fresh_health(&self) -> SanitizedHealthStatus {
        let mut probe = IpcHealthClient::with_timeout(
            UnixIpcTransport::new(self.paths.clone()),
            TRAY_HEALTH_TIMEOUT,
        );
        probe.poll_health()
    }

    /// Ensures a single healthy authenticated agent daemon is running; reuses an existing healthy instance cleanly.
    pub fn ensure_started(&self, resource_dir: Option<&Path>) -> AgentLifecycleResult {
        let _op = self.op_mutex.lock().unwrap_or_else(|e| e.into_inner());

        // 1. Check whether a healthy daemon already exists (reused without duplication).
        let existing = self.probe_fresh_health();
        if matches!(
            existing.state,
            TrayHealthState::Online | TrayHealthState::Degraded
        ) {
            self.clear_error();
            self.reset_tray_backoff();
            let owned = self.has_live_managed_child();
            return AgentLifecycleResult {
                ok: true,
                state: existing.state,
                managed_by_desktop: owned,
                reused_existing: true,
                requires_external_confirmation: false,
                error_category: None,
                message: if owned {
                    "ShadowShield agent is already running".to_string()
                } else {
                    "Connected to existing healthy ShadowShield agent".to_string()
                },
                status: Some(existing),
            };
        }

        // If lock file is actively held by a process that is still warming up, wait briefly before declaring failure or spawning.
        if is_lock_actively_held(&self.paths.runtime_dir) {
            let warm_deadline = Instant::now() + Duration::from_millis(800);
            while Instant::now() < warm_deadline {
                thread::sleep(POLL_STEP_DELAY);
                let warm = self.probe_fresh_health();
                if matches!(
                    warm.state,
                    TrayHealthState::Online | TrayHealthState::Degraded
                ) {
                    self.clear_error();
                    self.reset_tray_backoff();
                    let owned = self.has_live_managed_child();
                    return AgentLifecycleResult {
                        ok: true,
                        state: warm.state,
                        managed_by_desktop: owned,
                        reused_existing: true,
                        requires_external_confirmation: false,
                        error_category: None,
                        message: "Connected to active ShadowShield agent".to_string(),
                        status: Some(warm),
                    };
                }
            }
            return self.fail_result(
                "duplicate_lock_busy",
                "Another agent instance holds the runtime lock but is unresponsive",
                None,
            );
        }

        // 2. Validate bundled binary path & executable bit.
        let bin_res = self.resolve_binary(resource_dir);
        let Some(agent_bin) = bin_res.path.as_ref().filter(|_| bin_res.executable) else {
            let (cat, msg) = if bin_res.path.as_ref().is_some_and(|p| p.exists()) {
                (
                    "permission_denied",
                    "Bundled shadowshield-agent executable is not marked executable",
                )
            } else {
                (
                    "agent_binary_missing",
                    "Bundled shadowshield-agent executable was not found in application bundle",
                )
            };
            return self.fail_result(cat, msg, None);
        };

        // 3. Reap any stale dead managed child before spawning.
        {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            reap_if_exited(&mut rt);
        }

        // 4. Spawn directly without invoking a shell or elevating privileges.
        let mut cmd = Command::new(agent_bin);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if self.pass_custom_runtime_env {
            cmd.env("SHADOWSHIELD_RUNTIME_DIR", &self.paths.runtime_dir);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let cat = if e.kind() == io::ErrorKind::PermissionDenied {
                    "permission_denied"
                } else {
                    "spawn_failed"
                };
                return self.fail_result(
                    cat,
                    "Failed to start bundled ShadowShield agent process",
                    None,
                );
            }
        };

        // 5. Wait cleanly until authenticated Hello + Health succeeds or bounded deadline hits.
        let deadline = Instant::now() + self.startup_timeout;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_exit_status)) => {
                    return self.fail_result(
                        "process_exited_early",
                        "ShadowShield agent exited immediately after startup",
                        None,
                    );
                }
                Ok(None) => {}
                Err(_) => {
                    terminate_owned_child(&mut child, Duration::from_millis(300));
                    return self.fail_result(
                        "process_exited_early",
                        "Failed monitoring ShadowShield agent startup state",
                        None,
                    );
                }
            }

            let status = self.probe_fresh_health();
            if matches!(
                status.state,
                TrayHealthState::Online | TrayHealthState::Degraded
            ) {
                {
                    let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
                    rt.child = Some(child);
                    rt.last_error_category = None;
                    rt.last_error_message = None;
                }
                self.reset_tray_backoff();
                return AgentLifecycleResult {
                    ok: true,
                    state: status.state,
                    managed_by_desktop: true,
                    reused_existing: false,
                    requires_external_confirmation: false,
                    error_category: None,
                    message: "ShadowShield agent started and verified via authenticated Health"
                        .to_string(),
                    status: Some(status),
                };
            }

            thread::sleep(POLL_STEP_DELAY);
        }

        // Timeout expired: clean up the child we spawned so we never orphan half-booted processes.
        terminate_owned_child(&mut child, Duration::from_millis(500));
        self.fail_result(
            "startup_timeout",
            "Timed out waiting for ShadowShield agent authenticated Health check",
            None,
        )
    }

    /// Gracefully stops a Desktop-managed daemon, or stops an externally started daemon ONLY after
    /// explicit confirmation (`confirm_external = true`) and strict lock + OS identity verification.
    pub fn stop_agent(&self, confirm_external: bool) -> AgentLifecycleResult {
        let _op = self.op_mutex.lock().unwrap_or_else(|e| e.into_inner());

        let owned_child = {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            reap_if_exited(&mut rt);
            rt.child.take()
        };

        if let Some(mut child) = owned_child {
            let stopped = terminate_owned_child(&mut child, self.stop_timeout);
            self.reset_tray_backoff();
            if stopped {
                self.clear_error();
                let post = self.probe_fresh_health();
                return AgentLifecycleResult {
                    ok: true,
                    state: post.state,
                    managed_by_desktop: false,
                    reused_existing: false,
                    requires_external_confirmation: false,
                    error_category: None,
                    message: "Managed ShadowShield agent stopped gracefully".to_string(),
                    status: Some(post),
                };
            }
            return self.fail_result(
                "stop_timeout",
                "Managed agent did not terminate cleanly before timeout",
                None,
            );
        }

        // No Desktop-owned child: check if an externally started agent is active.
        let health = self.probe_fresh_health();
        let lock_held = is_lock_actively_held(&self.paths.runtime_dir);
        if !matches!(
            health.state,
            TrayHealthState::Online | TrayHealthState::Degraded
        ) && !lock_held
        {
            self.clear_error();
            return AgentLifecycleResult {
                ok: true,
                state: TrayHealthState::Offline,
                managed_by_desktop: false,
                reused_existing: false,
                requires_external_confirmation: false,
                error_category: None,
                message: "ShadowShield agent is already stopped".to_string(),
                status: Some(health),
            };
        }

        if !confirm_external {
            return AgentLifecycleResult {
                ok: false,
                state: health.state,
                managed_by_desktop: false,
                reused_existing: true,
                requires_external_confirmation: true,
                error_category: Some("external_process_requires_confirmation".to_string()),
                message:
                    "ShadowShield agent was started externally. Explicit confirmation is required to stop it."
                        .to_string(),
                status: Some(health),
            };
        }

        // Strict verification before sending SIGTERM to an external process.
        let verified_pid = match read_verified_external_agent_pid(&self.paths.runtime_dir) {
            Ok(pid) => pid,
            Err(reason) => {
                return self.fail_result("external_identity_unverified", reason, Some(health));
            }
        };

        match send_sigterm_and_wait_for_lock_release(
            verified_pid,
            &self.paths.runtime_dir,
            self.stop_timeout,
        ) {
            ExternalStopOutcome::TerminatedCleanly => {}
            ExternalStopOutcome::IdentityLostBeforeSignal(reason) => {
                return self.fail_result("external_identity_unverified", reason, None);
            }
            ExternalStopOutcome::TimedOut => {
                return self.fail_result(
                    "stop_timeout",
                    "Verified external agent did not exit before shutdown timeout",
                    None,
                );
            }
        }

        self.clear_error();
        self.reset_tray_backoff();
        let post = self.probe_fresh_health();
        AgentLifecycleResult {
            ok: true,
            state: post.state,
            managed_by_desktop: false,
            reused_existing: false,
            requires_external_confirmation: false,
            error_category: None,
            message: "External ShadowShield agent stopped cleanly".to_string(),
            status: Some(post),
        }
    }

    /// Gracefully restarts the agent, forcing token rotation via a fresh daemon startup.
    pub fn restart_agent(
        &self,
        confirm_external: bool,
        resource_dir: Option<&Path>,
    ) -> AgentLifecycleResult {
        let stop_res = self.stop_agent(confirm_external);
        if !stop_res.ok {
            return stop_res;
        }

        // Allow brief moment for socket/lock teardown before rebinding fresh instance.
        let lock_deadline = Instant::now() + Duration::from_millis(600);
        while is_lock_actively_held(&self.paths.runtime_dir) && Instant::now() < lock_deadline {
            thread::sleep(Duration::from_millis(30));
        }

        let start_res = self.ensure_started(resource_dir);
        if start_res.ok {
            AgentLifecycleResult {
                message: "ShadowShield agent restarted with fresh IPC token".to_string(),
                ..start_res
            }
        } else {
            start_res
        }
    }

    /// Gracefully stops ONLY a Desktop-owned daemon during Desktop Tray Quit; leaves external daemons untouched.
    pub fn shutdown_managed_on_quit(&self) {
        let owned = {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            reap_if_exited(&mut rt);
            rt.child.take()
        };
        if let Some(mut child) = owned {
            let _ = terminate_owned_child(&mut child, self.stop_timeout);
        }
    }

    fn has_live_managed_child(&self) -> bool {
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        reap_if_exited(&mut rt);
        rt.child.is_some()
    }

    fn clear_error(&self) {
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.last_error_category = None;
        rt.last_error_message = None;
    }

    fn reset_tray_backoff(&self) {
        if let Ok(mut client) = self.tray_client.lock() {
            client.reset_backoff();
        }
    }

    fn fail_result(
        &self,
        category: &'static str,
        message: &str,
        status: Option<SanitizedHealthStatus>,
    ) -> AgentLifecycleResult {
        {
            let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            rt.last_error_category = Some(category.to_string());
            rt.last_error_message = Some(message.to_string());
        }
        AgentLifecycleResult {
            ok: false,
            state: status
                .as_ref()
                .map(|s| s.state)
                .unwrap_or(TrayHealthState::Offline),
            managed_by_desktop: self.has_live_managed_child(),
            reused_existing: false,
            requires_external_confirmation: false,
            error_category: Some(category.to_string()),
            message: message.to_string(),
            status,
        }
    }
}

fn reap_if_exited(rt: &mut ManagedRuntime) {
    if let Some(child) = rt.child.as_mut() {
        if let Ok(Some(_)) = child.try_wait() {
            rt.child = None;
        }
    }
}

fn terminate_owned_child(child: &mut Child, timeout: Duration) -> bool {
    if let Ok(Some(_)) = child.try_wait() {
        return true;
    }

    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        if pid > 1 {
            unsafe {
                kill(pid, SIGTERM_NUM);
            }
        }
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return true;
            }
            thread::sleep(Duration::from_millis(40));
        }
        // Grace period elapsed: terminate ONLY the direct child process we own.
        let _ = child.kill();
        let _ = child.wait();
        false
    }

    #[cfg(not(unix))]
    {
        let _ = timeout;
        let _ = child.kill();
        let _ = child.wait();
        true
    }
}

/// Checks whether `agent.lock` is actively locked by a live daemon WITHOUT unlinking or modifying it.
pub fn is_lock_actively_held(runtime_dir: &Path) -> bool {
    #[cfg(unix)]
    {
        let lock_path = runtime_dir.join("agent.lock");
        if !lock_path.exists() {
            return false;
        }
        let Ok(file) = OpenOptions::new().read(true).open(&lock_path) else {
            return false;
        };
        use std::os::unix::io::AsRawFd;
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc == 0 {
            unsafe {
                flock(file.as_raw_fd(), LOCK_UN);
            }
            false
        } else {
            let err = io::Error::last_os_error();
            err.kind() == io::ErrorKind::WouldBlock || err.raw_os_error() == Some(35)
        }
    }
    #[cfg(not(unix))]
    {
        let _ = runtime_dir;
        false
    }
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExternalStopOutcome {
    TerminatedCleanly,
    IdentityLostBeforeSignal(&'static str),
    TimedOut,
}

#[cfg(unix)]
fn is_expected_agent_executable_name(basename: &str) -> bool {
    matches!(
        basename,
        "shadowshield-agent"
            | "shadowshield-agent-aarch64-apple-darwin"
            | "shadowshield-agent-x86_64-apple-darwin"
            | "shadowshield-agent-x86_64-unknown-linux-gnu"
            | "shadowshield-agent-aarch64-unknown-linux-gnu"
    )
}

#[cfg(unix)]
fn read_verified_external_agent_pid(runtime_dir: &Path) -> Result<u32, &'static str> {
    if !is_lock_actively_held(runtime_dir) {
        return Err("Agent lock file is not actively held");
    }
    let lock_path = runtime_dir.join("agent.lock");
    let content = fs::read_to_string(&lock_path)
        .map_err(|_| "Unable to read PID from agent.lock to verify external process identity")?;
    let pid: u32 = content
        .trim()
        .parse()
        .map_err(|_| "External agent lock does not record a verifiable process PID")?;

    if pid <= 1 || pid == std::process::id() {
        return Err("Refusing unsafe or self-matching PID from agent.lock");
    }

    // Verify UID + executable basename cleanly via fixed `/bin/ps` binary (zero shell invocation).
    let ps_out = Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "uid=,comm="])
        .output()
        .map_err(|_| "Failed verifying external process identity via /bin/ps")?;
    if !ps_out.status.success() {
        return Err("External agent PID no longer active");
    }

    let line = String::from_utf8_lossy(&ps_out.stdout);
    let trimmed = line.trim();
    let mut parts = trimmed.split_whitespace();
    let uid_str = parts
        .next()
        .ok_or("Could not verify owner UID of external agent process")?;
    let comm_rest = parts.collect::<Vec<_>>().join(" ");

    let proc_uid: u32 = uid_str
        .parse()
        .map_err(|_| "Invalid owner UID returned during process verification")?;
    let expected_uid = unsafe { geteuid() };
    if proc_uid != expected_uid {
        return Err("Refusing to signal process owned by a different user");
    }

    let comm_matches = Path::new(comm_rest.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .map(is_expected_agent_executable_name)
        .unwrap_or(false);

    // On Linux `ps -o comm=` truncates to 15 chars (`shadowshield-ag`), so check `/proc/<pid>/exe`.
    #[cfg(target_os = "linux")]
    let verified_exec = comm_matches
        || fs::read_link(format!("/proc/{}/exe", pid))
            .ok()
            .and_then(|p| {
                p.file_name()
                    .and_then(|s| s.to_str())
                    .map(is_expected_agent_executable_name)
            })
            .unwrap_or(false);
    #[cfg(not(target_os = "linux"))]
    let verified_exec = comm_matches;

    if !verified_exec {
        return Err("Lock PID does not correspond to shadowshield-agent executable");
    }

    Ok(pid)
}

#[cfg(not(unix))]
fn read_verified_external_agent_pid(_runtime_dir: &Path) -> Result<u32, &'static str> {
    Err("External process stopping is supported on Unix systems only")
}

#[cfg(unix)]
fn send_sigterm_and_wait_for_lock_release(
    pid: u32,
    runtime_dir: &Path,
    timeout: Duration,
) -> ExternalStopOutcome {
    // Re-verify lock + process identity right before signaling to eliminate PID-reuse TOCTOU races.
    match read_verified_external_agent_pid(runtime_dir) {
        Ok(current_pid) if current_pid == pid => {}
        Ok(_) => {
            return ExternalStopOutcome::IdentityLostBeforeSignal(
                "External agent PID changed before stop signal; aborted for safety",
            );
        }
        Err(reason) => {
            if !is_lock_actively_held(runtime_dir) {
                return ExternalStopOutcome::TerminatedCleanly;
            }
            return ExternalStopOutcome::IdentityLostBeforeSignal(reason);
        }
    }

    let rc = unsafe { kill(pid as i32, SIGTERM_NUM) };
    if rc != 0 {
        return if !is_lock_actively_held(runtime_dir) {
            ExternalStopOutcome::TerminatedCleanly
        } else {
            ExternalStopOutcome::TimedOut
        };
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !is_lock_actively_held(runtime_dir) {
            return ExternalStopOutcome::TerminatedCleanly;
        }
        thread::sleep(Duration::from_millis(50));
    }
    if !is_lock_actively_held(runtime_dir) {
        ExternalStopOutcome::TerminatedCleanly
    } else {
        ExternalStopOutcome::TimedOut
    }
}

#[cfg(not(unix))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExternalStopOutcome {
    TerminatedCleanly,
    IdentityLostBeforeSignal(&'static str),
    TimedOut,
}

#[cfg(not(unix))]
fn send_sigterm_and_wait_for_lock_release(
    _pid: u32,
    _runtime_dir: &Path,
    _timeout: Duration,
) -> ExternalStopOutcome {
    ExternalStopOutcome::IdentityLostBeforeSignal(
        "External process stopping is supported on Unix systems only",
    )
}
