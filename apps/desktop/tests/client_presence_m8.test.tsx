import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { App } from '../src/App';
import { TauriStatusService } from '../src/services/TauriStatusService';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

describe('M8 Desktop Live Client Presence & Scope UI', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('displays Connected, Degraded, Stale, Disconnected, Unknown states and clears stale presence when agent goes Offline', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});

    const mockedInvoke = vi.mocked(invoke);
    mockedInvoke
      .mockResolvedValueOnce({
        state: 'Online',
        health: {
          agent_running: true,
          inspection_engine_available: true,
          protocol_version: 1,
        },
        agent_version: '0.1.0-m8',
        browser_protection: 'Connected (2)',
        ide_protection: 'Degraded (1 degraded, 1 ok)',
        status_reason: 'Core inspection engine ready',
        client_status: {
          browser: {
            state: 'Connected',
            connected_count: 2,
            degraded_count: 0,
            stale_count: 0,
            disconnected_count: 0,
            latest_heartbeat_age_ms: 2100,
            reason: '2 active instances',
          },
          ide: {
            state: 'Degraded',
            connected_count: 1,
            degraded_count: 1,
            stale_count: 0,
            disconnected_count: 0,
            latest_heartbeat_age_ms: 800,
            reason: '1 connected, 1 degraded',
          },
          heartbeat_interval_secs: 15,
          stale_threshold_secs: 45,
        },
      })
      .mockResolvedValueOnce({
        state: 'Online',
        health: {
          agent_running: true,
          inspection_engine_available: true,
          protocol_version: 1,
        },
        agent_version: '0.1.0-m8',
        browser_protection: 'Stale',
        ide_protection: 'Disconnected',
        status_reason: 'Core inspection engine ready',
        client_status: {
          browser: {
            state: 'Stale',
            connected_count: 0,
            degraded_count: 0,
            stale_count: 1,
            disconnected_count: 0,
            latest_heartbeat_age_ms: 46000,
            reason: 'Heartbeat overdue (1 stale)',
          },
          ide: {
            state: 'Disconnected',
            connected_count: 0,
            degraded_count: 0,
            stale_count: 0,
            disconnected_count: 1,
            latest_heartbeat_age_ms: null,
            reason: 'Client disconnected cleanly',
          },
          heartbeat_interval_secs: 15,
          stale_threshold_secs: 45,
        },
      })
      .mockResolvedValueOnce({
        state: 'Offline',
        health: null,
        agent_version: null,
        browser_protection: 'Unknown (unmonitored)',
        ide_protection: 'Unknown (unmonitored)',
        status_reason: 'Agent socket unavailable',
        client_status: null,
      });

    render(<App service={new TauriStatusService()} />);

    // Poll 1: Connected (2) Browser & Degraded IDE + heartbeat detail + disclaimer
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Browser Extension')).toBeInTheDocument();
    expect(screen.getByText('IDE Extension')).toBeInTheDocument();
    expect(screen.getByText('Connected (2)')).toBeInTheDocument();
    expect(screen.getByText('Degraded (1 degraded, 1 ok)')).toBeInTheDocument();
    expect(screen.getByLabelText('Connected Clients')).toHaveTextContent('Heartbeat 2s ago');
    expect(screen.getByLabelText('Connected Clients')).toHaveTextContent('unmonitored browser tabs');

    // Poll 2: Stale Browser & Disconnected IDE
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh agent health status' }));
      await Promise.resolve();
    });
    expect(screen.getByText('Stale')).toBeInTheDocument();
    expect(screen.getByText('Disconnected')).toBeInTheDocument();

    // Poll 3: Agent drops Offline -> MUST NOT display previous Connected/Stale/Disconnected client state
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh agent health status' }));
      await Promise.resolve();
    });
    expect(screen.queryByLabelText('Connected Clients')).not.toBeInTheDocument();
    expect(screen.getAllByText('Unknown (unmonitored)')).toHaveLength(2);

    expect(logSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
  });
});
