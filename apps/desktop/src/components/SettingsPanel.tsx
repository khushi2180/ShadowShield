import React from 'react';
import { DesktopSettings } from '../types/control';

export interface SettingsPanelProps {
  settings: DesktopSettings | null;
  busy: boolean;
  feedback: { ok: boolean; message: string } | null;
  onUpdateSettings: (next: DesktopSettings) => void;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  settings,
  busy,
  feedback,
  onUpdateSettings,
}) => {
  if (!settings) {
    return (
      <section className="ss-panel-stack" aria-label="Application settings">
        <div className="ss-card">
          <p className="ss-card-desc">Loading desktop launcher preferences...</p>
        </div>
      </section>
    );
  }

  const toggle = (key: keyof Pick<
    DesktopSettings,
    | 'auto_start_agent'
    | 'launch_chrome_on_launch_all'
    | 'launch_vscode_on_launch_all'
    | 'remember_window_size'
    | 'launch_at_login'
  >) => {
    onUpdateSettings({
      ...settings,
      [key]: !settings[key],
    });
  };

  return (
    <section className="ss-panel-stack" aria-label="Application settings">
      <div className="ss-panel-toolbar">
        <h2 className="ss-section-title">Application Preferences</h2>
      </div>

      {feedback && (
        <div
          className={`ss-feedback ${feedback.ok ? 'ss-feedback--ok' : 'ss-feedback--err'}`}
          role="note"
        >
          {feedback.message}
        </div>
      )}

      <div className="ss-card">
        <div className="ss-settings-list">
          <label className="ss-setting-item">
            <input
              type="checkbox"
              checked={settings.auto_start_agent}
              disabled={busy}
              onChange={() => toggle('auto_start_agent')}
            />
            <span>
              <strong>Automatically start security agent when ShadowShield opens</strong>
              <small>Starts only if no healthy daemon is already running.</small>
            </span>
          </label>

          <label className="ss-setting-item">
            <input
              type="checkbox"
              checked={settings.launch_chrome_on_launch_all}
              disabled={busy}
              onChange={() => toggle('launch_chrome_on_launch_all')}
            />
            <span>
              <strong>Launch Google Chrome when Launch All is selected</strong>
              <small>Does not open Chrome unless you explicitly click Launch All.</small>
            </span>
          </label>

          <label className="ss-setting-item">
            <input
              type="checkbox"
              checked={settings.launch_vscode_on_launch_all}
              disabled={busy}
              onChange={() => toggle('launch_vscode_on_launch_all')}
            />
            <span>
              <strong>Launch Visual Studio Code when Launch All is selected</strong>
              <small>Does not submit prompts or switch AI models automatically.</small>
            </span>
          </label>

          <label className="ss-setting-item">
            <input
              type="checkbox"
              checked={settings.remember_window_size}
              disabled={busy}
              onChange={() => toggle('remember_window_size')}
            />
            <span>
              <strong>Remember desktop window size and position</strong>
              <small>Stores non-sensitive window bounds locally on this Mac.</small>
            </span>
          </label>

          <label className="ss-setting-item">
            <input
              type="checkbox"
              checked={settings.launch_at_login}
              disabled={busy}
              onChange={() => toggle('launch_at_login')}
            />
            <span>
              <strong>Launch ShadowShield at macOS login (optional opt-in)</strong>
              <small>Disabled by default; configures a user LaunchAgent entry when enabled.</small>
            </span>
          </label>
        </div>

        <p className="ss-scope-disclaimer">
          Only these non-sensitive application preferences are saved locally. Tokens, prompts,
          responses, conversation history, and session IDs are never written to settings.
        </p>
      </div>
    </section>
  );
};
