# ShadowShield Desktop Control Center — Handoff & Operational Scope (T4 / M7 / M8 / M9)

## 1. Supported Desktop Scope
`apps/desktop` (`ShadowShield.app`) is the **unified macOS launcher, control center, and status monitor** for ShadowShield:
- **Resizable Window & Tray Lifecycle:** Resizable/maximizable/minimizable (`880×680` default, `360×460` minimum, optional non-sensitive bounds persistence), single desktop instance `flock` (`desktop.lock`), close-to-tray persistence, and menu-bar `"Show Control Center"` / `"Quit"` actions.
- **Health & Live Client Presence:** Displays `Online`, `Degraded`, `Stale`, and `Offline` based strictly on validated `Health` responses, authenticated IPC readiness, live `Browser Extension` and `IDE Extension` statuses via `GetClientStatus`, and compact heartbeat freshness details (falling back to `Unknown (unmonitored)` when legacy or offline).
- **Safe Agent Lifecycle (`AgentManager`):** Detects healthy daemons before starting, launches bundled `shadowshield-agent` sidecar cleanly, avoids duplicate locks without deleting live `agent.lock`, stops managed daemons cleanly on Quit, requires explicit user confirmation + lock/UID/basename verification before stopping externally started daemons, and rotates `auth.token` on restart.
- **Guided Integrations, Settings & Diagnostics:** Validates Chrome 32-char `[a-p]` Extension IDs and writes Native Messaging manifests targeting bundled `shadowshield-native-host`; installs packaged `shadowshield.vsix` via VS Code CLI on explicit user action; provides opt-in Launch All & macOS LaunchAgent (`launch_at_login` off by default) preferences and sanitized Diagnostics without tokens/prompts.
- Contains **no** protection-disable toggles, policy overrides, detector bypasses, or arbitrary shell execution.

## 2. Health Authority, Client Presence & Packaging Security
- Bundled Tauri v2 `externalBin` sidecars (`shadowshield-agent`, `shadowshield-native-host`) and resources (`shadowshield.vsix`, `chrome-extension/`, `com.shadowshield.agent.json`) resolve from `ShadowShield.app/Contents/MacOS` and `Contents/Resources` at runtime without `cargo`, `node`, `pnpm`, or `target/debug` paths.
- Browser Native Messaging DLP continues independently even when daemon presence monitoring is unavailable.
- Scope limit: UDS `auth.token` verifies same-UID local client access rather than OS-level code-signing attestation; browser presence does not imply interception of arbitrary unmonitored tabs, and IDE presence applies only to the ShadowShield controlled prompt workflow.

## 3. macOS Validation Status (M9)
1. Live `shadowshield-agent` <-> Desktop `IpcHealthClient` & `AgentManager` start / reuse / restart / token-rotation / external-confirmation suites pass (`launcher_m9_tests.rs`, `live_recovery_m7_test.rs`, `presence_m8_tests.rs`).
2. Packaged sidecar `shadowshield-agent` + `shadowshield-native-host` + `ShadowShield.app` standalone launch & `shadowshield.vsix` installation verified outside repository build paths.
3. **Remaining manual GUI items:** Visual check of OS Light/Dark/High-Contrast appearance across resized window states in live `ShadowShield.app`, Chrome unpacked load walkthrough, and Apple Developer ID code signing / notarization (`PACKAGING.md`).
