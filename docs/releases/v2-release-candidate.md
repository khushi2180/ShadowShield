# ShadowShield v2.0.0 — Release Candidate Notes & Scope (macOS)

**Product Version:** `2.0.0`
**Target Platform:** macOS 12.0+ (Verified on Apple Silicon `aarch64`; Intel `x86_64` supported architecturally; Windows & Docker deferred post-v2.0.0)
**IPC Protocol:** Frozen Contract V1 ([`docs/v2/IPC_CONTRACT.md`](../v2/IPC_CONTRACT.md))
**User Setup Guide:** [`docs/releases/v2-installation-guide.md`](v2-installation-guide.md)
**GitHub Release Notes:** [`docs/releases/v2.0.0-release-notes.md`](v2.0.0-release-notes.md)

---

## 1. Architecture Summary

- **Headless Inspection Daemon (`shadowshield-agent`):** Listens on `~/Library/Application Support/ShadowShield/run/agent.sock` (`0700` dir, `0600` socket + `0600` 256-bit `auth.token`, single-instance `flock`, same-UID `getpeereid` on macOS / `SO_PEERCRED` on Linux CI). Runs 15 deterministic detectors, risk scoring, AI governance (`Policy` mode default with `github_copilot` approved per ADR-007), UTF-8 byte-offset `RedactionEngine`, and M8 presence tracking (`15s` heartbeat, `45s` stale threshold, `120s` expired cleanup).
- **VS Code Extension (`apps/vscode`, `2.0.0`):** Protected conversational UI with in-memory multi-turn history, full-context framing and byte-accurate redaction write-back, exact model selection (blocking dynamic `auto` routing), token budget enforcement (`countTokens`), canonical SHA-256 payload hashes, safe untrusted Markdown rendering, single-access `response.text` streaming, and native VS Code cancellation. Packaged reproducibly as `shadowshield-vscode-2.0.0.vsix` (and bundled inside desktop resources as `shadowshield.vsix`).
- **Desktop Control Center & Bundled Launcher (`apps/desktop`, `2.0.0`):** Tauri v2 resizable control center + macOS accessory tray bundling release sidecar binaries (`shadowshield-agent`, `shadowshield-native-host`) and packaged extension artifacts (`shadowshield.vsix`, Chrome extension distribution bundle, Native Messaging template), managing safe single-instance daemon startup/restart/confirmation-gated external stop, Launch All orchestration, sanitized diagnostics, and non-sensitive settings (`desktop-settings.json`, optional macOS Login LaunchAgent disabled by default with `launchctl bootout` cleanup).
- **Chrome V1 Extension & Native Host (`apps/extension`, `shadowshield-native-host`, `2.0.0`):** Runs independently over Chrome's stdio Native Messaging pipe (`run_host_mode()`); does **not** share the UDS daemon inspection path. Reports optional best-effort Browser presence to `shadowshield-agent` over authenticated UDS when active, while preserving offline V1 stdio inspection if the daemon is stopped.

---

## 2. Known Security & Functional Limitations

1. **GitHub Copilot Default Registry Scope:** Only `github_copilot` is pre-approved in `AiServiceRegistry`; other service IDs isolate to `Coach` or `Block`.
2. **Claude Web Extension Live Limits:** Automated DOM/controller suites cover Chrome ChatGPT, Claude, and Gemini adapters, whereas live authenticated browser session validation for external `claude.ai` accounts depends on maintainer login sessions.
3. **Controlled VS Code Composer Only (No Arbitrary IDE Interception):** ShadowShield enforces prompts submitted through its controlled VS Code webview; VS Code's native built-in Copilot Chat extension is not intercepted at OS/network level.
4. **Assistant Output Scope:** Assistant responses are **reinspected in full outbound context** before reuse on subsequent turns; ShadowShield V2 does **not** claim general standalone assistant-output DLP filtering.
5. **Text-Only Prompt Context:** File attachments, images, and voice/audio inputs are outside V2 DLP inspection scope.
6. **In-Memory Conversation State Only:** VS Code conversation history is strictly ephemeral in-memory per webview instance with zero persistence across restarts.
7. **Same-User Threat Boundary, Presence Scope & Code Signing:** MVP same-UID clients share filesystem read permissions for `0600` `auth.token` (no Apple Designated Requirement binary attestation); client presence verifies authenticated same-UID extension registrations rather than OS binary signatures or arbitrary unmonitored tabs/IDE panels. `ShadowShield.app` is ad-hoc signed (`codesign` identity `-`, sealing nested executables and resources), and neither Apple Developer ID code signing nor Apple notarization has been performed; binaries are local evaluation macOS release candidates only and are not enterprise production certified.
