import React from 'react';
import { ClientAggregateState } from '../types/ipc';
import { DesktopStatusSnapshot, formatClientGroupDetail } from '../types/status';

export interface SubsystemGridProps {
  snapshot: DesktopStatusSnapshot;
}

function clientToneClass(state?: ClientAggregateState): string {
  switch (state) {
    case 'Connected':
      return 'ss-tone-ok';
    case 'Degraded':
    case 'Stale':
      return 'ss-tone-warn';
    case 'Disconnected':
      return 'ss-tone-off';
    default:
      return 'ss-tone-neutral';
  }
}

export const SubsystemGrid: React.FC<SubsystemGridProps> = ({ snapshot }) => {
  const agentOnline = snapshot.state === 'Online' || snapshot.state === 'Degraded';
  const engineReady = snapshot.inspectionEngineAvailable;
  const browserGroup = snapshot.clientStatus?.browser;
  const ideGroup = snapshot.clientStatus?.ide;

  return (
    <section className="ss-section" aria-labelledby="subsystem-heading">
      <h2 id="subsystem-heading" className="ss-section-title">
        Subsystem &amp; Protection Scope
      </h2>
      <div className="ss-grid">
        <div className="ss-tile">
          <span className="ss-tile-label">Core Agent</span>
          <span
            className={`ss-tile-value ${
              snapshot.state === 'Stale'
                ? 'ss-tone-warn'
                : agentOnline
                  ? 'ss-tone-ok'
                  : 'ss-tone-off'
            }`}
          >
            {snapshot.state === 'Stale'
              ? 'Unresponsive'
              : agentOnline
                ? 'Running'
                : 'Not Running'}
          </span>
        </div>

        <div className="ss-tile">
          <span className="ss-tile-label">Inspection Engine</span>
          <span
            className={`ss-tile-value ${
              engineReady
                ? 'ss-tone-ok'
                : snapshot.state === 'Degraded'
                  ? 'ss-tone-warn'
                  : 'ss-tone-neutral'
            }`}
          >
            {engineReady
              ? 'Core Ready'
              : snapshot.state === 'Degraded'
                ? 'Degraded'
                : 'Unavailable'}
          </span>
        </div>

        <div className="ss-tile">
          <span className="ss-tile-label">Authenticated IPC</span>
          <span
            className={`ss-tile-value ${
              snapshot.state === 'Stale'
                ? 'ss-tone-warn'
                : snapshot.ipcConnected
                  ? 'ss-tone-ok'
                  : 'ss-tone-off'
            }`}
          >
            {snapshot.state === 'Stale'
              ? 'Timed Out'
              : snapshot.ipcConnected
                ? 'Authenticated'
                : 'Disconnected'}
          </span>
        </div>

        <div className="ss-tile">
          <span className="ss-tile-label">Browser Extension</span>
          <span className={`ss-tile-value ${clientToneClass(browserGroup?.state)}`}>
            {snapshot.browserProtection}
          </span>
        </div>

        <div className="ss-tile ss-tile--wide">
          <span className="ss-tile-label">IDE Extension</span>
          <span className={`ss-tile-value ${clientToneClass(ideGroup?.state)}`}>
            {snapshot.ideProtection}
          </span>
        </div>
      </div>

      {agentOnline && snapshot.clientStatus && (
        <div className="ss-clients-panel" aria-label="Connected Clients">
          <div className="ss-clients-row">
            <span className="ss-clients-key">Browser</span>
            <span className="ss-clients-meta">{formatClientGroupDetail(snapshot.clientStatus.browser)}</span>
          </div>
          <div className="ss-clients-row">
            <span className="ss-clients-key">IDE</span>
            <span className="ss-clients-meta">{formatClientGroupDetail(snapshot.clientStatus.ide)}</span>
          </div>
          <p className="ss-scope-disclaimer">
            Presence tracks registered extension heartbeats only; unmonitored browser tabs or
            third-party IDE panels are outside coverage.
          </p>
        </div>
      )}
    </section>
  );
};
