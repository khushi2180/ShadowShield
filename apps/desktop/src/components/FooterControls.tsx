import React from 'react';
import { AgentConnectionState } from '../types/status';

export interface FooterControlsProps {
  activeScenario?: AgentConnectionState;
  onSelectScenario?: (scenario: AgentConnectionState) => void;
  onRefresh: () => void;
  isPolling: boolean;
  lastCheckedIso: string;
  lastSuccessfulPollIso: string | null;
  showMockControls?: boolean;
}

const SCENARIOS: AgentConnectionState[] = ['Online', 'Offline', 'Stale', 'Degraded'];

function formatLocalTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return parsed.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const FooterControls: React.FC<FooterControlsProps> = ({
  activeScenario,
  onSelectScenario,
  onRefresh,
  isPolling,
  lastCheckedIso,
  lastSuccessfulPollIso,
  showMockControls = false,
}) => {
  const epochIso = new Date(0).toISOString();

  return (
    <footer className="ss-footer">
      {showMockControls && onSelectScenario && activeScenario && (
        <div className="ss-mock-controls" role="group" aria-label="Mock state preview">
          <span className="ss-mock-label">Mock State:</span>
          <div className="ss-mock-buttons">
            {SCENARIOS.map((scenario) => (
              <button
                key={scenario}
                type="button"
                className={`ss-btn ${activeScenario === scenario ? 'ss-btn--active' : ''}`}
                aria-pressed={activeScenario === scenario}
                onClick={() => onSelectScenario(scenario)}
              >
                {scenario}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="ss-footer-meta">
        <span className="ss-posture-note">
          VS Code fails closed when agent unavailable • Chrome enforces independently via Native Messaging
        </span>
        <button
          type="button"
          className="ss-btn ss-btn--primary"
          aria-label="Refresh agent health status"
          onClick={onRefresh}
          disabled={isPolling}
        >
          {isPolling ? 'Refreshing...' : 'Refresh Status'}
        </button>
      </div>
      <div className="ss-timestamps">
        <div
          className="ss-timestamp"
          aria-label="Last health check timestamp"
          title={lastCheckedIso === epochIso ? undefined : lastCheckedIso}
        >
          Last checked: {lastCheckedIso === epochIso ? 'Pending' : formatLocalTimestamp(lastCheckedIso)}
        </div>
        <div
          className="ss-timestamp"
          aria-label="Last successful health poll"
          title={lastSuccessfulPollIso ?? undefined}
        >
          Last healthy poll:{' '}
          {lastSuccessfulPollIso ? formatLocalTimestamp(lastSuccessfulPollIso) : 'None yet'}
        </div>
      </div>
    </footer>
  );
};
