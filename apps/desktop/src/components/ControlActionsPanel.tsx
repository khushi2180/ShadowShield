import React from 'react';
import {
  AgentLifecycleResult,
  DesktopTab,
  LaunchAllResult,
} from '../types/control';
import { AgentConnectionState } from '../types/status';

export interface ControlActionsPanelProps {
  agentState: AgentConnectionState;
  busyAction: string | null;
  pendingExternalConfirm: 'stop' | 'restart' | null;
  actionFeedback: { ok: boolean; message: string } | null;
  launchResult: LaunchAllResult | null;
  onStartAgent: () => void;
  onStopAgent: (confirmExternal: boolean) => void;
  onRestartAgent: (confirmExternal: boolean) => void;
  onCancelExternalConfirm: () => void;
  onLaunchAll: () => void;
  onOpenChrome: () => void;
  onOpenVscode: () => void;
  onNavigateTab: (tab: DesktopTab) => void;
}

export function formatLifecycleSummary(res: AgentLifecycleResult): { ok: boolean; message: string } {
  return { ok: res.ok, message: res.message };
}

export const ControlActionsPanel: React.FC<ControlActionsPanelProps> = ({
  agentState,
  busyAction,
  pendingExternalConfirm,
  actionFeedback,
  launchResult,
  onStartAgent,
  onStopAgent,
  onRestartAgent,
  onCancelExternalConfirm,
  onLaunchAll,
  onOpenChrome,
  onOpenVscode,
  onNavigateTab,
}) => {
  const isRunning = agentState === 'Online' || agentState === 'Degraded';
  const busy = busyAction !== null;

  return (
    <section className="ss-control-grid" aria-label="Agent and integration controls">
      <div className="ss-card">
        <div className="ss-card-header">
          <h2 className="ss-section-title">Agent Controls</h2>
          <span className="ss-card-hint">Single-instance protected engine</span>
        </div>
        <div className="ss-btn-row">
          <button
            type="button"
            className="ss-btn ss-btn--primary"
            disabled={busy || isRunning}
            onClick={onStartAgent}
          >
            {busyAction === 'start' ? 'Starting...' : 'Start Protection'}
          </button>
          <button
            type="button"
            className="ss-btn"
            disabled={busy || agentState === 'Offline'}
            onClick={() => onStopAgent(false)}
          >
            {busyAction === 'stop' ? 'Stopping...' : 'Stop Agent'}
          </button>
          <button
            type="button"
            className="ss-btn"
            disabled={busy}
            onClick={() => onRestartAgent(false)}
          >
            {busyAction === 'restart' ? 'Restarting...' : 'Restart Agent'}
          </button>
        </div>

        {pendingExternalConfirm && (
          <div className="ss-confirm-box" role="alertdialog" aria-label="Confirm external daemon stop">
            <p className="ss-confirm-text">
              This agent was started outside ShadowShield Desktop. Confirm before{' '}
              {pendingExternalConfirm === 'stop' ? 'stopping' : 'restarting'} the verified process.
            </p>
            <div className="ss-btn-row">
              <button
                type="button"
                className="ss-btn ss-btn--danger"
                disabled={busy}
                onClick={() =>
                  pendingExternalConfirm === 'stop'
                    ? onStopAgent(true)
                    : onRestartAgent(true)
                }
              >
                Confirm {pendingExternalConfirm === 'stop' ? 'Stop' : 'Restart'}
              </button>
              <button
                type="button"
                className="ss-btn"
                disabled={busy}
                onClick={onCancelExternalConfirm}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="ss-card">
        <div className="ss-card-header">
          <h2 className="ss-section-title">Integration Controls</h2>
          <span className="ss-card-hint">Uses your saved startup preferences</span>
        </div>
        <div className="ss-btn-row">
          <button
            type="button"
            className="ss-btn ss-btn--primary"
            disabled={busy}
            onClick={onLaunchAll}
          >
            {busyAction === 'launchAll' ? 'Launching...' : 'Launch All'}
          </button>
          <button
            type="button"
            className="ss-btn"
            disabled={busy}
            onClick={onOpenChrome}
          >
            Open Chrome
          </button>
          <button
            type="button"
            className="ss-btn"
            disabled={busy}
            onClick={onOpenVscode}
          >
            Open VS Code
          </button>
          <button
            type="button"
            className="ss-btn"
            disabled={busy}
            onClick={() => onNavigateTab('integrations')}
          >
            Integration Setup
          </button>
          <button
            type="button"
            className="ss-btn"
            disabled={busy}
            onClick={() => onNavigateTab('diagnostics')}
          >
            Diagnostics
          </button>
        </div>

        {launchResult && (
          <div className="ss-launch-summary" aria-label="Launch All results">
            <div className="ss-launch-row">
              <span>Agent</span>
              <span>{launchResult.agent.message}</span>
            </div>
            <div className="ss-launch-row">
              <span>Chrome</span>
              <span>{launchResult.chrome.message}</span>
            </div>
            <div className="ss-launch-row">
              <span>VS Code</span>
              <span>{launchResult.vscode.message}</span>
            </div>
          </div>
        )}
      </div>

      {actionFeedback && (
        <div
          className={`ss-feedback ${actionFeedback.ok ? 'ss-feedback--ok' : 'ss-feedback--err'}`}
          role="note"
        >
          {actionFeedback.message}
        </div>
      )}
    </section>
  );
};
