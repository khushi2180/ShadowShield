# ShadowShield V2

ShadowShield is a local-first endpoint AI Data Loss Prevention (DLP) system designed for macOS developer and browser workflows. All detection, risk evaluation, redaction, and policy decisions execute locally inside deterministic Rust crates without external cloud DLP dependencies.

---

## 1. Architecture Overview

| Component | Path | Transport / Runtime | Role |
|---|---|---|---|
| **Rust Agent Daemon (`shadowshield-agent`)** | [`apps/agent/`](apps/agent) | macOS Unix Domain Socket (`~/Library/Application Support/ShadowShield/run/agent.sock`, `0700` dir, `0600` socket + ephemeral `0600` `auth.token`, `getpeereid` UID check) | Headless local IPC server running deterministic detectors, risk scoring, policy evaluation, AI governance, and UTF-8 redaction. |
| **VS Code Extension (`shadowshield-vscode`)** | [`apps/vscode/`](apps/vscode) | Controlled Composer Webview + AF_UNIX IPC (`RealIpcClient`) | Enforces AI Access + full-context multi-turn DLP before dispatching to an exact user-selected GitHub Copilot model via `vscode.lm`. |
| **Desktop Tray Monitor (`apps/desktop`)** | [`apps/desktop/`](apps/desktop) | Tauri v2 macOS Accessory + AF_UNIX Health polling (`IpcHealthClient`) | Read-only menu-bar tray monitor polling authenticated `Health` (`Online`, `Degraded`, `Stale`, `Offline`). |
| **Chrome V1 Extension & Native Host** | [`apps/extension/`](apps/extension), [`shadowshield-native-host`](apps/agent/src/bin/shadowshield-native-host.rs) | Chrome MV3 + Chromium stdio Native Messaging pipes | Independent V1 stdio native host spawned by Chrome (does **not** share the UDS daemon process) protecting ChatGPT, Claude, and Gemini web UIs. |
| **Core & Protocol Crates** | [`crates/core/`](crates/core), [`crates/detectors/`](crates/detectors), [`crates/protocol/`](crates/protocol) | Pure Rust libraries | 15 deterministic detectors, risk engine, policy engine, UTF-8 byte-offset `RedactionEngine`, and frozen V2 IPC contract. |

---

## 2. Capabilities & Security Guarantees

- **VS Code Controlled Workflow & Multi-Turn History:**
  - `github_copilot` is approved by default in [`crates/core/src/ai_governance/registry.rs`](crates/core/src/ai_governance/registry.rs) (`ADR-007`); unknown AI services isolate safely to `Coach`/`Block`.
  - Dynamic routing models (`auto`) are rejected; an exact Copilot model ID must be bound per conversation (`New Chat` required to switch models).
  - Full-context multi-turn inspection serializes prior user/assistant turns alongside the active prompt (`[[SHADOWSHIELD_TURN_...]]`) and enforces canonical SHA-256 payload hashing, frozen `authorizedMessages`, exact model `countTokens()` / byte budgeting without silent truncation, strict UTF-8 redaction mapping, in-memory-only history, and fail-closed IPC semantics.
  - **Markdown & Code Rendering:** Untrusted model responses render through a zero-dependency AST/token escaper with raw HTML disabled, unsafe link schemes rejected, auto-loaded external images stripped, strict CSP, and single-access `response.text` consumption.
- **Desktop Health Monitoring:**
  - Displays authoritative `Online`, `Degraded`, `Stale`, and `Offline` states strictly from authenticated `Health` responses (`protocol_version = 1`), authenticated IPC readiness, agent/protocol versions, last check & last healthy poll timestamps, and macOS close-to-tray persistence.
  - `Browser Protection` and `IDE Protection` explicitly report `Unknown (unmonitored)` in the desktop tray because no cross-client telemetry stream is implemented in V2.

---

## 3. Build & Local Startup (macOS)

### Prerequisites
- macOS 12.0+ (Unix domain sockets required by V2 UDS IPC)
- Rust toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`)
- Node.js 20+, `pnpm` (for `apps/vscode`, `apps/extension`), and `npm` (for `apps/desktop`)

### Build All Components
```bash
# 1. Rust agent daemon & V1 Chrome native host
cargo build --workspace

# 2. VS Code extension bundle
pnpm --filter shadowshield-vscode build

# 3. Chrome MV3 extension bundle
pnpm --filter @shadowshield/extension build

# 4. Desktop tray frontend & Tauri app
npm --prefix apps/desktop ci
npm --prefix apps/desktop run build
# Optional macOS .app bundle:
npm --prefix apps/desktop run tauri build
```

### Safe Local Development Startup
1. Verify or launch the local Rust IPC daemon without duplicate processes or elevated privileges:
   ```bash
   ./scripts/start-dev-macos.sh
   # Or check readiness without launching:
   ./scripts/start-dev-macos.sh --verify-only
   # Or start agent and launch Desktop Tray dev UI:
   ./scripts/start-dev-macos.sh --desktop
   ```
2. Launch the VS Code Extension Development Host (`F5` in VS Code or `code --extensionDevelopmentPath="$PWD/apps/vscode" "$PWD"`).
3. Load the unpacked Chrome extension from `apps/extension/` in `chrome://extensions/` and register the Native Messaging host:
   ```bash
   ./scripts/setup-native-host-macos.sh <CHROME_EXTENSION_ID>
   ```

See [docs/releases/v2-release-candidate.md](docs/releases/v2-release-candidate.md) for the full release-candidate validation checklist, demonstration sequence, and explicit limitations.
