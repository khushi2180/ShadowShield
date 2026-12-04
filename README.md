# ShadowShield V2

ShadowShield is a local-first endpoint AI Data Loss Prevention (DLP) system designed for macOS developer and browser workflows. All detection, risk evaluation, redaction, and policy decisions execute locally inside deterministic Rust crates without external cloud DLP dependencies.

---

## 1. Architecture Overview

| Component | Path | Transport / Runtime | Role |
|---|---|---|---|
| **Rust Agent Daemon (`shadowshield-agent`)** | [`apps/agent/`](apps/agent) | macOS Unix Domain Socket (`~/Library/Application Support/ShadowShield/run/agent.sock`, `0700` dir, `0600` socket + ephemeral `0600` `auth.token`, `getpeereid` UID check) | Headless local IPC server running deterministic detectors, risk scoring, policy evaluation, AI governance, and UTF-8 redaction. |
| **VS Code Extension (`shadowshield-vscode`)** | [`apps/vscode/`](apps/vscode) | Controlled Composer Webview + AF_UNIX IPC (`RealIpcClient`) | Enforces AI Access + full-context multi-turn DLP before dispatching to an exact user-selected GitHub Copilot model via `vscode.lm`. |
| **Desktop Launcher & Control Center (`apps/desktop`)** | [`apps/desktop/`](apps/desktop) | Tauri v2 macOS Accessory + Resizable Control Center (`ShadowShield.app`) | One-click launcher managing the bundled `shadowshield-agent` lifecycle, authenticated `Health` & M8 client presence monitoring, Chrome/VS Code setup, Launch All, settings, and sanitized diagnostics. |
| **Chrome V1 Extension & Native Host** | [`apps/extension/`](apps/extension), [`shadowshield-native-host`](apps/agent/src/bin/shadowshield-native-host.rs) | Chrome MV3 + Chromium stdio Native Messaging pipes | Independent V1 stdio native host spawned by Chrome (does **not** share the UDS daemon process) protecting ChatGPT, Claude, and Gemini web UIs. |
| **Core & Protocol Crates** | [`crates/core/`](crates/core), [`crates/detectors/`](crates/detectors), [`crates/protocol/`](crates/protocol) | Pure Rust libraries | 15 deterministic detectors, risk engine, policy engine, UTF-8 byte-offset `RedactionEngine`, and frozen V2 IPC contract. |

---

## 2. Capabilities & Security Guarantees

- **VS Code Controlled Workflow & Multi-Turn History:**
  - `github_copilot` is approved by default in [`crates/core/src/ai_governance/registry.rs`](crates/core/src/ai_governance/registry.rs) (`ADR-007`); unknown AI services isolate safely to `Coach`/`Block`.
  - Dynamic routing models (`auto`) are rejected; an exact Copilot model ID must be bound per conversation (`New Chat` required to switch models).
  - Full-context multi-turn inspection serializes prior user/assistant turns alongside the active prompt (`[[SHADOWSHIELD_TURN_...]]`) and enforces canonical SHA-256 payload hashing, frozen `authorizedMessages`, exact model `countTokens()` / byte budgeting without silent truncation, strict UTF-8 redaction mapping, in-memory-only history, and fail-closed IPC semantics.
  - **Markdown & Code Rendering:** Untrusted model responses render through a zero-dependency AST/token escaper with raw HTML disabled, unsafe link schemes rejected, auto-loaded external images stripped, strict CSP, and single-access `response.text` consumption.
- **Desktop Control Center, Lifecycle & Live Presence (M8–M9):**
  - **Resizable & Tray-Persistent:** Window opens at `880×680` (`360×460` minimum, full resize/maximize/minimize, non-sensitive bounds optionally remembered), closes cleanly to the macOS menu-bar tray, and enforces single-instance locking (`desktop.lock`).
  - **Safe Agent Lifecycle (`AgentManager`):** Detects existing healthy daemons before starting, spawns the bundled `shadowshield-agent` sidecar without shell calls or `sudo`, tracks ownership of Desktop-started processes, requires explicit user confirmation + lock/UID verification before stopping an external daemon, and rotates `auth.token` cleanly on restart.
  - **Live Client Presence:** Queries `GetClientStatus` when supported (`client_presence` capability on `HelloResponse`) to show real-time `Browser Extension` and `IDE Extension` statuses (`Connected (N)`, `Degraded`, `Stale`, `Disconnected`, `Unknown`) backed by server-monitored 15s heartbeats (`45s` stale threshold, `120s` cleanup), falling back gracefully to `Unknown (unmonitored)` for legacy daemons or when the agent is `Offline`/`Stale`.
  - **Security & Coverage Limits:** Same-UID `auth.token` authentication proves local user identity rather than OS binary attestation; browser Native Messaging DLP continues independently of daemon presence monitoring (never keeping MV3 service workers alive artificially), and IDE presence covers the ShadowShield controlled prompt workflow rather than external IDE chat panels.

---

## 3. End-User Startup (`ShadowShield.app` — macOS 12.0+)

End users do **not** need Cargo, Node.js, pnpm, or terminal commands:

1. **Open `ShadowShield.app`** from Applications (or the built DMG).
   - Automatic protection startup starts the bundled `shadowshield-agent` sidecar cleanly if enabled in **Settings** (`auto_start_agent`, on by default) and no healthy daemon is already running.
2. **Guided VS Code Setup (Integrations tab):**
   - Click **Install Bundled VSIX Extension** (runs `code --install-extension` using the packaged `shadowshield.vsix` inside the app bundle), then **Open VS Code**.
   - First Copilot prompt still enforces VS Code Language Model user consent and explicit model selection.
3. **Guided Browser Setup (Integrations tab):**
   - Click **Open `chrome://extensions/`**, enable Developer Mode, click **Load unpacked**, and select the bundled `chrome-extension` resource directory shown in the UI.
   - Paste the generated 32-character Extension ID (`a–p`) and click **Install / Repair Native Host** (configures `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json` pointing to the bundled `shadowshield-native-host` sidecar).
4. **Control Center & Settings:**
   - Use **Launch All** to ensure the agent is healthy and launch enabled apps (`launch_chrome_on_launch_all`, `launch_vscode_on_launch_all`), **Diagnostics** for sanitized runtime checks, and **Settings** to configure preferences (optional macOS **Launch at login** is disabled by default).

*Signing & Platform Note:* Release binaries currently target **macOS 12.0+ (`aarch64` / `x86_64`)** and are **unsigned / unnotarized local release bundles** (users may need standard macOS Gatekeeper right-click -> Open approval when running outside build machines).

---

## 4. Developer Build & Source Startup

### Prerequisites
- macOS 12.0+ (Unix domain sockets required by V2 UDS IPC; workspace Rust core/protocol crates also compile cleanly on Linux CI)
- Rust toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- Node.js 20+, `pnpm` (for `apps/vscode`, `apps/extension`, `apps/desktop`), and `zip`

### Build & Package All Components
```bash
# 1. Release Rust binaries (agent daemon & V1 Chrome native host)
cargo build --workspace --release

# 2. Extension bundles + reproducible VSIX package
pnpm --filter @shadowshield/extension build
pnpm --filter shadowshield-vscode build
pnpm --filter shadowshield-vscode package:vsix

# 3. Stage sidecar binaries & resources, then build Tauri macOS .app + .dmg
./scripts/prepare-desktop-resources.sh --release
pnpm --dir apps/desktop tauri build
```

### Safe Local Development Startup
1. Stage debug sidecars/resources cleanly (`./scripts/prepare-desktop-resources.sh --debug`) or verify/launch the agent:
   ```bash
   ./scripts/start-dev-macos.sh
   # Or check readiness without launching:
   ./scripts/start-dev-macos.sh --verify-only
   # Or start agent and launch Desktop dev UI:
   ./scripts/start-dev-macos.sh --desktop
   ```
2. Launch VS Code Extension Development Host if debugging TypeScript (`F5` in VS Code or `code --extensionDevelopmentPath="$PWD/apps/vscode" "$PWD"`), or test the packaged `.vsix` cleanly.
3. For manual script-based Chrome Native Host registration during development:
   ```bash
   ./scripts/setup-native-host-macos.sh <CHROME_EXTENSION_ID>
   ```

See [docs/releases/v2-release-candidate.md](docs/releases/v2-release-candidate.md) for the release-candidate validation checklist, packaging outputs, and explicit security boundaries.
