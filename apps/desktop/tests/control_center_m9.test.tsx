import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { MockControlCenterService } from '../src/services/ControlCenterService';
import { MockStatusService } from '../src/services/MockStatusService';

describe('M9 Unified Control Center UI, Integrations, Settings & Diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supports Agent Controls external confirmation, Launch All results, and responsive tabs without console logs', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const statusService = new MockStatusService({ initialScenario: 'Online' });
    const controlService = new MockControlCenterService();
    const stopSpy = vi.spyOn(controlService, 'stopAgent');
    const launchSpy = vi.spyOn(controlService, 'launchAll');

    render(<App service={statusService} controlService={controlService} />);

    await act(async () => {
      await Promise.resolve();
    });

    // External daemon stop requires explicit confirmation before stopping
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop Agent' }));
      await Promise.resolve();
    });
    expect(stopSpy).toHaveBeenCalledWith(false);
    expect(screen.getByRole('alertdialog', { name: 'Confirm external daemon stop' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Stop' }));
      await Promise.resolve();
    });
    expect(stopSpy).toHaveBeenCalledWith(true);

    // Launch All displays per-component results cleanly
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Launch All' }));
      await Promise.resolve();
    });
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Launch All results')).toHaveTextContent('Launched Google Chrome');
    expect(screen.getByLabelText('Launch All results')).toHaveTextContent('Launched Visual Studio Code');

    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('validates Chrome extension ID, configures Native Messaging, installs VSIX, toggles Settings, and renders Diagnostics', async () => {
    const statusService = new MockStatusService({ initialScenario: 'Online' });
    const controlService = new MockControlCenterService();
    const nmSpy = vi.spyOn(controlService, 'installNativeMessaging');
    const vsixSpy = vi.spyOn(controlService, 'installVscodeExtension');
    const saveSettingsSpy = vi.spyOn(controlService, 'saveSettings');

    render(<App service={statusService} controlService={controlService} />);
    await act(async () => {
      await Promise.resolve();
    });

    // Integrations tab
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Integrations' }));
      await Promise.resolve();
    });
    const input = screen.getByLabelText(/Chrome Extension ID/i);
    fireEvent.change(input, { target: { value: 'invalid-ext-id' } });
    fireEvent.click(screen.getByRole('button', { name: /Install \/ Repair Native Host/i }));
    expect(screen.getByText(/32-character lowercase Chrome Extension ID/i)).toBeInTheDocument();
    expect(nmSpy).not.toHaveBeenCalled();

    const validId = 'abcdefghijklmnopabcdefghijklmnop';
    fireEvent.change(input, { target: { value: validId } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Install \/ Repair Native Host/i }));
      await Promise.resolve();
    });
    expect(nmSpy).toHaveBeenCalledWith(validId);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Install Bundled VSIX Extension/i }));
      await Promise.resolve();
    });
    expect(vsixSpy).toHaveBeenCalledTimes(1);

    // Diagnostics tab
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Diagnostics' }));
      await Promise.resolve();
    });
    expect(screen.getByText('Present (Protected)')).toBeInTheDocument();
    expect(screen.getByText('Supported (M8+)')).toBeInTheDocument();

    // Settings tab: launch_at_login unchecked by default, no disable-protection switch
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
      await Promise.resolve();
    });
    const loginCheckbox = screen.getByLabelText(/Launch ShadowShield at macOS login/i) as HTMLInputElement;
    expect(loginCheckbox.checked).toBe(false);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(loginCheckbox);
      await Promise.resolve();
    });
    expect(saveSettingsSpy).toHaveBeenCalledWith(expect.objectContaining({ launch_at_login: true }));
  });
});
