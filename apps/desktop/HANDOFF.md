# ShadowShield Desktop Tray — Handoff & Operational Scope (T4 / M7)

## 1. Supported Tray Scope
`apps/desktop` is a **read-only status client** for `shadowshield-agent`:
- Displays `Online`, `Degraded`, `Stale`, and `Offline` based strictly on validated `Health` responses and local transport/liveness outcomes.
- Displays authenticated IPC connection status (`Authenticated`, `Timed Out`, `Disconnected`), agent/protocol versions, last check timestamp, last healthy poll timestamp, and Light/Dark/High-Contrast macOS theme support.
- Provides `"Show Status"` (focus/reveal status window) and `"Quit"` (clean exit) menu actions, with window-close persistence to the tray and `"Refresh Status"` polling action.
- Contains **no** protection-disable toggles, policy overrides, detector rules, risk scoring, or redaction logic.

## 2. Health-Only Status Authority & Unmonitored Integrations
- `Online`: `agent_running == true && inspection_engine_available == true` (with `protocol_version == 1`).
- `Degraded`: `agent_running == true && inspection_engine_available == false`.
- `Stale`: Health check exceeded `3,000 ms` deadline.
- `Offline`: Agent socket/token unavailable, handshake/auth failure, malformed/unknown IPC response, or `agent_running == false`.
- **Browser Protection** and **IDE Protection** always display `Unknown (unmonitored)`. Agent `Online` does not imply browser or IDE protection.

## 3. macOS Validation Status (M7)
Validated locally on macOS (`arm64` / Darwin):
1. Live `shadowshield-agent` <-> `apps/desktop` (`UnixIpcTransport`) `Authenticate -> Hello -> Health` E2E verification passes (`live_recovery_m7_test.rs`).
2. Live daemon `SIGKILL` crash -> `Offline` transition -> `auth.token` rotation -> restart recovery to `Online` passes automatically.
3. Unit-tested T1–T4 + M7 frontend suites (`MockStatusService`, `TauriStatusService`, accessibility, light/dark CSS themes, timestamps, refresh action) and Tauri Rust lifecycle tests pass.
4. Combined concurrent runtime check alongside VS Code `RealIpcClient` and independent Chrome `shadowshield-native-host` stdio V1 passes.
5. **Remaining manual GUI items:** Visual verification of live macOS menu-bar icon rendering (`ActivationPolicy::Accessory`), OS Light/Dark appearance inside the `.app` bundle, and Apple Developer ID code signing / notarization (`PACKAGING.md`).
