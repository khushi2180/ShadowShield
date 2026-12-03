import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { App } from '../src/App';
import { TauriStatusService } from '../src/services/TauriStatusService';
import { IPC_CONSTANTS } from '../src/types/ipc';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

describe('M7 Desktop UI status tiles, timestamps, and refresh controls', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('displays Authenticated IPC state, preserves last healthy poll across offline fault, and supports Refresh Status', async () => {
    const mockedInvoke = vi.mocked(invoke);
    mockedInvoke
      .mockResolvedValueOnce({
        state: 'Online',
        health: {
          agent_running: true,
          inspection_engine_available: true,
          protocol_version: 1,
        },
        agent_version: '0.1.0-m7',
        browser_protection: 'Unknown (unmonitored)',
        ide_protection: 'Unknown (unmonitored)',
        status_reason: 'Authenticated Health passed',
      })
      .mockResolvedValueOnce({
        state: 'Offline',
        health: null,
        agent_version: null,
        browser_protection: 'Unknown (unmonitored)',
        ide_protection: 'Unknown (unmonitored)',
        status_reason: 'Agent socket unavailable',
      })
      .mockResolvedValueOnce({
        state: 'Stale',
        health: null,
        agent_version: null,
        browser_protection: 'Unknown (unmonitored)',
        ide_protection: 'Unknown (unmonitored)',
        status_reason: 'Health check exceeded 3000 ms timeout',
      });

    const service = new TauriStatusService();
    render(<App service={service} />);

    // Poll 1 -> Online + Authenticated IPC + agent version + recorded healthy poll
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Authenticated')).toBeInTheDocument();
    expect(screen.getByText('Agent v0.1.0-m7')).toBeInTheDocument();
    expect(screen.getByText('IPC v1')).toBeInTheDocument();
    const checkedEl = screen.getByLabelText('Last health check timestamp');
    expect(checkedEl.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    const healthyPollEl = screen.getByLabelText('Last successful health poll');
    expect(healthyPollEl.textContent).not.toContain('None yet');
    expect(healthyPollEl.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(
      screen.getByText(/VS Code fails closed when agent unavailable.*Chrome enforces independently/i)
    ).toBeInTheDocument();
    const savedHealthyPollText = healthyPollEl.textContent;

    // Poll 2 via Refresh Status button -> Offline + Disconnected IPC while retaining last healthy timestamp
    const refreshBtn = screen.getByRole('button', { name: 'Refresh agent health status' });
    await act(async () => {
      fireEvent.click(refreshBtn);
      await Promise.resolve();
    });
    expect(screen.getByText('Disconnected')).toBeInTheDocument();
    expect(screen.getByLabelText('Last successful health poll').textContent).toBe(savedHealthyPollText);

    // Poll 3 via interval -> Stale + Timed Out IPC
    await act(async () => {
      vi.advanceTimersByTime(IPC_CONSTANTS.TRAY_POLL_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(screen.getByText('Timed Out')).toBeInTheDocument();
  });
});
