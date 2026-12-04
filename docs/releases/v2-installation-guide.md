# ShadowShield v2.0.0 — macOS Installation & User Guide

Welcome to **ShadowShield v2.0.0**, a local-first AI Data Loss Prevention (DLP) and AI governance suite for macOS browser and VS Code developer workflows.

---

## 1. System Requirements

- **Hardware / Architecture:** **Apple Silicon (`aarch64` / M-series) Mac** (verified release artifact target).
- **Operating System:** **macOS 12.0 or later**.
- **Google Chrome:** Installed in `/Applications/Google Chrome.app` (or `~/Applications/Google Chrome.app`) for Browser DLP enforcement (`chatgpt.com`, `claude.ai`, `gemini.google.com`).
- **Visual Studio Code:** Installed with the `code` CLI in PATH (via VS Code Command Palette -> `Shell Command: Install 'code' command in PATH`) for IDE integration.
- **GitHub Copilot Subscription & Extension:** Active GitHub Copilot authentication inside VS Code (`vscode.lm`) is required for live model dispatch in the ShadowShield Prompt Composer.
- *(End users do **not** need Rust, Cargo, Node.js, or `pnpm`.)*

---

## 2. Installing `ShadowShield.app`

1. Download **`ShadowShield_2.0.0_aarch64.dmg`** from the release distribution.
2. Double-click the `.dmg` to mount it, then drag **`ShadowShield.app`** into **`Applications`**.
3. Launch **`ShadowShield.app`** from **`Applications`** (or Spotlight).
   - **Ad-Hoc Signed Evaluation Build — First-Launch Gatekeeper Notice:** ShadowShield v2.0.0 is distributed as an ad-hoc signed, unnotarized local evaluation build (no Apple Developer ID certificate). If macOS Gatekeeper displays *"ShadowShield.app cannot be opened because the developer cannot be verified"*:
     - **Recommended:** Right-click (or Control-click) **`ShadowShield.app` -> Open -> Open** in Finder, OR open **System Settings -> Privacy & Security** and click **Open Anyway**.
     - **Never** disable Gatekeeper system-wide (do not run `spctl --master-disable`).

---

## 3. Starting the Security Engine & Configuring Integrations

### Step 1: Verify or Start the Core Security Agent
1. Open the **Overview** tab inside the ShadowShield Control Center.
2. With `Auto-start security agent on app launch` enabled by default in **Settings**, ShadowShield automatically starts its bundled `shadowshield-agent` sidecar and authenticates over AF_UNIX IPC.
3. Verify the status banner shows **`ShadowShield Active (Core Ready)`** and tiles display:
   - **Core Agent:** `Running`
   - **Inspection Engine:** `Core Ready`
   - **IPC Readiness:** `Authenticated`
   - Header badge: `Agent v2.0.0` • `IPC v1`
   If needed, click **Start Agent**.

### Step 2: Configure Google Chrome Integration
1. Switch to the **Integrations** tab.
2. Click **Open `chrome://extensions/`** in the Chrome Integration card.
3. In Chrome, toggle **Developer mode** ON (top right), click **Load unpacked**, and select the bundled `chrome-extension` resource path shown in ShadowShield (`.../ShadowShield.app/Contents/Resources/chrome-extension`).
4. Copy the generated 32-character Extension ID (`a`–`p`) displayed under the loaded **ShadowShield** extension card.
5. Paste that 32-character ID into ShadowShield's **Chrome Extension ID** field and click **Install / Repair Native Host**.
6. ShadowShield validates the ID and writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json` pointing to the bundled `shadowshield-native-host` executable inside `ShadowShield.app`.

### Step 3: Install the Bundled VS Code Extension
1. Make sure VS Code's `code` CLI is available (`Shell Command: Install 'code' command in PATH` inside VS Code if needed).
2. In the **Integrations** tab under **VS Code Extension**, click **Install Bundled VSIX Extension**.
3. ShadowShield installs `shadowshield.vsix` (`shadowshield.shadowshield-vscode` v2.0.0) packaged inside `ShadowShield.app`.

### Step 4: Launch All & Verify Live Client Presence
1. Return to the **Overview** tab and click **Launch All** (or open Chrome and VS Code individually).
2. In VS Code, open the **ShadowShield** activity-bar view (**Prompt Composer**).
3. In ShadowShield's **Overview** tab -> **Protected Surfaces**, verify:
   - **IDE Extension:** `Connected (1 active)` when the VS Code extension is running and registered.
   - **Browser Extension:** `Connected (N active)` while Chrome's Native Messaging host is connected to Chrome (for example after submitting a check on `chatgpt.com`, `claude.ai`, or `gemini.google.com`).
4. In VS Code Prompt Composer, choose an explicit Copilot model (`auto` routing is intentionally blocked), type a prompt, and grant VS Code LM access consent on the first request.

---

## 4. Troubleshooting

- **macOS Gatekeeper blocks launch:** Right-click `ShadowShield.app` in Finder and choose **Open**, or click **Open Anyway** in **System Settings -> Privacy & Security**.
- **Agent fails to start (`agent_binary_missing` / `startup_timeout` / `duplicate_lock_busy`):**
  - Ensure `ShadowShield.app` is intact inside `Applications` (not running partially from inside a temporary `.dmg` mount).
  - Open **Diagnostics** and inspect **Socket Present** and **Auth Token**. If an external agent was previously launched from a terminal, click **Stop Agent** and confirm external daemon termination, or click **Restart Agent**.
- **Missing Chrome integration or Native Host errors:**
  - Verify Developer Mode is ON in `chrome://extensions/` and the unpacked extension ID matches the 32-character `[a-p]` ID configured in `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json`.
  - Click **Install / Repair Native Host** in the **Integrations** tab and reload the unpacked extension in Chrome.
  - Note: Chrome DLP runs through `shadowshield-native-host` independently of `shadowshield-agent` daemon status, so Chrome continues protecting even if `shadowshield-agent` is offline.
- **VS Code extension installation fails (`code` CLI not found):**
  - Open VS Code, press `Cmd+Shift+P`, run **`Shell Command: Install 'code' command in PATH`**, then retry **Install Bundled VSIX Extension** (or run `code --install-extension /Applications/ShadowShield.app/Contents/Resources/shadowshield.vsix --force`).
- **Copilot authentication / model consent errors (`blocked` / `consent`):**
  - Verify GitHub Copilot Chat is signed into GitHub inside VS Code and active.
  - Ensure an explicit Copilot model is selected in the Prompt Composer model selector (dynamic `auto` models are rejected; click **New Chat** if switching models).
  - Never click away or deny VS Code's one-time Language Model authorization prompt; if denied previously, re-authorize Copilot LM access in VS Code.
- **Browser or IDE client shows `Disconnected`, `Stale`, or `Unknown (unmonitored)`:**
  - Closing VS Code triggers immediate `UnregisterClient` -> **`Disconnected`**. Reopening VS Code re-registers within 15s -> **`Connected`**.
  - `Browser Extension` shows `Disconnected` when Chrome terminates the MV3 idle service worker / native host port (Chrome MV3 shuts down idle workers automatically after inactivity and reconnects immediately on next prompt submission).
  - `Stale` indicates missed heartbeats (`> 45s`, expired at `120s`); check that the host/extension is not frozen and trigger a health refresh or reopen the client view.
  - `Unknown (unmonitored)` appears when `Core Agent` is `Offline` or an older protocol host lacks `client_presence`.
- **Recovering after an agent crash or restart:**
  - Click **Restart Agent** on the **Overview** tab. ShadowShield rotates `auth.token` cleanly; both VS Code (`RealIpcClient`) and Desktop Control Center detect the reconnect, re-read `auth.token`, and re-register live state without corrupting multi-turn safety (`dispatch` still fails closed mid-flight).

---

## 5. Safe Uninstallation

Remove **only ShadowShield-specific files** (do **not** delete `~/Library/Application Support/Google/Chrome` or `~/Library/Application Support/Code`):

1. **Quit ShadowShield:** Click the ShadowShield menu-bar tray icon -> **Quit** (stops any Desktop-managed `shadowshield-agent`).
2. **Disable Login Startup (if enabled):** Before deleting the app, uncheck **Launch ShadowShield at macOS login** in **Settings** — or remove only ShadowShield's plist safely:
   ```bash
   launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.shadowshield.desktop.plist" 2>/dev/null || true
   rm -f "$HOME/Library/LaunchAgents/com.shadowshield.desktop.plist"
   ```
3. **Remove Desktop Application:** Move **`/Applications/ShadowShield.app`** to Trash.
4. **Remove VS Code Extension:**
   ```bash
   code --uninstall-extension shadowshield.shadowshield-vscode
   ```
5. **Remove Chrome Extension & ShadowShield Native Messaging Manifest:**
   - Open `chrome://extensions/` and click **Remove** on **ShadowShield**.
   - Remove only ShadowShield's Native Messaging manifest:
     ```bash
     rm -f "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.shadowshield.agent.json"
     ```
6. **Remove ShadowShield Runtime & Preferences Directory:**
   ```bash
   rm -rf "$HOME/Library/Application Support/ShadowShield"
   ```
