# System Overview

ShadowShield v2.0.0 is a local-first endpoint AI Data Loss Prevention (DLP) and governance platform organized across modular Rust crates and client integrations:

- **`apps/agent` (`shadowshield-agent` & `shadowshield-native-host`):**
  - `shadowshield-agent`: Headless local AF_UNIX daemon (`agent.sock`, `0700` dir, `0600` socket + ephemeral `0600` 256-bit `auth.token`, `flock` lock, same-UID `getpeereid` / `SO_PEERCRED` verification) serving inspection, AI governance, health, and M8 client presence (`RegisterClient` / `ClientHeartbeat` / `UnregisterClient` / `GetClientStatus`).
  - `shadowshield-native-host`: Dedicated Chromium stdio Native Messaging binary spawned independently by Google Chrome (`run_host_mode()`), running the same deterministic `Inspector` locally plus best-effort UDS browser presence reporting when `shadowshield-agent` is online.
- **`apps/vscode` (`shadowshield-vscode`):** Controlled VS Code Prompt Composer webview integrating multi-turn full-context DLP inspection over authenticated AF_UNIX IPC and single-use authorized dispatch to exact `vscode.lm` GitHub Copilot models.
- **`apps/desktop` (`ShadowShield.app`):** Resizable Tauri v2 macOS Control Center and menu-bar tray launcher managing bundled `shadowshield-agent` lifecycle, authenticated health/presence monitoring, guided Chrome Native Messaging and `.vsix` setup, `Launch All`, sanitized diagnostics, and non-sensitive settings.
- **`apps/extension` (`ShadowShield` MV3):** Browser extension intercepting ChatGPT, Claude, and Gemini prompts and enforcing decisions returned by `shadowshield-native-host`.
- **`crates/core`:** Security orchestration (`Inspector`), deterministic `RiskEngine`, `PolicyEngine`, `AiServiceRegistry`/`AiAccessPolicy`, and UTF-8 `RedactionEngine`.
- **`crates/detectors`:** 15 isolated pattern and validation-aware detectors (`aadhaar`, `aws`, `database`, `email`, `github`, `google`, `ipv4`, `ipv6`, `jwt`, `pan`, `payment_card`, `phone`, `private_key`, `slack`, `stripe`).
- **`crates/protocol`:** Canonical wire types, IPC v1 message envelopes, `SensitiveText`, and `AiServiceId` validation.
- **`crates/ml-runtime`:** Workspace placeholder crate reserved for future local ML inference (inactive in v2.0.0).

## Architecture

```text
+--------------------+     stdio pipes     +---------------------------+
| Google Chrome      | <=================> | shadowshield-native-host  |
| MV3 Extension      |                     | (crates/core + detectors) |
+--------------------+                     +-------------+-------------+
                                                         | best-effort presence
                                                         v (AF_UNIX UDS)
+--------------------+   AF_UNIX UDS +    +--------------+-------------+
| VS Code Extension  | <================> | shadowshield-agent         |
| (apps/vscode)      |    auth.token      | (Inspector, Policy,        |
+--------------------+                    |  Presence Registry)        |
                                          +--------------+-------------+
+--------------------+   AF_UNIX UDS +                   ^
| ShadowShield.app   | <=================================+
| (apps/desktop)     |   Health + GetClientStatus + Lifecycle
+--------------------+
```
