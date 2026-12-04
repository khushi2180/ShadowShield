# Inspection Pipeline

Prompt inspection in ShadowShield executes locally and deterministically inside `shadowshield-core` (`Inspector`) using the 15 registered detectors in `shadowshield-detectors`:

```text
AiAccessPolicy Check (EvaluateAiAccess)
        │  (Block short-circuits before content inspection)
        ▼
InspectionRequest (SensitiveText)
        │
        ▼
     Inspector
        │
        ▼
  DetectorRegistry (15 deterministic detectors)
        │
        ▼
    Detections[] (category, kind, confidence, validation, UTF-8 byte location)
        │
        ▼
     RiskEngine (severity base + validation modifier, max-score 0..=100 -> Low/Medium/High/Critical)
        │
        ▼
    PolicyEngine (Low->Allow, Medium->Coach, High->Redact, Critical->Block)
        │
        ▼
  RedactionEngine (right-to-left UTF-8 placeholder replacement when Redact/sanitized output needed)
        │
        ▼
 InspectionResult (sanitized findings, risk, action, optional redacted content)
```

## Components

- **`AiServiceRegistry` & `AiAccessPolicy`:** Evaluates AI service identity (`github_copilot` approved by default per `ADR-007`; `Unknown` defaults to `Coach` in `Policy` mode). Approved identity never bypasses DLP content scanning.
- **`DetectorRegistry` (`crates/detectors`):** Runs all 15 stateless detectors (`aadhaar`, `aws`, `database`, `email`, `github`, `google`, `ipv4`, `ipv6`, `jwt`, `pan`, `payment_card`, `phone`, `private_key`, `slack`, `stripe`) without filesystem, network, or telemetry access.
- **`RiskEngine` (`crates/core`):** Computes base severity (`10/30/60/90`) plus validation modifier (`+0/+5/+8/+10`), taking the maximum single detection score clamped to `0..=100`.
- **`PolicyEngine` (`crates/core`):** Deterministically maps risk levels (`0–24 Low -> Allow`, `25–49 Medium -> Coach`, `50–79 High -> Redact`, `80–100 Critical -> Block`).
- **`RedactionEngine` (`crates/core/src/redaction`):** Merges overlaps deterministically and rewrites byte spans right-to-left after strict UTF-8 char-boundary checks.
- **M8 Client Presence (`apps/agent/src/ipc/presence.rs`):** Tracked on `shadowshield-agent` alongside inspection without weakening fail-closed inspection paths (`15s` client heartbeat interval, `45s` stale threshold, `120s` expired-session eviction).
