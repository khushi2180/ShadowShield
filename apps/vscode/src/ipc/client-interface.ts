import {
    AuthenticateResponse,
    HelloResponse,
    HealthResponse,
    EvaluateAiAccessResponse,
    InspectRequest,
    InspectResponse,
    AiAccessMode,
    ClientType,
    ClientReadiness,
    RegisterClientResponse,
    ClientHeartbeatResponse,
    UnregisterClientResponse,
} from './protocol';

/**
 * Standard interface for communication with the ShadowShield security agent.
 * Implemented by MockIpcClient in V1 / Phase 1, and real Unix Domain Socket IPC in V2 / Phase 2 (after R1/R2 approval).
 */
export interface IIpcClient {
    isConnected(): boolean;
    connect?(): Promise<void>;
    authenticate(token: string): Promise<AuthenticateResponse>;
    hello(extensionVersion: string): Promise<HelloResponse>;
    health(): Promise<HealthResponse>;
    evaluateAiAccess(serviceId: string, mode: AiAccessMode): Promise<EvaluateAiAccessResponse>;
    inspect(request: InspectRequest): Promise<InspectResponse>;
    disconnect(): void;
    getCapabilities?(): string[];
    onConnected?(listener: () => void): () => void;
    onDisconnected?(listener: () => void): () => void;
    registerClient?(
        clientType: ClientType,
        clientVersion: string,
        readiness: ClientReadiness
    ): Promise<RegisterClientResponse>;
    clientHeartbeat?(
        sessionId: string,
        readiness: ClientReadiness
    ): Promise<ClientHeartbeatResponse>;
    unregisterClient?(sessionId: string): Promise<UnregisterClientResponse>;
}
