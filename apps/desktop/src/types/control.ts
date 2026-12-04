import { ClientAggregateState, GetClientStatusResponse } from './ipc';
import { AgentConnectionState, SanitizedHealthStatusLike } from './status';

export type DesktopTab = 'overview' | 'integrations' | 'diagnostics' | 'settings';

export interface AgentLifecycleResult {
  ok: boolean;
  state: AgentConnectionState;
  managed_by_desktop: boolean;
  reused_existing: boolean;
  requires_external_confirmation: boolean;
  error_category: string | null;
  message: string;
  status: SanitizedHealthStatusLike | null;
}

export interface AgentOwnershipSummary {
  managed_by_desktop: boolean;
  managed_pid: number | null;
  binary_available: boolean;
  binary_source: string;
  last_error_category: string | null;
  last_error_message: string | null;
}

export interface WindowBounds {
  width: number;
  height: number;
  x: number | null;
  y: number | null;
}

export interface DesktopSettings {
  auto_start_agent: boolean;
  launch_chrome_on_launch_all: boolean;
  launch_vscode_on_launch_all: boolean;
  remember_window_size: boolean;
  launch_at_login: boolean;
  window_bounds: WindowBounds | null;
}

export interface ChromeIntegrationStatus {
  chrome_installed: boolean;
  chrome_path_hint: string | null;
  native_host_binary_ready: boolean;
  native_host_path_hint: string | null;
  manifest_installed: boolean;
  manifest_valid: boolean;
  manifest_matches_bundled_host: boolean;
  configured_extension_ids: string[];
  extension_detected_in_profile: boolean;
  extension_bundle_available: boolean;
  extension_bundle_hint: string | null;
  browser_client_state: ClientAggregateState;
  connected_count: number;
  status_summary: string;
}

export interface VscodeIntegrationStatus {
  vscode_installed: boolean;
  cli_available: boolean;
  vsix_packaged: boolean;
  vsix_path_hint: string | null;
  extension_installed: boolean | null;
  ide_client_state: ClientAggregateState;
  connected_count: number;
  status_summary: string;
}

export interface IntegrationActionResult {
  ok: boolean;
  error_category: string | null;
  message: string;
}

export interface ComponentLaunchStatus {
  attempted: boolean;
  skipped: boolean;
  ok: boolean;
  message: string;
}

export interface LaunchAllResult {
  ok: boolean;
  agent: AgentLifecycleResult;
  chrome: ComponentLaunchStatus;
  vscode: ComponentLaunchStatus;
  client_status: GetClientStatusResponse | null;
  summary: string;
}

export interface DesktopDiagnostics {
  agent_binary_available: boolean;
  agent_binary_source: string;
  native_host_binary_available: boolean;
  native_host_binary_source: string;
  runtime_socket_present: boolean;
  auth_token_present: boolean;
  agent_state: AgentConnectionState;
  ipc_authenticated: boolean;
  inspection_engine_available: boolean;
  client_presence_supported: boolean;
  chrome_installed: boolean;
  native_messaging_ready: boolean;
  vscode_installed: boolean;
  vscode_extension_installed: boolean | null;
  last_error_category: string | null;
  last_error_message: string | null;
}
