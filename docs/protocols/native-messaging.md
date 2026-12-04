# Native Messaging

ShadowShield uses Chrome/Chromium Native Messaging over `stdio` pipes via the dedicated `shadowshield-native-host` binary (which calls `shadowshield_agent::native_messaging::run_host_mode()`).

## Independence from UDS Daemon (`shadowshield-agent`)

`shadowshield-native-host` embeds the local `Inspector` directly and inspects Chrome prompts over `stdin`/`stdout` independently of whether `shadowshield-agent` is running on AF_UNIX `agent.sock`. When `shadowshield-agent` *is* online, `NativeHostPresenceReporter` maintains a secondary, best-effort AF_UNIX UDS presence session (`RegisterClient` / `ClientHeartbeat` / `UnregisterClient`) so `ShadowShield.app` can display live Browser Extension status without gating browser DLP availability.

## Framing

Each message sent and received on `stdin`/`stdout` consists of:
1. A **4-byte unsigned integer** (little-endian) representing payload length (`10 MiB` upper bound enforced strictly to prevent unbounded allocation).
2. A **UTF-8 encoded JSON string** following IPC Protocol v1 envelopes.

## Stdout Security Invariant

When executing Native Host Mode, `stdout` belongs **exclusively** to length-prefixed Native Messaging frames. All diagnostics and logs in `shadowshield-native-host` are routed to `stderr` so framing is never corrupted.

## Chrome Manifest V3 Extension & Permissions

- **Native connection:** `chrome.runtime.connectNative("com.shadowshield.agent")` maps via `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json` to the bundled `shadowshield-native-host` binary.
- **Permissions declared in [`apps/extension/manifest.json`](../../apps/extension/manifest.json):** `"nativeMessaging"` plus narrow `"host_permissions"` scoped strictly to `https://chatgpt.com/*`, `https://claude.ai/*`, and `https://gemini.google.com/*`.
