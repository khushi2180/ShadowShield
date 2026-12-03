import { invoke } from '@tauri-apps/api/core';
import {
  AgentLifecycleResult,
  AgentOwnershipSummary,
  ChromeIntegrationStatus,
  DesktopDiagnostics,
  DesktopSettings,
  IntegrationActionResult,
  LaunchAllResult,
  VscodeIntegrationStatus,
} from '../types/control';

export interface ControlCenterService {
  getAgentOwnership(): Promise<AgentOwnershipSummary>;
  startAgent(): Promise<AgentLifecycleResult>;
  stopAgent(confirmExternal: boolean): Promise<AgentLifecycleResult>;
  restartAgent(confirmExternal: boolean): Promise<AgentLifecycleResult>;
  getSettings(): Promise<DesktopSettings>;
  saveSettings(settings: DesktopSettings): Promise<DesktopSettings>;
  getChromeStatus(): Promise<ChromeIntegrationStatus>;
  installNativeMessaging(extensionId: string): Promise<IntegrationActionResult>;
  openChrome(openExtensionsPage: boolean): Promise<IntegrationActionResult>;
  getVscodeStatus(): Promise<VscodeIntegrationStatus>;
  installVscodeExtension(): Promise<IntegrationActionResult>;
  openVscode(): Promise<IntegrationActionResult>;
  launchAll(): Promise<LaunchAllResult>;
  getDiagnostics(): Promise<DesktopDiagnostics>;
}

/**
 * Production Tauri IPC command client for M9 Desktop Launcher, Integrations, Settings, and Diagnostics.
 */
export class TauriControlCenterService implements ControlCenterService {
  public getAgentOwnership(): Promise<AgentOwnershipSummary> {
    return invoke<AgentOwnershipSummary>('get_agent_ownership');
  }

  public startAgent(): Promise<AgentLifecycleResult> {
    return invoke<AgentLifecycleResult>('start_agent');
  }

  public stopAgent(confirmExternal: boolean): Promise<AgentLifecycleResult> {
    return invoke<AgentLifecycleResult>('stop_agent', { confirmExternal });
  }

  public restartAgent(confirmExternal: boolean): Promise<AgentLifecycleResult> {
    return invoke<AgentLifecycleResult>('restart_agent', { confirmExternal });
  }

  public getSettings(): Promise<DesktopSettings> {
    return invoke<DesktopSettings>('get_settings');
  }

  public saveSettings(settings: DesktopSettings): Promise<DesktopSettings> {
    return invoke<DesktopSettings>('save_settings', { settings });
  }

  public getChromeStatus(): Promise<ChromeIntegrationStatus> {
    return invoke<ChromeIntegrationStatus>('get_chrome_status');
  }

  public installNativeMessaging(extensionId: string): Promise<IntegrationActionResult> {
    return invoke<IntegrationActionResult>('install_native_messaging', { extensionId });
  }

  public openChrome(openExtensionsPage: boolean): Promise<IntegrationActionResult> {
    return invoke<IntegrationActionResult>('open_chrome_app', { openExtensionsPage });
  }

  public getVscodeStatus(): Promise<VscodeIntegrationStatus> {
    return invoke<VscodeIntegrationStatus>('get_vscode_status');
  }

  public installVscodeExtension(): Promise<IntegrationActionResult> {
    return invoke<IntegrationActionResult>('install_vscode_extension_cmd');
  }

  public openVscode(): Promise<IntegrationActionResult> {
    return invoke<IntegrationActionResult>('open_vscode_app');
  }

  public launchAll(): Promise<LaunchAllResult> {
    return invoke<LaunchAllResult>('launch_all_components');
  }

  public getDiagnostics(): Promise<DesktopDiagnostics> {
    return invoke<DesktopDiagnostics>('get_diagnostics');
  }
}

export function isValidChromeExtensionId(raw: string): boolean {
  const trimmed = raw.trim();
  return /^[a-p]{32}$/.test(trimmed);
}

/**
 * Deterministic preview & test implementation of ControlCenterService without modifying host OS files.
 */
export class MockControlCenterService implements ControlCenterService {
  private settings: DesktopSettings = {
    auto_start_agent: true,
    launch_chrome_on_launch_all: true,
    launch_vscode_on_launch_all: true,
    remember_window_size: true,
    launch_at_login: false,
    window_bounds: null,
  };
  private configuredExtensionIds: string[] = [];
  private vscodeInstalled = false;

  public async getAgentOwnership(): Promise<AgentOwnershipSummary> {
    return {
      managed_by_desktop: false,
      managed_pid: null,
      binary_available: true,
      binary_source: 'preview_mock',
      last_error_category: null,
      last_error_message: null,
    };
  }

  public async startAgent(): Promise<AgentLifecycleResult> {
    return {
      ok: true,
      state: 'Online',
      managed_by_desktop: true,
      reused_existing: false,
      requires_external_confirmation: false,
      error_category: null,
      message: 'Preview agent started cleanly',
      status: null,
    };
  }

  public async stopAgent(confirmExternal: boolean): Promise<AgentLifecycleResult> {
    if (!confirmExternal) {
      return {
        ok: false,
        state: 'Online',
        managed_by_desktop: false,
        reused_existing: true,
        requires_external_confirmation: true,
        error_category: 'external_process_requires_confirmation',
        message: 'Agent was started externally. Explicit confirmation is required to stop it.',
        status: null,
      };
    }
    return {
      ok: true,
      state: 'Offline',
      managed_by_desktop: false,
      reused_existing: false,
      requires_external_confirmation: false,
      error_category: null,
      message: 'Preview agent stopped cleanly',
      status: null,
    };
  }

  public async restartAgent(confirmExternal: boolean): Promise<AgentLifecycleResult> {
    if (!confirmExternal) {
      return {
        ok: false,
        state: 'Online',
        managed_by_desktop: false,
        reused_existing: true,
        requires_external_confirmation: true,
        error_category: 'external_process_requires_confirmation',
        message: 'Agent was started externally. Explicit confirmation is required to restart it.',
        status: null,
      };
    }
    return {
      ok: true,
      state: 'Online',
      managed_by_desktop: true,
      reused_existing: false,
      requires_external_confirmation: false,
      error_category: null,
      message: 'Preview agent restarted with fresh IPC token',
      status: null,
    };
  }

  public async getSettings(): Promise<DesktopSettings> {
    return { ...this.settings };
  }

  public async saveSettings(next: DesktopSettings): Promise<DesktopSettings> {
    this.settings = { ...next };
    return { ...this.settings };
  }

  public async getChromeStatus(): Promise<ChromeIntegrationStatus> {
    return {
      chrome_installed: true,
      chrome_path_hint: '/Applications/Google Chrome.app',
      native_host_binary_ready: true,
      native_host_path_hint: 'bundled:shadowshield-native-host',
      manifest_installed: this.configuredExtensionIds.length > 0,
      manifest_valid: this.configuredExtensionIds.length > 0,
      manifest_matches_bundled_host: this.configuredExtensionIds.length > 0,
      configured_extension_ids: [...this.configuredExtensionIds],
      extension_detected_in_profile: false,
      extension_bundle_available: true,
      extension_bundle_hint: 'bundled:chrome-extension',
      browser_client_state: 'Unknown',
      connected_count: 0,
      status_summary:
        this.configuredExtensionIds.length > 0
          ? 'Native Messaging manifest configured (Preview)'
          : 'Chrome detected; Native Messaging manifest not configured yet',
    };
  }

  public async installNativeMessaging(extensionId: string): Promise<IntegrationActionResult> {
    if (!isValidChromeExtensionId(extensionId)) {
      return {
        ok: false,
        error_category: 'invalid_extension_id',
        message: 'Invalid Chrome extension ID format (expected 32 lowercase characters a-p)',
      };
    }
    this.configuredExtensionIds = [extensionId.trim()];
    return {
      ok: true,
      error_category: null,
      message: 'Chrome Native Messaging manifest configured (Preview)',
    };
  }

  public async openChrome(openExtensionsPage: boolean): Promise<IntegrationActionResult> {
    return {
      ok: true,
      error_category: null,
      message: openExtensionsPage
        ? 'Opened Chrome Extensions preview action'
        : 'Launched Google Chrome preview action',
    };
  }

  public async getVscodeStatus(): Promise<VscodeIntegrationStatus> {
    return {
      vscode_installed: true,
      cli_available: true,
      vsix_packaged: true,
      vsix_path_hint: 'bundled:shadowshield.vsix',
      extension_installed: this.vscodeInstalled,
      ide_client_state: 'Unknown',
      connected_count: 0,
      status_summary: this.vscodeInstalled
        ? 'ShadowShield VS Code extension installed (Preview)'
        : 'VS Code detected; ShadowShield extension not installed yet',
    };
  }

  public async installVscodeExtension(): Promise<IntegrationActionResult> {
    this.vscodeInstalled = true;
    return {
      ok: true,
      error_category: null,
      message: 'ShadowShield VS Code extension installed (Preview)',
    };
  }

  public async openVscode(): Promise<IntegrationActionResult> {
    return {
      ok: true,
      error_category: null,
      message: 'Launched Visual Studio Code preview action',
    };
  }

  public async launchAll(): Promise<LaunchAllResult> {
    const agent = await this.startAgent();
    return {
      ok: true,
      agent,
      chrome: {
        attempted: this.settings.launch_chrome_on_launch_all,
        skipped: !this.settings.launch_chrome_on_launch_all,
        ok: true,
        message: this.settings.launch_chrome_on_launch_all
          ? 'Launched Google Chrome'
          : 'Skipped (disabled in Settings)',
      },
      vscode: {
        attempted: this.settings.launch_vscode_on_launch_all,
        skipped: !this.settings.launch_vscode_on_launch_all,
        ok: true,
        message: this.settings.launch_vscode_on_launch_all
          ? 'Launched Visual Studio Code'
          : 'Skipped (disabled in Settings)',
      },
      client_status: null,
      summary: 'Launch All preview completed cleanly',
    };
  }

  public async getDiagnostics(): Promise<DesktopDiagnostics> {
    return {
      agent_binary_available: true,
      agent_binary_source: 'preview_mock',
      native_host_binary_available: true,
      native_host_binary_source: 'preview_mock',
      runtime_socket_present: true,
      auth_token_present: true,
      agent_state: 'Online',
      ipc_authenticated: true,
      inspection_engine_available: true,
      client_presence_supported: true,
      chrome_installed: true,
      native_messaging_ready: this.configuredExtensionIds.length > 0,
      vscode_installed: true,
      vscode_extension_installed: this.vscodeInstalled,
      last_error_category: null,
      last_error_message: null,
    };
  }
}
