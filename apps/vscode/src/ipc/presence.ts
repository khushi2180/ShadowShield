import { IIpcClient } from './client-interface';
import {
    CAPABILITY_CLIENT_PRESENCE,
    ClientReadiness,
} from './protocol';

export interface IdePresenceOptions {
    clientVersion?: string;
    readinessProvider?: () => ClientReadiness;
    heartbeatIntervalMs?: number;
    reconnectIntervalMs?: number;
    unregisterTimeoutMs?: number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_RECONNECT_INTERVAL_MS = 15_000;
const DEFAULT_UNREGISTER_TIMEOUT_MS = 250;

/**
 * Memory-only presence lifecycle manager for the ShadowShield VS Code extension.
 * Operates independently from inspection/dispatch queues and handles legacy agents gracefully.
 */
export class IdePresenceManager {
    private readonly client: IIpcClient;
    private readonly clientVersion: string;
    private readonly readinessProvider: () => ClientReadiness;
    private readonly heartbeatIntervalOverrideMs?: number;
    private readonly reconnectIntervalMs: number;
    private readonly unregisterTimeoutMs: number;

    private started = false;
    private disposed = false;
    private sessionId: string | null = null;
    private legacyUnsupported = false;
    private registerInFlight = false;
    private heartbeatInFlight = false;
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private reconnectTimer: ReturnType<typeof setInterval> | null = null;
    private unsubConnected?: () => void;
    private unsubDisconnected?: () => void;

    constructor(client: IIpcClient, options?: IdePresenceOptions) {
        this.client = client;
        this.clientVersion = options?.clientVersion || '0.1.0';
        this.readinessProvider = options?.readinessProvider || (() => 'ready');
        this.heartbeatIntervalOverrideMs = options?.heartbeatIntervalMs;
        this.reconnectIntervalMs = options?.reconnectIntervalMs ?? DEFAULT_RECONNECT_INTERVAL_MS;
        this.unregisterTimeoutMs = options?.unregisterTimeoutMs ?? DEFAULT_UNREGISTER_TIMEOUT_MS;
    }

    public getSessionId(): string | null {
        return this.sessionId;
    }

    public isLegacyUnsupported(): boolean {
        return this.legacyUnsupported;
    }

    public start(): void {
        if (this.started || this.disposed) {
            return;
        }
        this.started = true;

        if (typeof this.client.onConnected === 'function') {
            this.unsubConnected = this.client.onConnected(() => {
                this.legacyUnsupported = false;
                void this.registerNow();
            });
        }

        if (typeof this.client.onDisconnected === 'function') {
            this.unsubDisconnected = this.client.onDisconnected(() => {
                this.clearSessionState();
            });
        }

        if (this.client.isConnected()) {
            void this.registerNow();
        }

        if (this.reconnectIntervalMs > 0 && typeof this.client.connect === 'function') {
            this.reconnectTimer = setInterval(() => {
                if (this.disposed || this.client.isConnected() || !this.client.connect) {
                    return;
                }
                void this.client.connect().catch(() => {
                    // Daemon offline; next reconnect tick retries without impacting editor UX.
                });
            }, this.reconnectIntervalMs);
            this.unrefTimer(this.reconnectTimer);
        }
    }

    public async registerNow(): Promise<void> {
        if (
            this.disposed ||
            this.sessionId !== null ||
            this.registerInFlight ||
            this.legacyUnsupported ||
            !this.client.isConnected() ||
            typeof this.client.registerClient !== 'function'
        ) {
            return;
        }

        if (typeof this.client.getCapabilities === 'function') {
            const caps = this.client.getCapabilities();
            if (!caps.includes(CAPABILITY_CLIENT_PRESENCE)) {
                this.legacyUnsupported = true;
                return;
            }
        }

        this.registerInFlight = true;
        try {
            const readiness = this.readinessProvider();
            const resp = await this.client.registerClient('ide', this.clientVersion, readiness);
            if (this.disposed || !this.client.isConnected()) {
                return;
            }
            this.sessionId = resp.session_id;
            const intervalMs =
                this.heartbeatIntervalOverrideMs ??
                Math.max(1000, (resp.heartbeat_interval_secs || 15) * 1000 || DEFAULT_HEARTBEAT_INTERVAL_MS);
            this.startHeartbeatTimer(intervalMs);
        } catch (err: any) {
            const msg = String(err?.message || '');
            if (msg.includes('invalid_request') || msg.includes('Unknown message type')) {
                this.legacyUnsupported = true;
            }
            this.clearSessionState();
        } finally {
            this.registerInFlight = false;
        }
    }

    public async sendHeartbeat(): Promise<void> {
        if (
            this.disposed ||
            this.heartbeatInFlight ||
            !this.sessionId ||
            !this.client.isConnected() ||
            typeof this.client.clientHeartbeat !== 'function'
        ) {
            return;
        }

        const currentSession = this.sessionId;
        this.heartbeatInFlight = true;
        try {
            await this.client.clientHeartbeat(currentSession, this.readinessProvider());
        } catch (err: any) {
            const msg = String(err?.message || '');
            this.clearSessionState();
            if (
                !this.disposed &&
                this.client.isConnected() &&
                (msg.includes('invalid_request') || msg.includes('unauthorized'))
            ) {
                await this.registerNow();
            }
        } finally {
            this.heartbeatInFlight = false;
        }
    }

    public async stop(): Promise<void> {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.stopAllTimers();

        this.unsubConnected?.();
        this.unsubConnected = undefined;
        this.unsubDisconnected?.();
        this.unsubDisconnected = undefined;

        const sessionToUnregister = this.sessionId;
        this.sessionId = null;

        if (
            sessionToUnregister &&
            this.client.isConnected() &&
            typeof this.client.unregisterClient === 'function'
        ) {
            try {
                await this.withTimeout(
                    this.client.unregisterClient(sessionToUnregister),
                    this.unregisterTimeoutMs
                );
            } catch {
                // Best-effort unregister on deactivate; server will expire session monotonically if unreachable.
            }
        }
    }

    private startHeartbeatTimer(intervalMs: number): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
        }
        this.heartbeatTimer = setInterval(() => {
            void this.sendHeartbeat();
        }, intervalMs);
        this.unrefTimer(this.heartbeatTimer);
    }

    private clearSessionState(): void {
        this.sessionId = null;
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    private stopAllTimers(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        if (this.reconnectTimer) {
            clearInterval(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private unrefTimer(timer: ReturnType<typeof setInterval>): void {
        if (typeof (timer as any)?.unref === 'function') {
            (timer as any).unref();
        }
    }

    private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | void> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(), timeoutMs);
            promise.then(
                () => {
                    clearTimeout(timer);
                    resolve();
                },
                () => {
                    clearTimeout(timer);
                    resolve();
                }
            );
        });
    }
}
