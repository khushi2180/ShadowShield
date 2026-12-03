import React from 'react';

export interface HeaderProps {
  agentVersion: string;
  protocolVersion: number;
  isMockMode?: boolean;
}

export const Header: React.FC<HeaderProps> = ({
  agentVersion,
  protocolVersion,
  isMockMode = false,
}) => {
  const versionDisplay =
    agentVersion && agentVersion !== 'unknown' ? `Agent v${agentVersion}` : 'Agent v—';

  return (
    <header className="ss-header">
      <div className="ss-brand">
        <span className="ss-shield-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" className="ss-shield-svg">
            <path
              fill="currentColor"
              d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"
            />
          </svg>
        </span>
        <div>
          <h1 className="ss-title">ShadowShield</h1>
          <p className="ss-subtitle">
            {isMockMode ? 'Desktop Monitor (Preview)' : 'Desktop Security Monitor'}
          </p>
        </div>
      </div>
      <div className="ss-meta" aria-label="Agent and protocol version">
        <span className="ss-meta-pill">{versionDisplay}</span>
        <span className="ss-meta-pill">IPC v{protocolVersion}</span>
      </div>
    </header>
  );
};
