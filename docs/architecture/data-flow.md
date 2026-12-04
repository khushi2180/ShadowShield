# Data Flow

ShadowShield v2.0.0 implements two distinct local inspection transports sharing the same deterministic Rust `Inspector`, plus Desktop control-center monitoring.

## 1. Browser Native Messaging Flow (Independent Stdio Host)

1. **Browser:** User submits a prompt on ChatGPT (`chatgpt.com`), Claude (`claude.ai`), or Gemini (`gemini.google.com`).
2. **MV3 Extension (`apps/extension`):** Adapter captures prompt text and routes it through the background service worker to `chrome.runtime.connectNative("com.shadowshield.agent")`.
3. **Native Host (`shadowshield-native-host`):** Receives length-prefixed Native Messaging JSON on `stdin`, executes `EvaluateAiAccess` and `Inspect` directly in-process via `shadowshield_core::Inspector`, and writes sanitized results to `stdout` (`stderr`-only logging). Chrome enforcement operates independently even if `shadowshield-agent` is offline.
4. **Presence Telemetry (Best-Effort):** While active, `NativeHostPresenceReporter` connects to `shadowshield-agent` over AF_UNIX UDS (when available) to register and heartbeat Browser presence without interfering with stdio inspection.
5. **Browser Enforcement:** Adapter checks that the composer content remained unchanged during inspection and applies `Allow`, `Coach`, `Redact`, or `Block` (failing closed on disconnect).

## 2. VS Code Full-Context Multi-Turn Flow (AF_UNIX UDS IPC)

1. **Prompt Composer (`apps/vscode`):** User selects an exact GitHub Copilot model (`auto` rejected) and submits a follow-up or initial prompt.
2. **Full-Context Framing & Budget:** In-memory prior turns and the active prompt are framed deterministically (`[[SHADOWSHIELD_TURN_...]]`) and checked against exact model token (`countTokens()`) and byte limits.
3. **Authenticated UDS IPC (`shadowshield-agent`):** Extension connects to `agent.sock`, completes `Authenticate` (64-hex `0600` `auth.token`) and `Hello` (IPC v1), then executes `EvaluateAiAccess` (`github_copilot` approved by default per `ADR-007`) and `Inspect`.
4. **Ticket Binding & At-Most-Once Dispatch:** Approved or user-confirmed prompts bind an in-memory single-use SHA-256 payload ticket to frozen `authorizedMessages` and dispatch at most once via `vscode.lm`.

## 3. Desktop Control Center Flow (`ShadowShield.app`)

- Desktop connects over authenticated AF_UNIX UDS to poll `Health` and `GetClientStatus` every `5s` (`3s` stale timeout, bounded reconnect backoff) and manages bundled `shadowshield-agent` start/stop/restart safely via `AgentManager`.

## Transient Content Principle

Raw sensitive prompt strings stay in volatile memory during evaluation and must not enter telemetry, diagnostics panels, or persistent logs. VS Code multi-turn history is strictly in-memory per webview instance and never written to disk.
