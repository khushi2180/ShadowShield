import {
  ClientGroupStatus,
  GetClientStatusResponse,
  HealthResponse,
  IPC_CONSTANTS,
} from './ipc';

export type AgentConnectionState = 'Online' | 'Offline' | 'Stale' | 'Degraded';

export type ProtectionScopeValue = string;

export interface SanitizedHealthStatusLike {
  state: AgentConnectionState;
  health: HealthResponse | null;
  agent_version: string | null;
  browser_protection: string;
  ide_protection: string;
  status_reason: string;
  client_status?: GetClientStatusResponse | null;
}

export interface StatusDisplayMeta {
  state: AgentConnectionState;
  headline: string;
  description: string;
  badgeLabel: string;
}

export interface OperationalEvent {
  id: string;
  timestampIso: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
}

export interface DesktopStatusSnapshot {
  state: AgentConnectionState;
  headline: string;
  description: string;
  agentVersion: string;
  protocolVersion: number;
  ipcConnected: boolean;
  inspectionEngineAvailable: boolean;
  browserProtection: ProtectionScopeValue;
  ideProtection: ProtectionScopeValue;
  clientStatus: GetClientStatusResponse | null;
  lastCheckedIso: string;
  lastSuccessfulPollIso: string | null;
  events: OperationalEvent[];
}

export const PROTECTION_UNMONITORED_LABEL: ProtectionScopeValue = 'Unknown (unmonitored)';

export function formatHeartbeatAge(ageMs: number | null | undefined): string {
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) {
    return 'No recent heartbeat';
  }
  if (ageMs < 1000) {
    return 'Heartbeat <1s ago';
  }
  const secs = Math.round(ageMs / 1000);
  return `Heartbeat ${secs}s ago`;
}

export function formatClientGroupDetail(group: ClientGroupStatus): string {
  const parts: string[] = [];
  if (group.connected_count > 0) parts.push(`${group.connected_count} connected`);
  if (group.degraded_count > 0) parts.push(`${group.degraded_count} degraded`);
  if (group.stale_count > 0) parts.push(`${group.stale_count} stale`);
  if (group.disconnected_count > 0) parts.push(`${group.disconnected_count} disconnected`);
  if (parts.length === 0) {
    return group.reason || 'No active instances';
  }
  if (group.latest_heartbeat_age_ms !== null) {
    parts.push(formatHeartbeatAge(group.latest_heartbeat_age_ms));
  }
  return parts.join(' • ');
}

export const STATUS_DISPLAY_MAP: Record<AgentConnectionState, StatusDisplayMeta> = {
  Online: {
    state: 'Online',
    headline: 'ShadowShield Active (Core Ready)',
    description: 'Local agent is running and the deterministic inspection engine is ready.',
    badgeLabel: 'Online',
  },
  Offline: {
    state: 'Offline',
    headline: 'ShadowShield Offline (Agent Not Running)',
    description: 'Unable to reach local agent socket. Protection fails closed until agent starts.',
    badgeLabel: 'Offline',
  },
  Stale: {
    state: 'Stale',
    headline: 'Agent Status Unknown / Unresponsive',
    description: `Health check exceeded the ${IPC_CONSTANTS.TRAY_HEALTH_TIMEOUT_MS} ms timeout window.`,
    badgeLabel: 'Unknown / Stale',
  },
  Degraded: {
    state: 'Degraded',
    headline: 'Inspection Engine Degraded',
    description: 'Agent process is running, but the inspection engine is unavailable.',
    badgeLabel: 'Degraded',
  },
};

/**
 * Derives tray connection state strictly from IPC HealthResponse or transport outcome
 * per Section 8.1 of docs/v2/IPC_CONTRACT.md.
 */
export function deriveAgentState(params: {
  connected: boolean;
  timedOut?: boolean;
  health?: HealthResponse | null;
}): AgentConnectionState {
  if (params.timedOut) {
    return 'Stale';
  }
  if (!params.connected || !params.health || !params.health.agent_running) {
    return 'Offline';
  }
  if (!params.health.inspection_engine_available) {
    return 'Degraded';
  }
  return 'Online';
}
