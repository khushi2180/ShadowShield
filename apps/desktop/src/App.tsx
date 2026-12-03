import React, { useCallback, useMemo, useState } from 'react';
import { ActivityFeed } from './components/ActivityFeed';
import { ControlActionsPanel } from './components/ControlActionsPanel';
import { DiagnosticsPanel } from './components/DiagnosticsPanel';
import { FooterControls } from './components/FooterControls';
import { Header } from './components/Header';
import { IntegrationsPanel } from './components/IntegrationsPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { StatusBanner } from './components/StatusBanner';
import { SubsystemGrid } from './components/SubsystemGrid';
import { useAgentStatus } from './hooks/useAgentStatus';
import {
  ControlCenterService,
  MockControlCenterService,
  TauriControlCenterService,
} from './services/ControlCenterService';
import { MockStatusService, StatusService } from './services/MockStatusService';
import { TauriStatusService, isTauriRuntime } from './services/TauriStatusService';
import {
  ChromeIntegrationStatus,
  DesktopDiagnostics,
  DesktopSettings,
  DesktopTab,
  LaunchAllResult,
  VscodeIntegrationStatus,
} from './types/control';
import { AgentConnectionState } from './types/status';

export interface AppProps {
  service?: StatusService;
  controlService?: ControlCenterService;
}

export const App: React.FC<AppProps> = ({
  service: injectedService,
  controlService: injectedControl,
}) => {
  const { service, mockService } = useMemo(() => {
    if (injectedService) {
      return {
        service: injectedService,
        mockService: injectedService instanceof MockStatusService ? injectedService : null,
      };
    }
    if (isTauriRuntime()) {
      return {
        service: new TauriStatusService(),
        mockService: null,
      };
    }
    const fallbackMock = new MockStatusService({ initialScenario: 'Online' });
    return {
      service: fallbackMock,
      mockService: fallbackMock,
    };
  }, [injectedService]);

  const control = useMemo<ControlCenterService>(() => {
    if (injectedControl) {
      return injectedControl;
    }
    if (isTauriRuntime() && !injectedService) {
      return new TauriControlCenterService();
    }
    return new MockControlCenterService();
  }, [injectedControl, injectedService]);

  const [selectedScenario, setSelectedScenario] = useState<AgentConnectionState>(
    mockService?.getScenario() ?? 'Online',
  );
  const [activeTab, setActiveTab] = useState<DesktopTab>('overview');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pendingExternalConfirm, setPendingExternalConfirm] = useState<'stop' | 'restart' | null>(
    null,
  );
  const [actionFeedback, setActionFeedback] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  const [launchResult, setLaunchResult] = useState<LaunchAllResult | null>(null);
  const [chromeStatus, setChromeStatus] = useState<ChromeIntegrationStatus | null>(null);
  const [vscodeStatus, setVscodeStatus] = useState<VscodeIntegrationStatus | null>(null);
  const [integrationFeedback, setIntegrationFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [diagnostics, setDiagnostics] = useState<DesktopDiagnostics | null>(null);
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  const [settingsFeedback, setSettingsFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const { snapshot, isPolling, refreshNow } = useAgentStatus({ service });

  const loadIntegrations = useCallback(async () => {
    const [chromeRes, vscodeRes] = await Promise.all([
      control.getChromeStatus(),
      control.getVscodeStatus(),
    ]);
    setChromeStatus(chromeRes);
    setVscodeStatus(vscodeRes);
  }, [control]);

  const loadDiagnostics = useCallback(async () => {
    setBusyAction('diagnostics');
    try {
      const diag = await control.getDiagnostics();
      setDiagnostics(diag);
    } catch {
      setActionFeedback({ ok: false, message: 'Failed collecting local diagnostics' });
    } finally {
      setBusyAction(null);
    }
  }, [control]);

  const loadSettings = useCallback(async () => {
    setBusyAction('settings');
    try {
      const loaded = await control.getSettings();
      setSettings(loaded);
    } catch {
      setSettingsFeedback({ ok: false, message: 'Failed loading application preferences' });
    } finally {
      setBusyAction(null);
    }
  }, [control]);

  const handleSelectTab = (tab: DesktopTab) => {
    setActiveTab(tab);
    if (tab === 'integrations') {
      void loadIntegrations();
    } else if (tab === 'diagnostics') {
      void loadDiagnostics();
    } else if (tab === 'settings') {
      void loadSettings();
    }
  };

  const handleSelectScenario = (scenario: AgentConnectionState) => {
    if (!mockService) {
      return;
    }
    mockService.setScenario(scenario);
    setSelectedScenario(scenario);
    void refreshNow();
  };

  const handleStartAgent = async () => {
    setBusyAction('start');
    setPendingExternalConfirm(null);
    setActionFeedback(null);
    try {
      const res = await control.startAgent();
      setActionFeedback({ ok: res.ok, message: res.message });
      await refreshNow();
    } catch {
      setActionFeedback({ ok: false, message: 'Failed starting ShadowShield agent' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopAgent = async (confirmExternal: boolean) => {
    setBusyAction('stop');
    setActionFeedback(null);
    try {
      const res = await control.stopAgent(confirmExternal);
      if (res.requires_external_confirmation) {
        setPendingExternalConfirm('stop');
      } else {
        setPendingExternalConfirm(null);
      }
      setActionFeedback({ ok: res.ok, message: res.message });
      await refreshNow();
    } catch {
      setActionFeedback({ ok: false, message: 'Failed stopping ShadowShield agent' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestartAgent = async (confirmExternal: boolean) => {
    setBusyAction('restart');
    setActionFeedback(null);
    try {
      const res = await control.restartAgent(confirmExternal);
      if (res.requires_external_confirmation) {
        setPendingExternalConfirm('restart');
      } else {
        setPendingExternalConfirm(null);
      }
      setActionFeedback({ ok: res.ok, message: res.message });
      await refreshNow();
    } catch {
      setActionFeedback({ ok: false, message: 'Failed restarting ShadowShield agent' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleLaunchAll = async () => {
    setBusyAction('launchAll');
    setActionFeedback(null);
    setPendingExternalConfirm(null);
    try {
      const res = await control.launchAll();
      setLaunchResult(res);
      setActionFeedback({ ok: res.ok, message: res.summary });
      await refreshNow();
    } catch {
      setActionFeedback({ ok: false, message: 'Launch All failed unexpectedly' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenChrome = async (openExtensionsPage = false) => {
    setBusyAction('openChrome');
    try {
      const res = await control.openChrome(openExtensionsPage);
      if (activeTab === 'integrations') {
        setIntegrationFeedback({ ok: res.ok, message: res.message });
      } else {
        setActionFeedback({ ok: res.ok, message: res.message });
      }
    } catch {
      setActionFeedback({ ok: false, message: 'Failed opening Google Chrome' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenVscode = async () => {
    setBusyAction('openVscode');
    try {
      const res = await control.openVscode();
      if (activeTab === 'integrations') {
        setIntegrationFeedback({ ok: res.ok, message: res.message });
      } else {
        setActionFeedback({ ok: res.ok, message: res.message });
      }
    } catch {
      setActionFeedback({ ok: false, message: 'Failed opening Visual Studio Code' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallNativeMessaging = async (extensionId: string) => {
    setBusyAction('installNm');
    setIntegrationFeedback(null);
    try {
      const res = await control.installNativeMessaging(extensionId);
      setIntegrationFeedback({ ok: res.ok, message: res.message });
      await loadIntegrations();
    } catch {
      setIntegrationFeedback({
        ok: false,
        message: 'Failed writing Chrome Native Messaging manifest',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallVscodeExtension = async () => {
    setBusyAction('installVscode');
    setIntegrationFeedback(null);
    try {
      const res = await control.installVscodeExtension();
      setIntegrationFeedback({ ok: res.ok, message: res.message });
      await loadIntegrations();
    } catch {
      setIntegrationFeedback({
        ok: false,
        message: 'Failed installing ShadowShield VSIX extension',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateSettings = async (next: DesktopSettings) => {
    setBusyAction('saveSettings');
    setSettingsFeedback(null);
    try {
      const saved = await control.saveSettings(next);
      setSettings(saved);
      setSettingsFeedback({ ok: true, message: 'Preferences saved cleanly.' });
    } catch {
      setSettingsFeedback({
        ok: false,
        message: 'Failed updating application preferences.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <main className="ss-tray-shell" aria-label="ShadowShield Desktop Control Center">
      <Header
        agentVersion={snapshot.agentVersion}
        protocolVersion={snapshot.protocolVersion}
        isMockMode={mockService !== null}
      />

      <nav className="ss-tabs" role="tablist" aria-label="Control Center sections">
        {(
          [
            { id: 'overview', label: 'Overview' },
            { id: 'integrations', label: 'Integrations' },
            { id: 'diagnostics', label: 'Diagnostics' },
            { id: 'settings', label: 'Settings' },
          ] as Array<{ id: DesktopTab; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`ss-tab ${activeTab === tab.id ? 'ss-tab--active' : ''}`}
            onClick={() => handleSelectTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <div className="ss-content">
        {activeTab === 'overview' && (
          <>
            <StatusBanner
              state={snapshot.state}
              headline={snapshot.headline}
              description={snapshot.description}
            />
            <div className="ss-dashboard-columns">
              <div className="ss-col">
                <SubsystemGrid snapshot={snapshot} />
                <ActivityFeed events={snapshot.events} />
              </div>
              <div className="ss-col">
                <ControlActionsPanel
                  agentState={snapshot.state}
                  busyAction={busyAction}
                  pendingExternalConfirm={pendingExternalConfirm}
                  actionFeedback={actionFeedback}
                  launchResult={launchResult}
                  onStartAgent={() => void handleStartAgent()}
                  onStopAgent={(confirm) => void handleStopAgent(confirm)}
                  onRestartAgent={(confirm) => void handleRestartAgent(confirm)}
                  onCancelExternalConfirm={() => setPendingExternalConfirm(null)}
                  onLaunchAll={() => void handleLaunchAll()}
                  onOpenChrome={() => void handleOpenChrome(false)}
                  onOpenVscode={() => void handleOpenVscode()}
                  onNavigateTab={handleSelectTab}
                />
              </div>
            </div>
          </>
        )}

        {activeTab === 'integrations' && (
          <IntegrationsPanel
            chromeStatus={chromeStatus}
            vscodeStatus={vscodeStatus}
            busyAction={busyAction}
            feedback={integrationFeedback}
            onRefreshIntegrations={() => void loadIntegrations()}
            onInstallNativeMessaging={(id) => void handleInstallNativeMessaging(id)}
            onOpenChromeExtensions={() => void handleOpenChrome(true)}
            onOpenChrome={() => void handleOpenChrome(false)}
            onInstallVscodeExtension={() => void handleInstallVscodeExtension()}
            onOpenVscode={() => void handleOpenVscode()}
          />
        )}

        {activeTab === 'diagnostics' && (
          <DiagnosticsPanel
            diagnostics={diagnostics}
            busy={busyAction === 'diagnostics'}
            onRefreshDiagnostics={() => void loadDiagnostics()}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsPanel
            settings={settings}
            busy={busyAction === 'saveSettings' || busyAction === 'settings'}
            feedback={settingsFeedback}
            onUpdateSettings={(next) => void handleUpdateSettings(next)}
          />
        )}
      </div>

      <FooterControls
        activeScenario={selectedScenario}
        onSelectScenario={handleSelectScenario}
        onRefresh={() => void refreshNow()}
        isPolling={isPolling}
        lastCheckedIso={snapshot.lastCheckedIso}
        lastSuccessfulPollIso={snapshot.lastSuccessfulPollIso}
        showMockControls={mockService !== null}
      />
    </main>
  );
};

export default App;
