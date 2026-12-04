use crate::{
    AiAccessDecision, AiAccessMode, AiAccessReason, AiServiceClassification, Detection,
    PolicyAction, RiskAssessment,
};
use serde::{Deserialize, Serialize};

// -----------------------------------------------------------------------------
// Envelope
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IpcRequest {
    pub protocol_version: u32,
    pub request_id: String,
    #[serde(rename = "type")]
    pub msg_type: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IpcResponse {
    pub protocol_version: u32,
    pub request_id: String,
    #[serde(rename = "type")]
    pub msg_type: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IpcErrorResponse {
    pub protocol_version: u32,
    pub request_id: Option<String>,
    #[serde(rename = "type")]
    pub msg_type: String, // typically "Error"
    pub payload: IpcErrorPayload,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct IpcErrorPayload {
    pub code: String,
    pub message: String,
}

// -----------------------------------------------------------------------------
// Hello
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HelloRequest {
    pub extension_version: String,
    pub protocol_version: u32,
}

pub const CAPABILITY_CLIENT_PRESENCE: &str = "client_presence";
pub const CLIENT_HEARTBEAT_INTERVAL_SECS: u64 = 15;
pub const CLIENT_STALE_THRESHOLD_SECS: u64 = 45;
pub const CLIENT_EXPIRED_CLEANUP_SECS: u64 = 120;
pub const MAX_CLIENT_VERSION_LEN: usize = 64;
pub const MAX_SESSION_ID_LEN: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HelloResponse {
    pub agent_version: String,
    pub protocol_version: u32,
    pub compatible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
}

// -----------------------------------------------------------------------------
// Health
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthRequest {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub agent_running: bool,
    pub inspection_engine_available: bool,
    pub protocol_version: u32,
}

// -----------------------------------------------------------------------------
// EvaluateAiAccess
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvaluateAiAccessRequest {
    pub service_id: String, // String here, will be parsed to AiServiceId
    pub mode: AiAccessMode,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvaluateAiAccessResponse {
    pub service_id: String,
    pub classification: AiServiceClassification,
    pub mode: AiAccessMode,
    pub decision: AiAccessDecision,
    pub reason: AiAccessReason,
}

// -----------------------------------------------------------------------------
// Inspect
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InspectRequest {
    pub source: String,
    pub ai_service: String,
    // Custom deserializer to ensure we parse to SensitiveText,
    // but for the IPC struct we can take String and construct SensitiveText downstream.
    pub content: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InspectResponse {
    pub detections_count: usize,
    pub detections: Vec<Detection>,
    pub risk_assessment: RiskAssessment,
    pub action: PolicyAction,
    // Store as plain string in IPC, convert from SanitizedText downstream
    pub sanitized_content: Option<String>,
    pub processing_duration_ms: u64,
}

// -----------------------------------------------------------------------------
// Client Presence & Live Status Monitoring (M8)
// -----------------------------------------------------------------------------

/// Supported monitored client surfaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientType {
    Browser,
    Ide,
}

/// Self-reported readiness state of an active client session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientReadiness {
    Initializing,
    Ready,
    Degraded,
}

/// Server-computed aggregate presence state across registered instances of a client type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ClientAggregateState {
    Connected,
    Degraded,
    Stale,
    Disconnected,
    Unknown,
}

/// Payload for `RegisterClient`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RegisterClientRequest {
    pub client_type: ClientType,
    pub client_version: String,
    pub readiness: ClientReadiness,
}

/// Response payload for `RegisterClientResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RegisterClientResponse {
    pub session_id: String,
    pub heartbeat_interval_secs: u64,
    pub stale_threshold_secs: u64,
}

/// Payload for `ClientHeartbeat`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClientHeartbeatRequest {
    pub session_id: String,
    pub readiness: ClientReadiness,
}

/// Response payload for `ClientHeartbeatResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClientHeartbeatResponse {
    pub session_id: String,
    pub acknowledged: bool,
    pub stale_threshold_secs: u64,
}

/// Payload for `UnregisterClient`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UnregisterClientRequest {
    pub session_id: String,
}

/// Response payload for `UnregisterClientResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UnregisterClientResponse {
    pub session_id: String,
    pub unregistered: bool,
}

/// Empty payload for `GetClientStatus`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GetClientStatusRequest {}

/// Sanitized server-computed aggregate status for a client category (`browser` or `ide`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClientGroupStatus {
    pub state: ClientAggregateState,
    pub connected_count: usize,
    pub degraded_count: usize,
    pub stale_count: usize,
    pub disconnected_count: usize,
    pub latest_heartbeat_age_ms: Option<u64>,
    pub reason: String,
}

/// Response payload for `GetClientStatusResponse`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GetClientStatusResponse {
    pub browser: ClientGroupStatus,
    pub ide: ClientGroupStatus,
    pub heartbeat_interval_secs: u64,
    pub stale_threshold_secs: u64,
}
