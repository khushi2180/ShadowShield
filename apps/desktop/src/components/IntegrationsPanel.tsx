import React, { useState } from 'react';
import { isValidChromeExtensionId } from '../services/ControlCenterService';
import {
  ChromeIntegrationStatus,
  VscodeIntegrationStatus,
} from '../types/control';

export interface IntegrationsPanelProps {
  chromeStatus: ChromeIntegrationStatus | null;
  vscodeStatus: VscodeIntegrationStatus | null;
  busyAction: string | null;
  feedback: { ok: boolean; message: string } | null;
  onRefreshIntegrations: () => void;
  onInstallNativeMessaging: (extensionId: string) => void;
  onOpenChromeExtensions: () => void;
  onOpenChrome: () => void;
  onInstallVscodeExtension: () => void;
  onOpenVscode: () => void;
}

export const IntegrationsPanel: React.FC<IntegrationsPanelProps> = ({
  chromeStatus,
  vscodeStatus,
  busyAction,
  feedback,
  onRefreshIntegrations,
  onInstallNativeMessaging,
  onOpenChromeExtensions,
  onOpenChrome,
  onInstallVscodeExtension,
  onOpenVscode,
}) => {
  const [extensionIdInput, setExtensionIdInput] = useState<string>('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const effectiveExtId =
    extensionIdInput || chromeStatus?.configured_extension_ids[0] || '';
  const busy = busyAction !== null;

  const handleInstallNm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidChromeExtensionId(effectiveExtId)) {
      setValidationError(
        'Enter a valid 32-character lowercase Chrome Extension ID (letters a–p only).',
      );
      return;
    }
    setValidationError(null);
    onInstallNativeMessaging(effectiveExtId.trim());
  };

  return (
    <section className="ss-panel-stack" aria-label="Integration setup">
      <div className="ss-panel-toolbar">
        <h2 className="ss-section-title">Browser &amp; IDE Integration Setup</h2>
        <button
          type="button"
          className="ss-btn"
          disabled={busy}
          onClick={onRefreshIntegrations}
        >
          Check Integrations
        </button>
      </div>

      {feedback && (
        <div
          className={`ss-feedback ${feedback.ok ? 'ss-feedback--ok' : 'ss-feedback--err'}`}
          role="note"
        >
          {feedback.message}
        </div>
      )}

      <div className="ss-control-grid">
        <div className="ss-card">
          <div className="ss-card-header">
            <h3 className="ss-card-title">Google Chrome (Native Messaging)</h3>
            <span className="ss-card-hint">
              {chromeStatus?.chrome_installed ? 'Chrome detected' : 'Chrome not found'}
            </span>
          </div>
          <p className="ss-card-desc">
            {chromeStatus?.status_summary ?? 'Checking Chrome configuration...'}
          </p>

          <dl className="ss-kv-list">
            <div className="ss-kv-row">
              <dt>Native Host Binary</dt>
              <dd>{chromeStatus?.native_host_binary_ready ? 'Ready' : 'Missing'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Manifest Status</dt>
              <dd>
                {chromeStatus?.manifest_valid
                  ? chromeStatus.manifest_matches_bundled_host
                    ? 'Valid (Bundled Host)'
                    : 'Points to External Host'
                  : chromeStatus?.manifest_installed
                    ? 'Needs Repair'
                    : 'Not Installed'}
              </dd>
            </div>
            <div className="ss-kv-row">
              <dt>Extension Files in Profile</dt>
              <dd>{chromeStatus?.extension_detected_in_profile ? 'Detected' : 'Not Detected'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Extension Bundle</dt>
              <dd>{chromeStatus?.extension_bundle_hint ?? 'apps/extension'}</dd>
            </div>
          </dl>

          <ol className="ss-steps-list">
            <li>Open Chrome Extensions (`chrome://extensions/`) and enable Developer Mode.</li>
            <li>Load unpacked from the bundled extension directory above, then copy the 32-character ID.</li>
            <li>Paste the Extension ID below to install or repair the Native Messaging manifest.</li>
          </ol>

          <form onSubmit={handleInstallNm} className="ss-form">
            <label htmlFor="ss-chrome-ext-id" className="ss-input-label">
              Chrome Extension ID (32 lowercase a–p characters)
            </label>
            <input
              id="ss-chrome-ext-id"
              type="text"
              className="ss-input"
              placeholder="e.g. abcdefghijklmnopabcdefghijklmnop"
              value={effectiveExtId}
              onChange={(e) => {
                setExtensionIdInput(e.target.value);
                setValidationError(null);
              }}
              spellCheck={false}
              autoComplete="off"
            />
            {validationError && <p className="ss-input-err">{validationError}</p>}
            <div className="ss-btn-row">
              <button type="submit" className="ss-btn ss-btn--primary" disabled={busy}>
                Install / Repair Native Host
              </button>
              <button
                type="button"
                className="ss-btn"
                disabled={busy}
                onClick={onOpenChromeExtensions}
              >
                Open chrome://extensions/
              </button>
              <button type="button" className="ss-btn" disabled={busy} onClick={onOpenChrome}>
                Open Chrome
              </button>
            </div>
          </form>
        </div>

        <div className="ss-card">
          <div className="ss-card-header">
            <h3 className="ss-card-title">Visual Studio Code (VSIX)</h3>
            <span className="ss-card-hint">
              {vscodeStatus?.vscode_installed ? 'VS Code detected' : 'VS Code not found'}
            </span>
          </div>
          <p className="ss-card-desc">
            {vscodeStatus?.status_summary ?? 'Checking VS Code configuration...'}
          </p>

          <dl className="ss-kv-list">
            <div className="ss-kv-row">
              <dt>VS Code CLI (`code`)</dt>
              <dd>{vscodeStatus?.cli_available ? 'Available' : 'Unavailable'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Packaged VSIX</dt>
              <dd>{vscodeStatus?.vsix_packaged ? 'Ready' : 'Missing'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>ShadowShield Extension</dt>
              <dd>
                {vscodeStatus?.extension_installed === true
                  ? 'Installed'
                  : vscodeStatus?.extension_installed === false
                    ? 'Not Installed'
                    : 'Unknown'}
              </dd>
            </div>
          </dl>

          <p className="ss-scope-disclaimer">
            Copilot language model access inside VS Code still requires explicit user consent and
            manual model selection (`auto` routing remains disabled).
          </p>

          <div className="ss-btn-row">
            <button
              type="button"
              className="ss-btn ss-btn--primary"
              disabled={busy || !vscodeStatus?.vsix_packaged || !vscodeStatus?.cli_available}
              onClick={onInstallVscodeExtension}
            >
              {busyAction === 'installVscode'
                ? 'Installing VSIX...'
                : 'Install Bundled VSIX Extension'}
            </button>
            <button type="button" className="ss-btn" disabled={busy} onClick={onOpenVscode}>
              Open VS Code
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
