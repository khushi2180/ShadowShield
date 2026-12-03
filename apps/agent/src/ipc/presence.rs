use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use shadowshield_protocol::ipc::{
    ClientAggregateState, ClientGroupStatus, ClientHeartbeatRequest, ClientHeartbeatResponse,
    ClientReadiness, ClientType, GetClientStatusResponse, RegisterClientRequest,
    RegisterClientResponse, UnregisterClientRequest, UnregisterClientResponse,
    CLIENT_EXPIRED_CLEANUP_SECS, CLIENT_HEARTBEAT_INTERVAL_SECS, CLIENT_STALE_THRESHOLD_SECS,
    MAX_CLIENT_VERSION_LEN, MAX_SESSION_ID_LEN,
};

use super::auth;

/// Maximum concurrent active (and retained disconnected) sessions allowed in memory.
pub const MAX_REGISTERED_SESSIONS: usize = 64;
/// Maximum active sessions permitted per single UDS connection.
pub const MAX_SESSIONS_PER_CONNECTION: usize = 8;
/// Default minimum interval between same-state heartbeats for a session.
pub const MIN_HEARTBEAT_INTERVAL_SECS: u64 = 1;

/// Configuration governing server-side monotonic client presence evaluation.
#[derive(Debug, Clone)]
pub struct PresenceConfig {
    pub heartbeat_interval_secs: u64,
    pub stale_threshold: Duration,
    pub expired_cleanup: Duration,
    pub min_heartbeat_interval: Duration,
    pub max_sessions: usize,
    pub max_sessions_per_connection: usize,
}

impl Default for PresenceConfig {
    fn default() -> Self {
        Self {
            heartbeat_interval_secs: CLIENT_HEARTBEAT_INTERVAL_SECS,
            stale_threshold: Duration::from_secs(CLIENT_STALE_THRESHOLD_SECS),
            expired_cleanup: Duration::from_secs(CLIENT_EXPIRED_CLEANUP_SECS),
            min_heartbeat_interval: Duration::from_secs(MIN_HEARTBEAT_INTERVAL_SECS),
            max_sessions: MAX_REGISTERED_SESSIONS,
            max_sessions_per_connection: MAX_SESSIONS_PER_CONNECTION,
        }
    }
}

/// Canonical error cases returned by `ClientRegistry`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PresenceError {
    InvalidVersion,
    InvalidSessionId,
    UnknownOrExpiredSession,
    UnauthorizedSession,
    AlreadyUnregistered,
    RateLimited,
    CapacityExceeded,
    Internal,
}

impl PresenceError {
    /// Maps the registry error to a canonical IPC error code.
    pub fn error_code(&self) -> &'static str {
        match self {
            PresenceError::UnauthorizedSession => "unauthorized",
            PresenceError::Internal => "internal_error",
            _ => "invalid_request",
        }
    }

    /// Returns a sanitized, non-secret diagnostic message for the IPC client.
    pub fn message(&self) -> &'static str {
        match self {
            PresenceError::InvalidVersion => "Invalid client_version format or length",
            PresenceError::InvalidSessionId => "Invalid session_id format or length",
            PresenceError::UnknownOrExpiredSession => "Unknown or expired client session",
            PresenceError::UnauthorizedSession => "Session does not belong to this connection",
            PresenceError::AlreadyUnregistered => "Client session already unregistered",
            PresenceError::RateLimited => "Heartbeat rate limit exceeded",
            PresenceError::CapacityExceeded => "Client presence session capacity exceeded",
            PresenceError::Internal => "Internal error generating client session",
        }
    }
}

#[derive(Debug, Clone)]
struct RegisteredSession {
    session_id: String,
    owner_connection_id: u64,
    client_type: ClientType,
    #[allow(dead_code)]
    client_version: String,
    readiness: ClientReadiness,
    last_heartbeat: Instant,
    disconnected_at: Option<Instant>,
    last_readiness_change: Option<Instant>,
}

#[derive(Debug)]
struct RegistryState {
    sessions: HashMap<String, RegisteredSession>,
    config: PresenceConfig,
}

/// Memory-only, connection-bound registry tracking Browser and IDE client presence.
pub struct ClientRegistry {
    state: Mutex<RegistryState>,
}

impl Default for ClientRegistry {
    fn default() -> Self {
        Self::new(PresenceConfig::default())
    }
}

impl ClientRegistry {
    /// Creates a new `ClientRegistry` with the given timing and capacity parameters.
    pub fn new(config: PresenceConfig) -> Self {
        Self {
            state: Mutex::new(RegistryState {
                sessions: HashMap::new(),
                config,
            }),
        }
    }

    /// Registers a new client session bound to `connection_id` using current monotonic time.
    pub fn register_client(
        &self,
        connection_id: u64,
        req: RegisterClientRequest,
    ) -> Result<RegisterClientResponse, PresenceError> {
        self.register_client_at(connection_id, req, Instant::now())
    }

    /// Registers a new client session bound to `connection_id` at the supplied monotonic instant.
    pub fn register_client_at(
        &self,
        connection_id: u64,
        req: RegisterClientRequest,
        now: Instant,
    ) -> Result<RegisterClientResponse, PresenceError> {
        if !is_valid_client_version(&req.client_version) {
            return Err(PresenceError::InvalidVersion);
        }

        let session_id = auth::generate_token().map_err(|_| PresenceError::Internal)?;

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let config = guard.config.clone();
        purge_expired(&mut guard.sessions, &config, now);

        let conn_active_count = guard
            .sessions
            .values()
            .filter(|s| s.owner_connection_id == connection_id && s.disconnected_at.is_none())
            .count();
        if conn_active_count >= config.max_sessions_per_connection {
            return Err(PresenceError::CapacityExceeded);
        }

        let total_active_count = guard
            .sessions
            .values()
            .filter(|s| s.disconnected_at.is_none())
            .count();
        if total_active_count >= config.max_sessions {
            return Err(PresenceError::CapacityExceeded);
        }

        // If retained tombstones push total entries at or above max_sessions, evict the oldest tombstone.
        if guard.sessions.len() >= config.max_sessions {
            if let Some(oldest_tombstone_id) = guard
                .sessions
                .iter()
                .filter_map(|(id, s)| s.disconnected_at.map(|ts| (id.clone(), ts)))
                .min_by_key(|(_, ts)| *ts)
                .map(|(id, _)| id)
            {
                guard.sessions.remove(&oldest_tombstone_id);
            } else {
                return Err(PresenceError::CapacityExceeded);
            }
        }

        let session = RegisteredSession {
            session_id: session_id.clone(),
            owner_connection_id: connection_id,
            client_type: req.client_type,
            client_version: req.client_version,
            readiness: req.readiness,
            last_heartbeat: now,
            disconnected_at: None,
            last_readiness_change: None,
        };

        guard.sessions.insert(session_id.clone(), session);

        Ok(RegisterClientResponse {
            session_id,
            heartbeat_interval_secs: config.heartbeat_interval_secs,
            stale_threshold_secs: config.stale_threshold.as_secs(),
        })
    }

    /// Refreshes heartbeat timestamp and readiness using current monotonic time.
    pub fn heartbeat(
        &self,
        connection_id: u64,
        req: ClientHeartbeatRequest,
    ) -> Result<ClientHeartbeatResponse, PresenceError> {
        self.heartbeat_at(connection_id, req, Instant::now())
    }

    /// Refreshes heartbeat timestamp and readiness at the supplied monotonic instant.
    pub fn heartbeat_at(
        &self,
        connection_id: u64,
        req: ClientHeartbeatRequest,
        now: Instant,
    ) -> Result<ClientHeartbeatResponse, PresenceError> {
        if !is_valid_session_id(&req.session_id) {
            return Err(PresenceError::InvalidSessionId);
        }

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let config = guard.config.clone();
        purge_expired(&mut guard.sessions, &config, now);

        let session = guard
            .sessions
            .get_mut(&req.session_id)
            .ok_or(PresenceError::UnknownOrExpiredSession)?;

        if session.owner_connection_id != connection_id {
            return Err(PresenceError::UnauthorizedSession);
        }

        if session.disconnected_at.is_some() {
            return Err(PresenceError::AlreadyUnregistered);
        }

        let since_last = now.saturating_duration_since(session.last_heartbeat);
        if since_last < config.min_heartbeat_interval {
            // Permit one immediate readiness change (e.g. Initializing -> Ready),
            // while still throttling rapid readiness oscillation or repeat spam.
            let changed_readiness = session.readiness != req.readiness;
            let recent_change = session
                .last_readiness_change
                .map(|t| now.saturating_duration_since(t) < config.min_heartbeat_interval)
                .unwrap_or(false);

            if !changed_readiness || recent_change {
                return Err(PresenceError::RateLimited);
            }
            session.last_readiness_change = Some(now);
        } else if session.readiness != req.readiness {
            session.last_readiness_change = Some(now);
        }

        session.last_heartbeat = now;
        session.readiness = req.readiness;

        Ok(ClientHeartbeatResponse {
            session_id: session.session_id.clone(),
            acknowledged: true,
            stale_threshold_secs: config.stale_threshold.as_secs(),
        })
    }

    /// Cleanly marks an owned session as explicitly disconnected using current monotonic time.
    pub fn unregister_client(
        &self,
        connection_id: u64,
        req: UnregisterClientRequest,
    ) -> Result<UnregisterClientResponse, PresenceError> {
        self.unregister_client_at(connection_id, req, Instant::now())
    }

    /// Cleanly marks an owned session as explicitly disconnected at the supplied monotonic instant.
    pub fn unregister_client_at(
        &self,
        connection_id: u64,
        req: UnregisterClientRequest,
        now: Instant,
    ) -> Result<UnregisterClientResponse, PresenceError> {
        if !is_valid_session_id(&req.session_id) {
            return Err(PresenceError::InvalidSessionId);
        }

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let config = guard.config.clone();
        purge_expired(&mut guard.sessions, &config, now);

        let session = guard
            .sessions
            .get_mut(&req.session_id)
            .ok_or(PresenceError::UnknownOrExpiredSession)?;

        if session.owner_connection_id != connection_id {
            return Err(PresenceError::UnauthorizedSession);
        }

        if session.disconnected_at.is_some() {
            return Err(PresenceError::AlreadyUnregistered);
        }

        session.disconnected_at = Some(now);

        Ok(UnregisterClientResponse {
            session_id: session.session_id.clone(),
            unregistered: true,
        })
    }

    /// Returns sanitized aggregate browser and IDE presence status at current monotonic time.
    pub fn status(&self) -> GetClientStatusResponse {
        self.status_at(Instant::now())
    }

    /// Returns sanitized aggregate browser and IDE presence status at the supplied monotonic instant.
    pub fn status_at(&self, now: Instant) -> GetClientStatusResponse {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let config = guard.config.clone();
        purge_expired(&mut guard.sessions, &config, now);

        let browser = aggregate_group(&guard.sessions, ClientType::Browser, &config, now);
        let ide = aggregate_group(&guard.sessions, ClientType::Ide, &config, now);

        GetClientStatusResponse {
            browser,
            ide,
            heartbeat_interval_secs: config.heartbeat_interval_secs,
            stale_threshold_secs: config.stale_threshold.as_secs(),
        }
    }
}

fn is_valid_client_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= MAX_CLIENT_VERSION_LEN
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
}

fn is_valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= MAX_SESSION_ID_LEN
        && session_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn purge_expired(
    sessions: &mut HashMap<String, RegisteredSession>,
    config: &PresenceConfig,
    now: Instant,
) {
    sessions.retain(|_, session| {
        let anchor = session.disconnected_at.unwrap_or(session.last_heartbeat);
        now.saturating_duration_since(anchor) < config.expired_cleanup
    });
}

fn aggregate_group(
    sessions: &HashMap<String, RegisteredSession>,
    target_type: ClientType,
    config: &PresenceConfig,
    now: Instant,
) -> ClientGroupStatus {
    let mut connected_count: usize = 0;
    let mut degraded_count: usize = 0;
    let mut stale_count: usize = 0;
    let mut disconnected_count: usize = 0;
    let mut latest_heartbeat_age_ms: Option<u64> = None;

    for session in sessions.values().filter(|s| s.client_type == target_type) {
        if session.disconnected_at.is_some() {
            disconnected_count += 1;
            continue;
        }

        let age = now.saturating_duration_since(session.last_heartbeat);
        let age_ms = u64::try_from(age.as_millis()).unwrap_or(u64::MAX);
        latest_heartbeat_age_ms = Some(match latest_heartbeat_age_ms {
            Some(prev) => prev.min(age_ms),
            None => age_ms,
        });

        if age >= config.stale_threshold {
            stale_count += 1;
        } else {
            match session.readiness {
                ClientReadiness::Ready => connected_count += 1,
                ClientReadiness::Degraded | ClientReadiness::Initializing => degraded_count += 1,
            }
        }
    }

    // Precedence rules:
    // 1. Any non-stale degraded/initializing client forces Degraded so issues are never hidden.
    // 2. Otherwise any non-stale Ready client yields Connected (noting stale siblings if present).
    // 3. Otherwise any stale client yields Stale.
    // 4. Otherwise any recently disconnected tombstone yields Disconnected.
    // 5. Otherwise Unknown.
    let (state, reason) = if degraded_count > 0 {
        let reason = if connected_count > 0 {
            format!("{} connected, {} degraded", connected_count, degraded_count)
        } else {
            format!("{} degraded instance(s)", degraded_count)
        };
        (ClientAggregateState::Degraded, reason)
    } else if connected_count > 0 {
        let reason = if stale_count > 0 {
            format!(
                "{} active instance(s), {} stale",
                connected_count, stale_count
            )
        } else if connected_count == 1 {
            "1 active instance".to_string()
        } else {
            format!("{} active instances", connected_count)
        };
        (ClientAggregateState::Connected, reason)
    } else if stale_count > 0 {
        let reason = format!("Heartbeat overdue ({} stale)", stale_count);
        (ClientAggregateState::Stale, reason)
    } else if disconnected_count > 0 {
        (
            ClientAggregateState::Disconnected,
            "Client disconnected cleanly".to_string(),
        )
    } else {
        (
            ClientAggregateState::Unknown,
            "No client has registered yet".to_string(),
        )
    };

    ClientGroupStatus {
        state,
        connected_count,
        degraded_count,
        stale_count,
        disconnected_count,
        latest_heartbeat_age_ms,
        reason,
    }
}
