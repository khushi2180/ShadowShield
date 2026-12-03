# ShadowShield V2 — Release Candidate Notes & Scope (macOS)

**Target Platform:** macOS 12.0+ (Apple Silicon / Intel via Unix Domain Sockets)  
**IPC Protocol:** Frozen Contract V1 ([`docs/v2/IPC_CONTRACT.md`](../v2/IPC_CONTRACT.md))

---

## 1. Architecture Summary

- **Headless Inspection Daemon (`shadowshield-agent`):** Listens on `~/Library/Application Support/ShadowShield/run/agent.sock` (`0700` dir, `0600` socket + `0600` 256-bit `auth.token`, single-instance `flock`, `getpeereid` same-UID peer check). Runs 15 deterministic detectors, risk scoring, AI governance (`Policy` mode default with `github_copilot` approved per ADR-007), and UTF-8 byte-offset `RedactionEngine`.
- **VS Code Extension (`apps/vscode`):** Protected conversational UI with in-memory multi-turn history, full-context framing and byte-accurate redaction write-back, exact model selection (blocking dynamic `auto` routing), token budget enforcement (`countTokens`), canonical payload hashes, safe untrusted Markdown rendering, single-access `response.text` streaming, and native VS Code cancellation.
- **Desktop Tray (`apps/desktop`):** Tauri v2 read-only status monitor polling authenticated `Health` (`Online`, `Degraded`, `Stale`, `Offline`), automatic rotated-token reconnection, and macOS accessory tray lifecycle.
- **Chrome V1 Extension & Native Host (`apps/extension`, `shadowshield-native-host`):** Runs independently over Chrome's stdio Native Messaging pipe (`run_host_mode()`); does **not** share the UDS daemon process.

---

## 2. Known Security & Functional Limitations

1. **GitHub Copilot Default Registry Scope:** Only `github_copilot` is pre-approved in `AiServiceRegistry`; other service IDs isolate to `Coach` or `Block`.
2. **Claude Web Extension Live Limits:** Automated DOM/controller suites cover Chrome ChatGPT, Claude, and Gemini adapters, whereas live authenticated browser session validation for external `claude.ai` accounts depends on maintainer login sessions.
3. **Controlled VS Code Composer Only (No Arbitrary IDE Interception):** ShadowShield enforces prompts submitted through its controlled VS Code webview; VS Code's native built-in Copilot Chat extension is not intercepted at OS/network level.
4. **Assistant Output Scope:** Assistant responses are **reinspected in full outbound context** before reuse on subsequent turns; ShadowShield V2 does **not** claim general standalone assistant-output DLP filtering.
5. **Text-Only Prompt Context:** File attachments, images, and voice/audio inputs are outside V2 DLP inspection scope.
6. **In-Memory Conversation State Only:** VS Code conversation history is strictly ephemeral in-memory per webview instance with zero persistence across restarts.
7. **Same-User Threat Boundary & Code Signing:** MVP same-UID clients share filesystem read permissions for `0600` `auth.token` (no Apple Designated Requirement binary attestation). Neither Apple Developer ID code signing nor notarization has been performed on release bundles; binaries are local/unsigned macOS release candidates only and are not enterprise production certified.
