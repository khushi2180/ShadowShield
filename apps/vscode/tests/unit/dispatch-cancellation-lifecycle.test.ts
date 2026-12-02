import { describe, it, expect, beforeEach, vi } from 'vitest';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { PromptViewProvider } from '../../src/ui/prompt-view-provider';
import { MockIpcClient } from '../../src/ipc/mock-client';
import { NEUTRAL_PROMPT_1, NEUTRAL_PROMPT_2 } from '../fixtures/neutral-fixtures';

function createMockWebviewView() {
    let html = '';
    return {
        webview: {
            options: {},
            onDidReceiveMessage: vi.fn(),
            postMessage: vi.fn(),
            set html(val: string) {
                html = val;
            },
            get html() {
                return html;
            },
        },
        onDidDispose: vi.fn(),
    } as any;
}

function createCancellationTokenSourceClass() {
    return class MockCancellationTokenSource {
        public disposed = false;
        private listeners = new Set<() => void>();
        public token = {
            isCancellationRequested: false,
            onCancellationRequested: (listener: () => void) => {
                if (this.token.isCancellationRequested) {
                    listener();
                    return { dispose: () => {} };
                }
                this.listeners.add(listener);
                return {
                    dispose: () => {
                        this.listeners.delete(listener);
                    },
                };
            },
        };
        public cancel() {
            this.token.isCancellationRequested = true;
            for (const l of this.listeners) {
                l();
            }
            this.listeners.clear();
        }
        public dispose() {
            this.disposed = true;
            this.listeners.clear();
        }
    };
}

function createCancellationAwareModel(options?: {
    chunks?: string[];
    delayPerChunkMs?: number;
    providerError?: Error;
    onChunkWaiter?: () => Promise<void>;
}) {
    const receivedTokens: any[] = [];
    const registeredSubscriptions: number[] = [];

    const model = {
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        vendor: 'copilot',
        family: 'gpt-4o-mini',
        sendRequest: vi.fn(async (_messages: any[], _reqOptions: any, token: any) => {
            receivedTokens.push(token);

            // Mirror GitHub Copilot Chat (`Yj._provideLanguageModelResponse` -> `makeChatRequest2`)
            if (!token || typeof token.onCancellationRequested !== 'function') {
                throw new TypeError('token.onCancellationRequested is not a function');
            }
            if (token.isCancellationRequested) {
                throw new Error('Request rejected: token was already cancelled');
            }

            let listenerFired = false;
            const sub = token.onCancellationRequested(() => {
                listenerFired = true;
            });
            registeredSubscriptions.push(1);

            if (options?.providerError) {
                sub?.dispose?.();
                throw options.providerError;
            }

            const chunks = options?.chunks ?? ['TEST', ' SUCCESS', 'FUL'];
            return {
                text: (async function* () {
                    try {
                        for (const ch of chunks) {
                            if (options?.onChunkWaiter) {
                                await options.onChunkWaiter();
                            }
                            if (options?.delayPerChunkMs) {
                                await new Promise((r) => setTimeout(r, options.delayPerChunkMs));
                            }
                            if (listenerFired || token.isCancellationRequested) {
                                throw new Error('Stream aborted due to cancellation');
                            }
                            yield ch;
                        }
                    } finally {
                        sub?.dispose?.();
                    }
                })(),
            };
        }),
    };

    return { model, receivedTokens, registeredSubscriptions };
}

describe('M4.1 Dispatch Cancellation Token Lifecycle Regression Tests', () => {
    let client: MockIpcClient;
    let controller: VsCodeEnforcementController;

    beforeEach(() => {
        vi.clearAllMocks();
        client = new MockIpcClient();
        client.setAllow();
        controller = new VsCodeEnforcementController(client);
    });

    it('1. Normal dispatch receives a non-cancelled token implementing onCancellationRequested', async () => {
        const { model, receivedTokens } = createCancellationAwareModel();
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: 'Reply with exactly: TEST SUCCESSFUL',
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(receivedTokens).toHaveLength(1);
        expect(receivedTokens[0].isCancellationRequested).toBe(false);
        expect(typeof receivedTokens[0].onCancellationRequested).toBe('function');
        expect(provider.getState().lastResponse).toBe('TEST SUCCESSFUL');
        expect(controller.getActiveTicket()?.state).toBe('CONSUMED');
    });

    it('2 & 10. Successful dispatch after idle webview reload shows no false cancellation banner', async () => {
        const { model } = createCancellationAwareModel();
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);
        await provider.refreshAvailableModels();

        expect(controller.getBanner().type).toBe('None');
        expect(view2.webview.html).not.toContain('Submission Cancelled');

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(provider.getState().lastResponse).toBe('TEST SUCCESSFUL');
        expect(controller.getBanner().title).toBe('Response Received');
    });

    it('3. Two consecutive successful submissions each receive a fresh uncancelled token', async () => {
        const { model, receivedTokens } = createCancellationAwareModel({
            chunks: ['First ', 'response.'],
        });
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        expect(provider.getState().lastResponse).toBe('First response.');

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_2,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        expect(provider.getState().lastResponse).toBe('First response.');

        expect(receivedTokens).toHaveLength(2);
        expect(receivedTokens[0]).not.toBe(receivedTokens[1]);
        expect(receivedTokens[0].isCancellationRequested).toBe(false);
        expect(receivedTokens[1].isCancellationRequested).toBe(false);
    });

    it('4. Cancellation during active streaming triggers token listener and stops stream', async () => {
        let releaseSecondChunk!: () => void;
        let firstChunkDone!: () => void;
        const firstChunkReady = new Promise<void>((r) => {
            firstChunkDone = r;
        });

        let chunkIdx = 0;
        const { model, receivedTokens } = createCancellationAwareModel({
            chunks: ['Part1', 'Part2'],
            onChunkWaiter: async () => {
                chunkIdx++;
                if (chunkIdx === 2) {
                    firstChunkDone();
                    await new Promise<void>((r) => {
                        releaseSecondChunk = r;
                    });
                }
            },
        });
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        const submitPromise = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        await firstChunkReady;
        provider.resetSession();
        expect(receivedTokens[0].isCancellationRequested).toBe(true);

        releaseSecondChunk();
        await submitPromise;
        expect(provider.getState().lastResponse).toBeUndefined();
    });

    it('5. Previous dispatch cleanup cannot cancel or clear a newer active dispatch', async () => {
        let releaseOldDispatch!: () => void;
        let callNum = 0;
        const tokens: any[] = [];

        const model = {
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            vendor: 'copilot',
            family: 'gpt-4o-mini',
            sendRequest: vi.fn(async (_msgs: any[], _opts: any, token: any) => {
                callNum++;
                tokens.push(token);
                if (callNum === 1) {
                    await new Promise<void>((r) => {
                        releaseOldDispatch = r;
                    });
                    return { text: (async function* () { yield 'Old'; })() };
                }
                return {
                    text: (async function* () {
                        await new Promise((r) => setTimeout(r, 20));
                        expect(token.isCancellationRequested).toBe(false);
                        yield 'New clean output';
                    })(),
                };
            }),
        };

        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        const p1 = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        await new Promise((r) => setTimeout(r, 10));

        // Reload starts a clean session and submits second request while first is still settling
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        const p2 = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_2,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        // Release old dispatch right while p2 is running
        await new Promise((r) => setTimeout(r, 5));
        releaseOldDispatch();
        await Promise.all([p1, p2]);

        expect(tokens).toHaveLength(2);
        expect(tokens[0].isCancellationRequested).toBe(true);
        expect(tokens[1].isCancellationRequested).toBe(false);
        expect(provider.getState().lastResponse).toBe('New clean output');
    });

    it('6. Unrelated model refresh does not cancel an active dispatch', async () => {
        let onDidChangeCallback: (() => void) | undefined;
        let releaseStream!: () => void;
        const { model, receivedTokens } = createCancellationAwareModel({
            chunks: ['Refresh ', 'safe'],
            onChunkWaiter: async () => {
                if (releaseStream) return;
                await new Promise<void>((r) => {
                    releaseStream = r;
                });
            },
        });
        const extraModel = {
            id: 'copilot-fast',
            name: 'Copilot Fast',
            vendor: 'copilot',
            family: 'copilot-fast',
        };

        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [model, extraModel]),
                onDidChangeChatModels: (cb: () => void) => {
                    onDidChangeCallback = cb;
                    return { dispose: () => {} };
                },
            },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();
        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'gpt-4o-mini',
        });

        const submitPromise = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        await new Promise((r) => setTimeout(r, 15));
        onDidChangeCallback?.();
        await new Promise((r) => setTimeout(r, 10));

        expect(receivedTokens[0].isCancellationRequested).toBe(false);
        releaseStream();
        await submitPromise;
        expect(provider.getState().lastResponse).toBe('Refresh safe');
    });

    it('7. Webview disposal invalidates active ticket and cancels active dispatch token', async () => {
        let releaseWait!: () => void;
        const { model, receivedTokens } = createCancellationAwareModel({
            chunks: ['Should abort'],
            onChunkWaiter: async () => {
                await new Promise<void>((r) => {
                    releaseWait = r;
                });
            },
        });
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        const submitPromise = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        await new Promise((r) => setTimeout(r, 15));

        const activeTicket = controller.getActiveTicket()!;
        provider.handleDisposal();

        expect(receivedTokens[0].isCancellationRequested).toBe(true);
        expect(activeTicket.state).toBe('INVALIDATED');
        expect(provider.isWebviewDisposed()).toBe(true);

        releaseWait();
        await submitPromise;
    });

    it('8. Provider errors fail safely, consume ticket, and never trigger automatic retry', async () => {
        const { model } = createCancellationAwareModel({
            providerError: new Error('Rate limit exceeded (429)'),
        });
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(model.sendRequest).toHaveBeenCalledTimes(1);
        expect(controller.getActiveTicket()?.state).toBe('CONSUMED');
        expect(controller.getBanner().title).toBe('Dispatch Failed');
        expect(controller.getBanner().message).toContain('Rate limit exceeded');
        expect(provider.getState().lastResponse).toBeUndefined();
    });

    it('9. Complete single-access response streaming remains intact with real token', async () => {
        let getterCount = 0;
        const model = {
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            vendor: 'copilot',
            family: 'gpt-4o-mini',
            sendRequest: vi.fn(async (_msgs: any[], _opts: any, token: any) => {
                if (typeof token?.onCancellationRequested !== 'function') {
                    throw new TypeError('token.onCancellationRequested is not a function');
                }
                return {
                    get text() {
                        getterCount++;
                        return (async function* () {
                            yield 'ALPHA ';
                            yield 'BRAVO ';
                            yield 'CHARLIE';
                        })();
                    },
                };
            }),
        };
        const mockVscode = {
            lm: { selectChatModels: vi.fn(async () => [model]) },
            LanguageModelChatMessage: { User: (c: string) => ({ role: 1, content: c }) },
            CancellationTokenSource: createCancellationTokenSourceClass(),
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(createMockWebviewView(), {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: 'Reply with exactly: ALPHA BRAVO CHARLIE',
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(getterCount).toBe(1);
        expect(provider.getState().lastResponse).toBe('ALPHA BRAVO CHARLIE');
    });
});
