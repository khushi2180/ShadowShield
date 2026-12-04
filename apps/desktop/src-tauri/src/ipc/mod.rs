pub mod client;
pub mod framing;
pub mod protocol;

pub use client::{default_runtime_dir, IpcHealthClient, IpcPaths, IpcStream, IpcTransport};
pub use framing::{
    read_frame, read_message, write_frame, write_message, FramingError, MAX_FRAME_LENGTH,
};
pub use protocol::{
    AuthenticateRequest, AuthenticateResponse, ClientAggregateState, ClientGroupStatus,
    GetClientStatusRequest, GetClientStatusResponse, HealthRequest, HealthResponse, HelloRequest,
    HelloResponse, IpcErrorPayload, IpcErrorResponse, IpcRequest, IpcResponse,
    SanitizedHealthStatus, TokenSecret, TrayHealthState, CAPABILITY_CLIENT_PRESENCE,
    PROTOCOL_VERSION, UNMONITORED_LABEL,
};
