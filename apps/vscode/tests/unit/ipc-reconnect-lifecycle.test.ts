import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { RealIpcClient } from '../../src/ipc/real-client';
import { encodeLengthPrefixedFrame, StreamFrameDecoder } from '../../src/ipc/framing';
import { PROTOCOL_VERSION } from '../../src/ipc/protocol';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { PromptViewProvider } from '../../src/ui/prompt-view-provider';
import { ControlledDispatcher } from '../../src/model/dispatcher';
import { NEUTRAL_PROMPT_1 } from '../fixtures/neutral-fixtures';

function createFakeAgentTransport(options: {
    expectedToken: () => string;
    aiDecision?: 'Allow' | 'Coach' | 'Block';
    dlpAction?: 'Allow' | 'Coach' | 'Block';
    failOnConnect?: boolean;
}) {
    let connectCalls = 0;
    const receivedTypes: string[] = [];
    const activeSockets: any[] = [];

    const connectFn = vi.fn(() => {
        connectCalls++;
        const mockSocket: any = new EventEmitter();
        mockSocket.destroyed = false;
        activeSockets.push(mockSocket);

        if (options.failOnConnect) {
            setTimeout(() => {
                mockSocket.emit('error', new Error('ENOENT: socket unavailable'));
            }, 2);
            return mockSocket;
        }

        const decoder = new StreamFrameDecoder();
        let authenticated = false;

        mockSocket.destroy = vi.fn(() => {
            mockSocket.destroyed = true;
        });

        mockSocket.write = vi.fn((chunk: Buffer, cb?: (err?: Error | null) => void) => {
            const frames = decoder.feed(chunk);
            if (cb) cb(null);

            for (const req of frames as any[]) {
                receivedTypes.push(req.type);
                setTimeout(() => {
                    if (mockSocket.destroyed) return;
                    let resp: any;

                    if (req.type === 'Authenticate') {
                        const valid = req.payload?.token === options.expectedToken();
                        if (valid) {
                            authenticated = true;
                            resp = {
                                protocol_version: PROTOCOL_VERSION,
                                request_id: req.request_id,
                                type: 'AuthenticateResponse',
                                payload: { authenticated: true },
                            };
                        } else {
                            resp = {
                                protocol_version: PROTOCOL_VERSION,
                                request_id: req.request_id,
                                type: 'Error',
                                payload: { code: 'unauthorized', message: 'Invalid authentication token' },
                            };
                        }
                    } else if (!authenticated) {
                        resp = {
                            protocol_version: PROTOCOL_VERSION,
                            request_id: req.request_id,
                            type: 'Error',
                            payload: { code: 'unauthorized', message: 'Authentication required' },
                        };
                    } else if (req.type === 'Hello') {
                        resp = {
                            protocol_version: PROTOCOL_VERSION,
                            request_id: req.request_id,
                            type: 'HelloResponse',
                            payload: {
                                agent_version: '0.1.0-test',
                                protocol_version: PROTOCOL_VERSION,
                                compatible: true,
                            },
                        };
                    } else if (req.type === 'EvaluateAiAccess') {
                        const decision = options.aiDecision || 'Allow';
                        resp = {
                            protocol_version: PROTOCOL_VERSION,
                            request_id: req.request_id,
                            type: 'EvaluateAiAccessResponse',
                            payload: {
                                service_id: req.payload.service_id,
                                classification: decision === 'Coach' ? 'Unknown' : 'Approved',
                                mode: req.payload.mode,
                                decision,
                                reason: decision === 'Coach' ? 'UnknownService' : 'ApprovedService',
                            },
                        };
                    } else if (req.type === 'Inspect') {
                        const action = options.dlpAction || 'Allow';
                        resp = {
                            protocol_version: PROTOCOL_VERSION,
                            request_id: req.request_id,
                            type: 'InspectResponse',
                            payload: {
                                detections_count: 0,
                                detections: [],
                                risk_assessment: { score: 0, level: 'Low', primary_detection_index: null },
                                action,
                                sanitized_content: null,
                                processing_duration_ms: 1,
                            },
                        };
                    }

                    if (resp) {
                        mockSocket.emit('data', encodeLengthPrefixedFrame(resp));
                    }
                }, 2);
            }
        });

        setTimeout(() => mockSocket.emit('connect'), 2);
        return mockSocket;
    });

    return {
        connectFn,
        getConnectCalls: () => connectCalls,
        getReceivedTypes: () => [...receivedTypes],
        dropCurrentSocket: () => {
            const latest = activeSockets[activeSockets.length - 1];
            if (latest && !latest.destroyed) {
                latest.destroyed = true;
                latest.emit('close');
            }
        },
    };
}

describe('VS Code RealIpcClient Connection Lifecycle & Auto-Connect Regression', () => {
    let tempDir: string;
    let tokenPath: string;
    let socketPath: string;
    let currentToken: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadowshield-ipc-diag-'));
        tokenPath = path.join(tempDir, 'auth.token');
        socketPath = path.join(tempDir, 'agent.sock');
        currentToken = 'a'.repeat(64);
        fs.writeFileSync(tokenPath, currentToken);
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('1. Unconnected RealIpcClient automatically connects during startSubmission and authorizes neutral prompt', async () => {
        const transport = createFakeAgentTransport({
            expectedToken: () => currentToken,
            aiDecision: 'Allow',
            dlpAction: 'Allow',
        });

        const client = new RealIpcClient({
            tokenPath,
            socketPath,
            connectFn: transport.connectFn,
        });

        // Pre-fix bug condition: fresh RealIpcClient has isConnected() === false
        expect(client.isConnected()).toBe(false);

        const controller = new VsCodeEnforcementController(client);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        expect(client.isConnected()).toBe(true);
        expect(transport.getConnectCalls()).toBe(1);
        expect(transport.getReceivedTypes()).toEqual([
            'Authenticate',
            'Hello',
            'EvaluateAiAccess',
            'Inspect',
        ]);
        expect(ticket.state).toBe('AUTHORIZED');
        expect(ticket.authorizedContent).toBe(NEUTRAL_PROMPT_1);
        client.disconnect();
    });

    it('2. Reconnects seamlessly with rotated auth.token after daemon disconnect', async () => {
        const transport = createFakeAgentTransport({
            expectedToken: () => currentToken,
            aiDecision: 'Allow',
            dlpAction: 'Allow',
        });

        const client = new RealIpcClient({
            tokenPath,
            socketPath,
            connectFn: transport.connectFn,
        });
        const controller = new VsCodeEnforcementController(client);

        const ticket1 = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        expect(ticket1.state).toBe('AUTHORIZED');

        // Simulate daemon restart & token rotation
        transport.dropCurrentSocket();
        expect(client.isConnected()).toBe(false);

        currentToken = 'b'.repeat(64);
        fs.writeFileSync(tokenPath, currentToken);

        const ticket2 = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        expect(client.isConnected()).toBe(true);
        expect(transport.getConnectCalls()).toBe(2);
        expect(ticket2.state).toBe('AUTHORIZED');
        client.disconnect();
    });

    it('3. Fails closed without model dispatch when socket is unreachable or token is missing', async () => {
        fs.unlinkSync(tokenPath);
        const transport = createFakeAgentTransport({
            expectedToken: () => currentToken,
            failOnConnect: true,
        });

        const client = new RealIpcClient({
            tokenPath,
            socketPath,
            connectFn: transport.connectFn,
        });
        const controller = new VsCodeEnforcementController(client);

        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        expect(client.isConnected()).toBe(false);
        expect(ticket.state).toBe('INVALIDATED');
        expect(controller.getBanner().type).toBe('Disconnected');
        expect(controller.getBanner().title).toBe('Protection Unavailable (Fail Closed)');

        const mockModel = {
            id: 'gpt-4o-mini',
            vendor: 'copilot',
            sendRequest: vi.fn(),
        };
        await expect(ControlledDispatcher.dispatchToModel(ticket, mockModel)).rejects.toThrow(
            /unauthorized state "INVALIDATED"/
        );
        expect(mockModel.sendRequest).not.toHaveBeenCalled();
    });

    it('4. PromptViewProvider initiates connection on webview open and survives webview reload', async () => {
        const transport = createFakeAgentTransport({
            expectedToken: () => currentToken,
            aiDecision: 'Coach',
            dlpAction: 'Allow',
        });

        const client = new RealIpcClient({
            tokenPath,
            socketPath,
            connectFn: transport.connectFn,
        });
        const controller = new VsCodeEnforcementController(client);
        const mockModel = {
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            vendor: 'copilot',
            family: 'gpt-4o-mini',
            sendRequest: vi.fn(async () => ({
                text: (async function* () {
                    yield 'OK';
                })(),
            })),
        };
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [mockModel]),
            },
            LanguageModelChatMessage: {
                User: (content: string) => ({ role: 1, content }),
            },
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });

        const createView = () => ({
            webview: {
                options: {},
                onDidReceiveMessage: vi.fn(),
                html: '',
            },
            onDidDispose: vi.fn(),
        });

        provider.resolveWebviewView(createView() as any, {} as any, {} as any);
        await new Promise((r) => setTimeout(r, 30));
        expect(client.isConnected()).toBe(true);

        // Reload webview — client stays connected, does not create duplicate connections
        provider.resolveWebviewView(createView() as any, {} as any, {} as any);
        await provider.refreshAvailableModels();
        expect(client.isConnected()).toBe(true);
        expect(transport.getConnectCalls()).toBe(1);

        // Full submission reaches AI Access Coach -> Proceed -> DLP -> Model Dispatch
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        expect(controller.getActiveTicket()?.state).toBe('PENDING');
        expect(mockModel.sendRequest).not.toHaveBeenCalled();

        await provider.handleWebviewMessage({
            type: 'coachProceed',
            prompt: NEUTRAL_PROMPT_1,
            modelId: 'gpt-4o-mini',
        });
        expect(controller.getActiveTicket()?.state).toBe('CONSUMED');
        expect(mockModel.sendRequest).toHaveBeenCalledTimes(1);
        client.disconnect();
    });

    it('5. Mid-session disconnect during PENDING coach fails closed on Proceed rather than reconnecting silently', async () => {
        const transport = createFakeAgentTransport({
            expectedToken: () => currentToken,
            aiDecision: 'Coach',
            dlpAction: 'Allow',
        });

        const client = new RealIpcClient({
            tokenPath,
            socketPath,
            connectFn: transport.connectFn,
        });
        const controller = new VsCodeEnforcementController(client);

        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        expect(ticket.state).toBe('PENDING');

        // Agent drops while Coach banner is awaiting user confirmation
        transport.dropCurrentSocket();
        expect(client.isConnected()).toBe(false);

        const proceeded = await controller.handleCoachProceed(
            ticket.id,
            NEUTRAL_PROMPT_1,
            undefined,
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' },
            'github_copilot'
        );
        expect(proceeded.state).toBe('INVALIDATED');
        expect(controller.getBanner().type).toBe('Disconnected');
    });
});
