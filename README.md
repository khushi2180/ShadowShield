# ShadowShield v2.0.0

**Local-First Endpoint AI Data Loss Prevention (DLP) & Governance for macOS**

ShadowShield is a local-first endpoint AI Data Loss Prevention (DLP) and AI governance system designed for macOS browser and VS Code developer workflows. All detection, risk scoring, policy evaluation, and UTF-8 redaction execute deterministically on the local device in Rust without external cloud DLP dependencies.

---

## Table of Contents

1. [Project Overview & Problem Statement](#1-project-overview--problem-statement)
2. [Security Objectives & Core Features](#2-security-objectives--core-features)
3. [Supported Platforms](#3-supported-platforms)
4. [System Architecture](#4-system-architecture)
5. [Core Workflows](#5-core-workflows)
6. [AI Governance & DLP Pipeline](#6-ai-governance--dlp-pipeline)
7. [End-User Installation (macOS Desktop App)](#7-end-user-installation-macos-desktop-app)
8. [First-Time Integration Setup](#8-first-time-integration-setup)
9. [Developer Build & Testing Instructions](#9-developer-build--testing-instructions)
10. [Security & Privacy Limitations](#10-security--privacy-limitations)
11. [Release Information, License & Contributors](#11-release-information-license--contributors)

---

## 1. Project Overview & Problem Statement

Modern engineering teams rely on browser-based generative AI tools (ChatGPT, Claude, Gemini) and IDE AI assistants (GitHub Copilot in VS Code). Pasting API keys, database credentials, private cryptographic keys, payment card numbers, or regulated PII into prompts exposes sensitive secrets to third-party SaaS model providers.

Existing network proxies and OS-wide agents often break TLS pinning, ship raw prompts to external DLP SaaS endpoints, or provide zero integration with interactive editor workflows. ShadowShield solves this **locally** before prompts leave the client:

- Browser submissions are intercepted cleanly at the DOM composer layer and inspected via Chrome stdio Native Messaging.
- VS Code prompts are composed and inspected in a controlled full-context multi-turn workflow before model dispatch via `vscode.lm`.
- A standalone macOS application (`ShadowShield.app`) unifies sidecar lifecycle management, client presence monitoring, and guided setup without requiring terminal commands.

---

## 2. Security Objectives & Core Features

- **Local-Only Inspection:** Zero external cloud DLP calls; prompts stay transient in local memory.
- **Deterministic & Explainable Risk Engine:** 15 deterministic detectors (credentials, keys, tokens, PII, network identifiers), checksum/context validation modifiers, max-severity risk scoring, and deterministic policy actions (`Allow`, `Coach`, `Redact`, `Block`).
- **Orthogonal AI Governance & DLP:** AI service access classification (`Approved`, `Restricted`, `Blocked`, `Unknown`) is evaluated before DLP inspection, while even approved services (`github_copilot`) remain subject to full DLP redaction and blocking (`ADR-007`).
- **Secure VS Code Multi-Turn Conversations:** Full-context inspection across all prior turns and the active prompt, canonical SHA-256 payload hashing, frozen `authorizedMessages`, exact Copilot model selection (rejecting dynamic `auto` routing), single-use dispatch authorization, at-most-once model dispatch, and safe Markdown rendering.
- **Unified macOS Control Center (`ShadowShield.app`):** Resizable control center + menu-bar tray with bundled sidecars, safe process lifecycle (`flock` + UID/executable verification), live M8 client presence monitoring (`Connected`, `Degraded`, `Stale`, `Disconnected`, `Unknown`), guided Chrome/VS Code setup, Launch All, and non-sensitive settings.
- **Fail-Closed Guarantee:** If the VS Code extension cannot authenticate or complete inspection over UDS IPC, dispatch is blocked. Browser Native Messaging enforces independently and fails closed when disconnected.

---

## 3. Supported Platforms

| Target / Environment | v2.0.0 Status | Notes |
|---|---|---|
| **macOS 12.0+ (Apple Silicon `aarch64`)** | **Primary Verified Target** | Standalone `ShadowShield.app` and `ShadowShield_2.0.0_aarch64.dmg` validated locally on Apple Silicon macOS. |
| **macOS (Intel `x86_64`)** | Architectural Support / Untested | Sidecar paths and target triples are supported in Rust/Tauri, but only `aarch64-apple-darwin` bundles were built and verified for v2.0.0. |
| **Linux (`x86_64-unknown-linux-gnu`)** | CI Build & Test Verified | Core Rust crates (`SO_PEERCRED` / `O_NONBLOCK`), JS/TS packages, and non-macOS desktop checks compile and pass on Ubuntu CI; Linux desktop installers are deferred. |
| **Windows / Docker** | Deferred | Planned for post-v2.0.0 work; no Windows installer or container release is included in v2.0.0. |

---

## 4. System Architecture

ShadowShield v2.0.0 separates **stdio Chrome Native Messaging** from the **AF_UNIX desktop/IDE inspection daemon**, ensuring Chrome inspection works independently even if `shadowshield-agent` is stopped:

```text
+----------------------------------------------------------------------------------+
| USER OS SESSION (Same UID)                                                       |
|                                                                                  |
|  +---------------------------+      stdio Native Messaging      +--------------+ |
|  | Google Chrome Extension   | <==============================> | shadowshield | |
|  | MV3 (chatgpt / claude /   |   (independent V1 host process)  | -native-host | |
|  | gemini adapters)          |                                  +------+-------+ |
|  +---------------------------+                                         |         |
|                                               optional best-effort     |         |
|                                               UDS presence (Register/  |         |
|  +---------------------------+                Heartbeat/Unregister)    |         |
|  | VS Code Extension         |   AF_UNIX UDS + 0600 auth.token         v         |
|  | (Protected Composer UI)   | <==============================> +--------------+ |
|  +---------------------------+   agent.sock (0700 run dir)      | shadowshield | |
|                                                                 |    -agent    | |
|  +---------------------------+   AF_UNIX UDS + 0600 auth.token  |  (Rust UDS   | |
|  | ShadowShield Desktop      | <==============================> |   Engine &   | |
|  | (ShadowShield.app / Tauri)|   Health + GetClientStatus       |  Presence)   | |
|  +---------------------------+                                  +--------------+ |
+----------------------------------------------------------------------------------+
```

| Component | Path | Purpose |
|---|---|---|
| **`shadowshield-agent`** | [`apps/agent/`](apps/agent) | Headless AF_UNIX daemon (`~/Library/Application Support/ShadowShield/run/agent.sock`) serving `Authenticate -> Hello -> Health / EvaluateAiAccess / Inspect / RegisterClient / ClientHeartbeat / UnregisterClient / GetClientStatus`. |
| **`shadowshield-native-host`** | [`apps/agent/src/bin/shadowshield-native-host.rs`](apps/agent/src/bin/shadowshield-native-host.rs) | Standalone stdio Native Messaging host launched by Chrome (`run_host_mode()`) plus best-effort UDS browser presence reporter. |
| **Core Security Crates** | [`crates/core/`](crates/core), [`crates/detectors/`](crates/detectors), [`crates/protocol/`](crates/protocol) | `Inspector`, 15 deterministic detectors, risk scoring, `AiServiceRegistry`, `PolicyEngine`, UTF-8 byte-offset `RedactionEngine`, and frozen IPC v1 schemas. |
| **VS Code Extension** | [`apps/vscode/`](apps/vscode) | Controlled conversational AI prompt composer enforcing multi-turn full-context DLP and exact GitHub Copilot model binding (`shadowshield.vsix`). |
| **Desktop Control Center** | [`apps/desktop/`](apps/desktop) | Tauri v2 macOS application bundling sidecars (`shadowshield-agent`, `shadowshield-native-host`), `shadowshield.vsix`, Chrome extension distribution, and NM template. |
| **Chrome Extension** | [`apps/extension/`](apps/extension) | Manifest V3 extension intercepting ChatGPT (`chatgpt.com`), Claude (`claude.ai`), and Gemini (`gemini.google.com`) submissions. |

---

## 5. Core Workflows

### Browser Protection Workflow (Chrome MV3)
1. Content script adapters observe submission events on `https://chatgpt.com/*`, `https://claude.ai/*`, and `https://gemini.google.com/*`.
2. Pending composer content is sent over Chrome's MV3 runtime messaging to the background service worker, which connects via `chrome.runtime.connectNative("com.shadowshield.agent")` to `shadowshield-native-host`.
3. `shadowshield-native-host` performs `EvaluateAiAccess` and `Inspect` locally in Rust and returns a sanitized `InspectionResult` (`Allow`, `Coach`, `Redact`, or `Block`).
4. Before resuming submission, the adapter re-checks that the composer text did not mutate while inspection was in flight (discarding stale decisions if edited).
5. When `shadowshield-agent` is also running, `shadowshield-native-host` reports Browser presence over UDS best-effort without tying MV3 service-worker lifetime to background polling.

### VS Code Secure Conversation Workflow
1. User opens the **ShadowShield: Prompt Composer** panel, chooses an explicit Copilot model (dynamic `auto` routing is disallowed; switching models requires **New Chat**), and submits a message.
2. All prior in-memory turns plus the new prompt are deterministically serialized (`[[SHADOWSHIELD_TURN_...]]`) and verified against exact model token (`countTokens()`) and size limits with zero silent truncation.
3. The extension executes authenticated UDS IPC (`EvaluateAiAccess` -> `Inspect`), confirming `github_copilot` approval and scanning the full outbound sequence.
4. For `Redact`, sensitive spans are redacted in-place (prior turns rewrite cleanly in memory); for `Coach`, the user must confirm before proceeding; for `Block`, submission halts.
5. An in-memory single-use authorization ticket binds the canonical SHA-256 payload hash, selected `modelId`, conversation epoch, and `CancellationToken` to frozen `authorizedMessages`, consuming `response.text` at most once and rendering untrusted Markdown safely.

### Desktop Control Center (`ShadowShield.app`)
- Opens as a resizable desktop window (`880×680`, minimum `360×460`) backed by a persistent macOS menu-bar tray icon and single-instance `desktop.lock`.
- Starts or reuses `shadowshield-agent` cleanly via `AgentManager`, requires explicit confirmation + lock/UID/executable verification before stopping an externally launched daemon, rotates `auth.token` on restart, and stops Desktop-managed agents on Quit.
- Displays live `Browser Extension` and `IDE Extension` presence (`Connected (N)`, `Degraded`, `Stale`, `Disconnected`, `Unknown`) using server heartbeats (`15s` interval, `45s` stale threshold, `120s` cleanup).

---

## 6. AI Governance & DLP

1. **Stage 1 — AI Access Evaluation (`EvaluateAiAccess`):** Default `Policy` mode approves `github_copilot` (`ADR-007`) while classifying unregistered services as `Unknown` (`Coach`) or enforcing `Blocked` services before DLP runs.
2. **Stage 2 — 15 Deterministic Detectors (`crates/detectors`):** Aadhaar (Verhoeff), AWS keys, database connection credentials, email addresses, GitHub tokens, Google API keys, IPv4, IPv6, JWTs, PAN, payment cards (Luhn), phone numbers, PEM private keys, Slack tokens, and Stripe keys.
3. **Stage 3 — Risk Scoring & Policy Mapping (`crates/core`):**
   - Base severities (`Low: 10`, `Medium: 30`, `High: 60`, `Critical: 90`) + validation modifiers (`+0/+5/+8/+10`), aggregated by **maximum individual detection score** (clamped `0..=100`).
   - Thresholds: `0–24 Low` -> `Allow`, `25–49 Medium` -> `Coach`, `50–79 High` -> `Redact`, `80–100 Critical` -> `Block`.
4. **Stage 4 — Redaction (`RedactionEngine`):** Right-to-left UTF-8 boundary-checked replacement with deterministic overlap merging into canonical placeholders (`[REDACTED:<KIND>]` or `[REDACTED:SENSITIVE_DATA]`).

---

## 7. End-User Installation (macOS Desktop App)

End users do **not** need Rust, Cargo, Node.js, or `pnpm`.

1. Open **`ShadowShield_2.0.0_aarch64.dmg`** and drag **`ShadowShield.app`** to **`Applications`**.
2. Launch **`ShadowShield.app`** from `Applications`.
   - **Ad-Hoc Signed / Local Release Gatekeeper Note:** `ShadowShield.app` v2.0.0 is ad-hoc signed (`codesign` identity `-` via Tauri bundle configuration), **not** Apple Developer ID signed or notarized. If macOS Gatekeeper warns on first launch, right-click (Control-click) **`ShadowShield.app` -> Open** (or approve in **System Settings -> Privacy & Security -> Open Anyway**). **Do not** disable Gatekeeper globally (`spctl --master-disable`).
3. Confirm **`Core Agent: Running`** and **`IPC Readiness: Authenticated`** on the **Overview** tab (or click **Start Agent**).

See the complete **[User Installation & Uninstallation Guide](docs/releases/v2-installation-guide.md)** for full walkthrough steps, troubleshooting, and safe cleanup.

---

## 8. First-Time Integration Setup

Inside **`ShadowShield.app` -> Integrations**:

1. **Visual Studio Code Extension:**
   - Ensure VS Code (`code` CLI in PATH) and GitHub Copilot access are available.
   - Click **Install Bundled VSIX Extension** (installs the packaged `shadowshield.vsix` from app resources).
   - Click **Open VS Code**, open **ShadowShield -> Prompt Composer**, select a Copilot model, and grant VS Code LM consent on first prompt.
2. **Google Chrome Browser Extension:**
   - Click **Open `chrome://extensions/`**, enable **Developer mode**, click **Load unpacked**, and select the bundled `chrome-extension` folder path displayed in the **Integrations** tab.
   - Copy the generated 32-character Chrome Extension ID (`a`–`p`), paste it into ShadowShield, and click **Install / Repair Native Host**.
3. **Launch All & Verify Presence:**
   - Return to **Overview**, click **Launch All** (or open Chrome/VS Code manually), and verify live **Browser Extension** and **IDE Extension** presence transitions cleanly to `Connected`.

---

## 9. Developer Build & Testing Instructions

### Prerequisites
- macOS 12.0+ (`aarch64` verified), Rust toolchain (`cargo`, `rustc`, `rustfmt`, `clippy`), Node.js `22+`, `pnpm` `12+`, and `zip`.

### Install & Build From Source
```bash
pnpm install --frozen-lockfile

# Build release Rust agent & native host
cargo build --workspace --release

# Build extension bundles, VSIX, and stage Tauri v2 desktop bundle + DMG
./scripts/prepare-desktop-resources.sh --release
pnpm --dir apps/desktop tauri build
```

### Official Verification Gates
```bash
# Rust workspace
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
cargo build --workspace --release

# Browser extension, VS Code extension & VSIX, Desktop UI
pnpm --dir apps/extension test && pnpm --dir apps/extension typecheck && pnpm --dir apps/extension lint && pnpm --dir apps/extension build
pnpm --dir apps/vscode test && pnpm --dir apps/vscode typecheck && pnpm --dir apps/vscode build && pnpm --dir apps/vscode package:vsix
pnpm --dir apps/desktop test && pnpm --dir apps/desktop typecheck && pnpm --dir apps/desktop lint && pnpm --dir apps/desktop build

# Desktop Rust crate (after ./scripts/prepare-desktop-resources.sh)
cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --all -- --check
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

### Safe Development Helpers
- Verify agent readiness or start dev UI: `./scripts/start-dev-macos.sh [--verify-only | --desktop]`
- Dev Chrome NM registration: `./scripts/setup-native-host-macos.sh <CHROME_EXTENSION_ID>`

---

## 10. Security & Privacy Limitations

- **Same-User Threat Model:** UDS authentication relies on `0700`/`0600` POSIX DAC, `getpeereid` / `SO_PEERCRED` same-UID peer validation, and a `0600` 256-bit `auth.token`. It **does not** perform Apple Designated Requirement code-signing attestation across processes running under the same user UID.
- **Controlled Surfaces Only:** ShadowShield enforces prompts submitted through Chrome on supported sites (`chatgpt.com`, `claude.ai`, `gemini.google.com`) and the ShadowShield VS Code Prompt Composer. It does **not** perform OS-wide network MITM TLS interception or hook VS Code's native Copilot Chat panel.
- **Text-Only Prompt Inspection:** File attachments, images, and audio inputs are outside v2.0.0 inspection scope.
- **Ephemeral In-Memory History:** VS Code multi-turn conversation state is never written to disk; closing or reloading the webview clears history.
- **Standalone Response DLP Out of Scope:** Model responses are inspected when re-submitted as outbound turn context in multi-turn conversations, not as an independent inbound response firewall.
- **Ad-Hoc Signed Local Evaluation Artifacts:** `ShadowShield.app` (and bundled executables) are ad-hoc signed without an Apple Developer ID certificate or Apple notarization, and `ShadowShield_2.0.0_aarch64.dmg` is an unnotarized disk image rejected by Gatekeeper (`spctl`) without explicit user approval; they are **not** enterprise production certified.

---

## 11. Release Information, License & Contributors

- **Version:** `2.0.0` (IPC Protocol Version: `1` — wire-compatible across all components)
- **Key Documentation:**
  - [User Installation & Uninstallation Guide](docs/releases/v2-installation-guide.md)
  - [ShadowShield v2.0.0 Release Notes](docs/releases/v2.0.0-release-notes.md)
  - [v2.0.0 Release Candidate Scope](docs/releases/v2-release-candidate.md)
  - [Unified IPC Contract (v1)](docs/v2/IPC_CONTRACT.md)
  - [Architecture Decisions (`docs/decisions/`)](docs/decisions/)
- **Contributors:**
  - **Krish** — Rust core security engine, detectors, IPC daemon, Chrome native host, CI, and v2.0.0 release maintenance
  - **Khushi (`khushi2180`)** — VS Code controlled prompt composer extension (`apps/vscode`)
  - **Keshav (`keshavgoyal21`)** — Desktop tray and UI monitor foundation (`apps/desktop`)
- **License:** No open-source license file (`LICENSE`) is currently present in this repository. All rights remain reserved by the repository authors until an explicit license is added.
