import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockIpcClient } from '../../src/ipc/mock-client';
import { IdePresenceManager } from '../../src/ipc/presence';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { CAPABILITY_CLIENT_PRESENCE, ClientReadiness } from '../../src/ipc/protocol';

describe('M8 IDE Presence Manager & Lifecycle Tests', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('1. registers exactly one IDE session upon connection and sends bounded heartbeats', async () => {
        const client = new MockIpcClient();
        client.setAllow();
        const manager = new IdePresenceManager(client, {
            clientVersion: '0.1.0',
            heartbeatIntervalMs: 5_000,
            reconnectIntervalMs: 0,
        });

        manager.start();
        await Promise.resolve();
        await Promise.resolve();

        expect(client.registeredSessions).toHaveLength(1);
        expect(client.registeredSessions[0].clientType).toBe('ide');
        expect(client.registeredSessions[0].readiness).toBe('ready');
        const firstSession = manager.getSessionId();
        expect(firstSession).toBe('mock-session-1');

        // Repeated registerNow does not duplicate sessions
        await manager.registerNow();
        expect(client.registeredSessions).toHaveLength(1);

        // Advance interval -> heartbeat emitted without overlapping calls
        await vi.advanceTimersByTimeAsync(5_000);
        expect(client.heartbeats).toHaveLength(1);
        expect(client.heartbeats[0]).toEqual({
            sessionId: firstSession,
            readiness: 'ready',
        });

        await manager.stop();
        expect(client.unregisteredSessions).toEqual([firstSession]);
    });

    it('2. heartbeats remain isolated from enforcement controller dispatch tickets', async () => {
        const client = new MockIpcClient();
        client.setAllow();
        const controller = new VsCodeEnforcementController(client);
        const manager = new IdePresenceManager(client, {
            heartbeatIntervalMs: 2_000,
            reconnectIntervalMs: 0,
        });

        manager.start();
        await Promise.resolve();
        await Promise.resolve();

        const ticket = await controller.startSubmission('hello world');
        expect(ticket.state).toBe('AUTHORIZED');
        const ticketIdBefore = ticket.id;

        await vi.advanceTimersByTimeAsync(4_000);
        expect(client.heartbeats.length).toBeGreaterThanOrEqual(2);

        // Ticket remains untouched until explicit dispatch transition
        expect(controller.getActiveTicket()?.id).toBe(ticketIdBefore);
        expect(controller.getActiveTicket()?.state).toBe('AUTHORIZED');

        await manager.stop();
    });

    it('3. re-registers cleanly with a new session ID after disconnect/daemon restart', async () => {
        const client = new MockIpcClient();
        client.setAllow();
        const manager = new IdePresenceManager(client, {
            heartbeatIntervalMs: 5_000,
            reconnectIntervalMs: 0,
        });

        manager.start();
        await Promise.resolve();
        await Promise.resolve();
        expect(manager.getSessionId()).toBe('mock-session-1');

        // Simulate daemon restart disconnect -> clear stale sessionId
        client.setConnected(false);
        expect(manager.getSessionId()).toBeNull();

        // Advance time while disconnected: no heartbeat noise
        await vi.advanceTimersByTimeAsync(10_000);
        expect(client.heartbeats).toHaveLength(0);

        // Reconnect: fresh registration occurs automatically
        client.setConnected(true);
        await Promise.resolve();
        await Promise.resolve();
        expect(client.registeredSessions).toHaveLength(2);
        expect(manager.getSessionId()).toBe('mock-session-2');

        await manager.stop();
    });

    it('4. handles legacy agents lacking client_presence capability or returning invalid_request gracefully', async () => {
        // Case A: capability missing from HelloResponse
        const legacyCapClient = new MockIpcClient();
        legacyCapClient.setAllow();
        legacyCapClient.setCapabilities([]);
        const mgrA = new IdePresenceManager(legacyCapClient, { reconnectIntervalMs: 0 });

        mgrA.start();
        await Promise.resolve();
        expect(mgrA.isLegacyUnsupported()).toBe(true);
        expect(legacyCapClient.registeredSessions).toHaveLength(0);

        // Normal inspection still functions cleanly
        const inspectResp = await legacyCapClient.inspect({
            source: 'VSCode',
            ai_service: 'github_copilot',
            content: 'neutral prompt',
            timestamp: Date.now(),
        });
        expect(inspectResp.action).toBe('Allow');
        await mgrA.stop();

        // Case B: server throws invalid_request on RegisterClient
        const legacyErrClient = new MockIpcClient();
        legacyErrClient.setCapabilities([CAPABILITY_CLIENT_PRESENCE]);
        legacyErrClient.setRegisterClientHandler(async () => {
            throw new Error('invalid_request: Unknown message type: RegisterClient');
        });
        const mgrB = new IdePresenceManager(legacyErrClient, { reconnectIntervalMs: 0 });
        mgrB.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(mgrB.isLegacyUnsupported()).toBe(true);
        expect(mgrB.getSessionId()).toBeNull();
        await mgrB.stop();
    });

    it('5. reports accurate Degraded readiness and preserves independent sessions across two windows', async () => {
        const client1 = new MockIpcClient();
        const client2 = new MockIpcClient();
        let readiness1: ClientReadiness = 'ready';
        const mgr1 = new IdePresenceManager(client1, {
            readinessProvider: () => readiness1,
            heartbeatIntervalMs: 3_000,
            reconnectIntervalMs: 0,
        });
        const mgr2 = new IdePresenceManager(client2, {
            readinessProvider: () => 'degraded',
            heartbeatIntervalMs: 3_000,
            reconnectIntervalMs: 0,
        });

        mgr1.start();
        mgr2.start();
        await Promise.resolve();
        await Promise.resolve();

        expect(client1.registeredSessions[0].readiness).toBe('ready');
        expect(client2.registeredSessions[0].readiness).toBe('degraded');

        readiness1 = 'degraded';
        await vi.advanceTimersByTimeAsync(3_000);
        expect(client1.heartbeats[0].readiness).toBe('degraded');

        await mgr1.stop();
        await mgr2.stop();
        expect(client1.unregisteredSessions).toHaveLength(1);
        expect(client2.unregisteredSessions).toHaveLength(1);
    });
});
