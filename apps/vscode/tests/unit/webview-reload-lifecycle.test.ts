import { describe, it, expect, beforeEach, vi } from 'vitest';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { PromptViewProvider } from '../../src/ui/prompt-view-provider';
import { ControlledDispatcher } from '../../src/model/dispatcher';
import { MockIpcClient } from '../../src/ipc/mock-client';
import { NEUTRAL_PROMPT_1, NEUTRAL_SANITIZED_SNIPPET } from '../fixtures/neutral-fixtures';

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

function makeMockVsCode(modelOverride?: any) {
    const defaultModel = modelOverride || {
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        vendor: 'copilot',
        family: 'gpt-4o-mini',
        sendRequest: vi.fn(async () => ({
            text: (async function* () {
                yield 'Complete response';
            })(),
        })),
    };
    return {
        lm: {
            selectChatModels: vi.fn(async (opts?: { vendor?: string }) => {
                if (opts?.vendor && opts.vendor !== 'copilot') return [];
                return [defaultModel];
            }),
        },
        LanguageModelChatMessage: {
            User: (content: string) => ({ role: 1, content }),
        },
        CancellationTokenSource: class {
            private listeners: Array<() => void> = [];
            public token = {
                isCancellationRequested: false,
                onCancellationRequested: (listener: () => void) => {
                    this.listeners.push(listener);
                    return { dispose: () => {} };
                },
            };
            public cancel() {
                this.token.isCancellationRequested = true;
                for (const l of this.listeners) l();
            }
            public dispose() {
                this.listeners = [];
            }
        },
        model: defaultModel,
    };
}

describe('Webview Reload & Lifecycle Cancellation UI Integrity', () => {
    let client: MockIpcClient;
    let controller: VsCodeEnforcementController;

    beforeEach(() => {
        vi.clearAllMocks();
        client = new MockIpcClient();
        client.setAllow();
        controller = new VsCodeEnforcementController(client);
    });

    it('1. Initial composer opening displays no false cancellation warning', async () => {
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        expect(controller.getActiveTicket()).toBeNull();
        expect(controller.getBanner().type).toBe('None');
        expect(provider.getState().banner.type).toBe('None');
        expect(view.webview.html).not.toContain('Submission Cancelled');
        expect(view.webview.html).not.toContain('Webview reloaded');
    });

    it('2. Idle webview reload displays no false cancellation warning', async () => {
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);
        await provider.refreshAvailableModels();

        expect(controller.getBanner().type).toBe('None');
        expect(view2.webview.html).not.toContain('Submission Cancelled');
        expect(view2.webview.html).not.toContain('Webview reloaded');
    });

    it('3. Reload after completed response clears old response without showing cancellation banner', async () => {
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(provider.getState().lastResponse).toBe('Complete response');
        expect(controller.getActiveTicket()?.state).toBe('CONSUMED');

        // Simulate Developer: Reload Window / panel reload while idle after completion
        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);
        await provider.refreshAvailableModels();

        expect(provider.getState().lastResponse).toBeUndefined();
        expect(controller.getBanner().type).toBe('None');
        expect(view2.webview.html).not.toContain('Submission Cancelled');
    });

    it('4. Reload after consumed ticket preserves CONSUMED immutability without cancellation warning', async () => {
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const consumedTicket = controller.getActiveTicket()!;
        expect(consumedTicket.state).toBe('CONSUMED');

        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);

        expect(consumedTicket.state).toBe('CONSUMED');
        expect(controller.getBanner().type).toBe('None');
        expect(view2.webview.html).not.toContain('Submission Cancelled');
    });

    it('5. Reload during active inspection invalidates pending operation and shows cancellation warning', async () => {
        let resolveInspect!: (val: any) => void;
        client.inspect = vi.fn(
            () =>
                new Promise((resolve) => {
                    resolveInspect = resolve;
                })
        );

        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const submitPromise = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        // Wait until inspect() is actually in flight
        await new Promise((r) => setTimeout(r, 10));
        const inFlightTicket = controller.getActiveTicket()!;
        expect(controller.isBusy()).toBe(true);
        expect(inFlightTicket.state).toBe('PENDING');

        // Reload while inspecting
        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);

        expect(inFlightTicket.state).toBe('INVALIDATED');
        expect(controller.isBusy()).toBe(false);
        expect(controller.getBanner().type).toBe('Block');
        expect(controller.getBanner().title).toBe('Submission Cancelled');

        // Late inspect completion must not authorize or dispatch
        resolveInspect({
            detections_count: 0,
            detections: [],
            risk_assessment: { score: 0, level: 'Low', primary_detection_index: null },
            action: 'Allow',
            sanitized_content: null,
            processing_duration_ms: 1,
        });
        await submitPromise;

        expect(inFlightTicket.state).toBe('INVALIDATED');
        expect(mockVscode.model.sendRequest).not.toHaveBeenCalled();
    });

    it('6. Reload during AI Access Coach invalidates authorization and blocks stale Proceed', async () => {
        client.setAiAccessCoach();
        const inspectSpy = vi.spyOn(client, 'inspect');
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const coachTicket = controller.getActiveTicket()!;
        expect(coachTicket.state).toBe('PENDING');
        expect(coachTicket.coachReason).toBe('AiAccess');

        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);

        expect(coachTicket.state).toBe('INVALIDATED');
        expect(controller.getBanner().title).toBe('Submission Cancelled');

        await provider.handleWebviewMessage({
            type: 'coachProceed',
            prompt: NEUTRAL_PROMPT_1,
            modelId: 'gpt-4o-mini',
        });
        expect(inspectSpy).not.toHaveBeenCalled();
        expect(mockVscode.model.sendRequest).not.toHaveBeenCalled();
    });

    it('7. Reload during DLP Coach invalidates authorization and prevents dispatch', async () => {
        client.setDlpCoach();
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const dlpTicket = controller.getActiveTicket()!;
        expect(dlpTicket.state).toBe('PENDING');
        expect(dlpTicket.coachReason).toBe('DataProtection');

        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);

        expect(dlpTicket.state).toBe('INVALIDATED');
        expect(controller.getBanner().title).toBe('Submission Cancelled');

        await provider.handleWebviewMessage({
            type: 'coachProceed',
            prompt: NEUTRAL_PROMPT_1,
            modelId: 'gpt-4o-mini',
        });
        expect(mockVscode.model.sendRequest).not.toHaveBeenCalled();
    });

    it('8. Reload during Redact confirmation invalidates authorization and prevents dispatch', async () => {
        client.setDlpRedact(NEUTRAL_SANITIZED_SNIPPET);
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const redactTicket = controller.getActiveTicket()!;
        expect(redactTicket.state).toBe('PENDING');
        expect(redactTicket.action).toBe('Redact');

        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);

        expect(redactTicket.state).toBe('INVALIDATED');
        expect(controller.getBanner().title).toBe('Submission Cancelled');

        await provider.handleWebviewMessage({
            type: 'redactProceed',
            prompt: NEUTRAL_SANITIZED_SNIPPET,
            modelId: 'gpt-4o-mini',
        });
        expect(mockVscode.model.sendRequest).not.toHaveBeenCalled();
    });

    it('9 & 10. Reload during dispatch cancels stream and blocks late response from updating new session', async () => {
        let releaseChunk2!: () => void;
        const slowModel = {
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            vendor: 'copilot',
            family: 'gpt-4o-mini',
            sendRequest: vi.fn(async () => ({
                text: (async function* () {
                    yield 'Old chunk 1 ';
                    await new Promise<void>((resolve) => {
                        releaseChunk2 = resolve;
                    });
                    yield 'Old chunk 2';
                })(),
            })),
        };
        const mockVscode = makeMockVsCode(slowModel);
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const submitPromise = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        await new Promise((r) => setTimeout(r, 15));
        const activeTicket = controller.getActiveTicket()!;
        expect(slowModel.sendRequest).toHaveBeenCalledTimes(1);

        // Reload mid-dispatch
        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);
        await provider.refreshAvailableModels();

        expect(controller.getBanner().title).toBe('Submission Cancelled');
        expect(provider.getState().lastResponse).toBeUndefined();

        // Now resolve late chunk from old webview session
        releaseChunk2();
        await submitPromise;

        // New session must NOT receive old session's response or banner overwrite
        expect(provider.getState().lastResponse).toBeUndefined();
        expect(view2.webview.html).not.toContain('Old chunk');
        expect(slowModel.sendRequest).toHaveBeenCalledTimes(1);
        expect(activeTicket.state).not.toBe('AUTHORIZED');
    });

    it('11. Duplicate dispatch and automatic retry are strictly blocked after reload', async () => {
        client.setAllow();
        const mockVscode = makeMockVsCode();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: false,
        });
        const view1 = createMockWebviewView();
        provider.resolveWebviewView(view1, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const ticket = controller.getActiveTicket()!;
        expect(ticket.state).toBe('AUTHORIZED');

        // Reload invalidates authorized ticket
        const view2 = createMockWebviewView();
        provider.resolveWebviewView(view2, {} as any, {} as any);

        expect(ticket.state).toBe('INVALIDATED');
        await expect(
            ControlledDispatcher.dispatchToModel(ticket, mockVscode.model)
        ).rejects.toThrow(/unauthorized state "INVALIDATED"/);
        expect(mockVscode.model.sendRequest).not.toHaveBeenCalled();
    });
});
