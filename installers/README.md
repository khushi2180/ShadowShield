# ShadowShield Native Messaging Installation

This directory contains Native Messaging host manifest templates for Chrome / Chromium integrations.

## macOS (ShadowShield v2.0.0)

**Recommended (End Users):** Open `ShadowShield.app` -> **Integrations** tab, enter your 32-character Chrome Extension ID, and click **Install / Repair Native Host**. ShadowShield validates the ID format and writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json` pointing to the bundled `shadowshield-native-host` binary automatically.

**Manual / Developer Setup:**
1. Run the helper script with your unpacked Chrome Extension ID:
   ```bash
   ./scripts/setup-native-host-macos.sh <CHROME_EXTENSION_ID>
   ```
   Or edit `installers/macos/native-messaging/com.shadowshield.agent.json` so `"path"` points to the absolute executable path of `shadowshield-native-host` (NOT `shadowshield-agent`), and `"allowed_origins"` includes `"chrome-extension://<CHROME_EXTENSION_ID>/"`.
2. Copy the manifest to:
   ```bash
   ~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json
   ```

## Windows (Deferred / Post-v2.0.0)

`installers/windows/native-messaging/com.shadowshield.agent.json` is retained as a future template only. Windows installers and runtime distribution are not part of ShadowShield v2.0.0.
