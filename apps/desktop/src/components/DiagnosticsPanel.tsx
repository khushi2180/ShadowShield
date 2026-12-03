import React from 'react';
import { DesktopDiagnostics } from '../types/control';

export interface DiagnosticsPanelProps {
  diagnostics: DesktopDiagnostics | null;
  busy: boolean;
  onRefreshDiagnostics: () => void;
}

export const DiagnosticsPanel: React.FC<DiagnosticsPanelProps> = ({
  diagnostics,
  busy,
  onRefreshDiagnostics,
}) => {
  return (
    <section className="ss-panel-stack" aria-label="System diagnostics">
      <div className="ss-panel-toolbar">
        <h2 className="ss-section-title">Local Diagnostics (Sanitized)</h2>
        <button
          type="button"
          className="ss-btn ss-btn--primary"
          disabled={busy}
          onClick={onRefreshDiagnostics}
        >
          {busy ? 'Checking...' : 'Run Diagnostics'}
        </button>
      </div>

      {!diagnostics ? (
        <div className="ss-card">
          <p className="ss-card-desc">Collecting sanitized local system diagnostics...</p>
        </div>
      ) : (
        <div className="ss-card">
          <dl className="ss-kv-list">
            <div className="ss-kv-row">
              <dt>Agent Executable</dt>
              <dd>
                {diagnostics.agent_binary_available
                  ? `Available (${diagnostics.agent_binary_source})`
                  : 'Missing'}
              </dd>
            </div>
            <div className="ss-kv-row">
              <dt>Native Host Executable</dt>
              <dd>
                {diagnostics.native_host_binary_available
                  ? `Available (${diagnostics.native_host_binary_source})`
                  : 'Missing'}
              </dd>
            </div>
            <div className="ss-kv-row">
              <dt>IPC Socket</dt>
              <dd>{diagnostics.runtime_socket_present ? 'Present' : 'Absent'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Auth Token File</dt>
              <dd>{diagnostics.auth_token_present ? 'Present (Protected)' : 'Absent'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Agent Health</dt>
              <dd>{diagnostics.agent_state}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Authenticated IPC</dt>
              <dd>{diagnostics.ipc_authenticated ? 'Authenticated' : 'Disconnected'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Inspection Engine</dt>
              <dd>{diagnostics.inspection_engine_available ? 'Ready' : 'Unavailable'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Client Presence Capability</dt>
              <dd>{diagnostics.client_presence_supported ? 'Supported (M8+)' : 'Unavailable / Legacy'}</dd>
            </div>
            <div className="ss-kv-row">
              <dt>Chrome Native Messaging</dt>
              <dd>
                {diagnostics.chrome_installed
                  ? diagnostics.native_messaging_ready
                    ? 'Configured'
                    : 'Not Configured'
                  : 'Chrome Not Detected'}
              </dd>
            </div>
            <div className="ss-kv-row">
              <dt>VS Code Extension</dt>
              <dd>
                {diagnostics.vscode_installed
                  ? diagnostics.vscode_extension_installed === true
                    ? 'Installed'
                    : diagnostics.vscode_extension_installed === false
                      ? 'Not Installed'
                      : 'CLI Unavailable'
                  : 'VS Code Not Detected'}
              </dd>
            </div>
            <div className="ss-kv-row">
              <dt>Last Error Category</dt>
              <dd>{diagnostics.last_error_category ?? 'None'}</dd>
            </div>
            {diagnostics.last_error_message && (
              <div className="ss-kv-row">
                <dt>Last Error Detail</dt>
                <dd>{diagnostics.last_error_message}</dd>
              </div>
            )}
          </dl>
          <p className="ss-scope-disclaimer">
            Diagnostics display local health states only. Auth tokens, prompts, responses, and raw
            IPC frames are never stored or shown. Browser Native Messaging enforcement continues
            independently even if presence monitoring is unavailable.
          </p>
        </div>
      )}
    </section>
  );
};
