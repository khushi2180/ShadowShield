import { describe, it, expect, beforeEach, vi } from 'vitest';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { PromptViewProvider } from '../../src/ui/prompt-view-provider';
import { ControlledDispatcher } from '../../src/model/dispatcher';
import { ModelSelector } from '../../src/model/model-selector';
import { MockIpcClient } from '../../src/ipc/mock-client';
import { getWebviewHtml } from '../../src/ui/webview-html';
import {
    NEUTRAL_PROMPT_1,
    NEUTRAL_SANITIZED_SNIPPET,
} from '../fixtures/neutral-fixtures';

function createMockWebviewView() {
    const postedMessages: any[] = [];
    let html = '';
    const view: any = {
        webview: {
            options: {},
            onDidReceiveMessage: vi.fn(),
            postMessage: vi.fn((msg: any) => {
                postedMessages.push(msg);
                return Promise.resolve(true);
            }),
            set html(val: string) {
                html = val;
            },
            get html() {
                return html;
            },
        },
        onDidDispose: vi.fn(),
    };
    return { view, postedMessages };
}

function makeModel(
    id: string,
    name: string,
    vendor = 'copilot',
    family = 'gpt-4o-mini',
    responseText = `Response from ${id}`
) {
    return {
        id,
        name,
        vendor,
        family,
        version: '1.0',
        maxInputTokens: 64000,
        sendRequest: vi.fn(async () => ({
            text: (async function* () {
                yield responseText;
            })(),
        })),
    };
}

describe('Maintenance Fix 1 — Explicit Copilot Model Selection & Binding', () => {
    let client: MockIpcClient;
    let controller: VsCodeEnforcementController;

    beforeEach(() => {
        vi.clearAllMocks();
        client = new MockIpcClient();
        client.setAllow();
        controller = new VsCodeEnforcementController(client);
    });

    it('1. Zero available models disables submission and fails closed', async () => {
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => []),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const state = provider.getState();
        expect(state.modelDiscoveryStatus).toBe('empty');
        expect(state.availableModels).toEqual([]);
        expect(state.selectedModelId).toBeUndefined();
        expect(view.webview.html).toContain('No Copilot models available');
        expect(view.webview.html).toMatch(/id="btn-submit"[^>]*disabled/);

        // Attempting to submit anyway fails closed
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
        });
        expect(controller.getActiveTicket()).toBeNull();
        expect(controller.getBanner().type).toBe('Disconnected');
    });

    it('2. Exactly one available model populates selector and permits resolution cleanly', async () => {
        const singleModel = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [singleModel]),
            },
            LanguageModelChatMessage: {
                User: (content: string) => ({ role: 1, content }),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const state = provider.getState();
        expect(state.modelDiscoveryStatus).toBe('ready');
        expect(state.availableModels).toHaveLength(1);
        expect(state.selectedModelId).toBe('gpt-4o-mini');
        expect(view.webview.html).toContain('GPT-4o mini (gpt-4o-mini)');

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(singleModel.sendRequest).toHaveBeenCalledTimes(1);
        expect(provider.getState().lastResponse).toBe('Response from gpt-4o-mini');
        expect(view.webview.html).toContain('Response from gpt-4o-mini');
    });

    it('3. Multiple available models require explicit selection and never silently choose first model', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini', 'copilot', 'gpt-4o-mini');
        const m2 = makeModel('copilot-fast', 'Copilot Fast', 'copilot', 'copilot-fast');
        const m3 = makeModel('auto', 'Auto', 'copilot', 'auto');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1, m2, m3]),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const state = provider.getState();
        expect(state.modelDiscoveryStatus).toBe('ready');
        expect(state.availableModels).toHaveLength(3);
        expect(state.selectedModelId).toBeUndefined();
        expect(view.webview.html).toContain('-- Select a model --');
        expect(view.webview.html).toMatch(/id="btn-submit"[^>]*disabled/);

        // Submitting without selecting a model must fail closed
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
        });

        expect(m1.sendRequest).not.toHaveBeenCalled();
        expect(m2.sendRequest).not.toHaveBeenCalled();
        expect(controller.getBanner().type).toBe('Disconnected');
        expect(controller.getBanner().message).toContain('Ambiguous model selection');
    });

    it('4. Explicit model selection updates state and enables submission', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const m2 = makeModel('copilot-fast', 'Copilot Fast');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1, m2]),
            },
            LanguageModelChatMessage: {
                User: (content: string) => ({ role: 1, content }),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'copilot-fast',
        });

        expect(provider.getState().selectedModelId).toBe('copilot-fast');
        expect(view.webview.html).not.toContain(
            '<option value="" selected disabled>-- Select a model --</option>'
        );

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'copilot-fast',
        });

        expect(m1.sendRequest).not.toHaveBeenCalled();
        expect(m2.sendRequest).toHaveBeenCalledTimes(1);
    });

    it('5. Selected model ID is preserved verbatim throughout ticket and dispatch', async () => {
        const exactId = 'copilot/claude-3.7-sonnet@20250219';
        const exactModel = makeModel(exactId, 'Claude 3.7 Sonnet', 'copilot', 'claude-3.7-sonnet');
        const otherModel = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [otherModel, exactModel]),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: exactId,
        });
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: exactId,
        });

        const ticket = controller.getActiveTicket();
        expect(ticket?.modelId).toBe(exactId);
        expect(ticket?.state).toBe('CONSUMED');
        expect(exactModel.sendRequest).toHaveBeenCalledTimes(1);
        expect(otherModel.sendRequest).not.toHaveBeenCalled();
    });

    it('6. Vendor identity "copilot" is strictly preserved and unapproved vendors fail closed', async () => {
        const unapproved = makeModel('gpt-4o-mini', 'OpenAI Direct', 'openai', 'gpt-4o-mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async (filter?: { vendor?: string }) => {
                    if (filter?.vendor === 'copilot') return [];
                    return [unapproved];
                }),
            },
        };

        const discovery = await ModelSelector.discoverApprovedModels(mockVscode, 'github_copilot');
        expect(discovery.models).toEqual([]);
        expect(discovery.error).toContain('Unapproved model vendor detected (openai)');

        // Direct controller submission with non-copilot vendor fails closed
        const badTicket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'openai' }
        );
        expect(badTicket.state).toBe('INVALIDATED');

        // Direct dispatcher call with mismatched vendor rejects and invalidates
        client.setAllow();
        const goodTicket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        await expect(
            ControlledDispatcher.dispatchToModel(goodTicket, unapproved)
        ).rejects.toThrow(/not approved.*expected "copilot"/i);
        expect(goodTicket.state).toBe('INVALIDATED');
        expect(unapproved.sendRequest).not.toHaveBeenCalled();
    });

    it('7. Model discovery failure shows safe error and disables dispatch', async () => {
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => {
                    throw new Error('Copilot extension host crashed');
                }),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const state = provider.getState();
        expect(state.modelDiscoveryStatus).toBe('error');
        expect(state.modelDiscoveryError).toContain('Copilot extension host crashed');
        expect(view.webview.html).toContain('Copilot extension host crashed');
        expect(view.webview.html).toMatch(/id="btn-submit"[^>]*disabled/);
    });

    it('8. Model disappearing after selection invalidates ticket and clears selection', async () => {
        let models = [
            makeModel('gpt-4o-mini', 'GPT-4o mini'),
            makeModel('copilot-fast', 'Copilot Fast'),
        ];
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => models),
            },
        };
        client.setDlpCoach();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: false,
        });
        const { view, postedMessages } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'copilot-fast',
        });
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'copilot-fast',
        });
        const ticket = controller.getActiveTicket();
        expect(ticket?.state).toBe('PENDING');

        // Model disappears from Copilot provider
        models = [makeModel('gpt-4o-mini', 'GPT-4o mini')];
        await provider.refreshAvailableModels();

        expect(provider.getState().selectedModelId).toBeUndefined();
        expect(ticket?.state).toBe('INVALIDATED');
        expect(postedMessages.some((m) => m.type === 'modelUnavailable')).toBe(true);
    });

    it('9. Model change before AI Access Coach Proceed invalidates ticket without DLP call', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const m2 = makeModel('copilot-fast', 'Copilot Fast');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1, m2]),
            },
        };
        client.setAiAccessCoach();
        const inspectSpy = vi.spyOn(client, 'inspect');

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        const ticket = controller.getActiveTicket()!;
        expect(ticket.state).toBe('PENDING');
        expect(ticket.coachReason).toBe('AiAccess');

        // User switches model before clicking Proceed
        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'copilot-fast',
        });
        expect(ticket.state).toBe('INVALIDATED');

        // Even if Proceed arrives afterwards, it cannot inspect or dispatch
        await provider.handleWebviewMessage({ type: 'coachProceed', modelId: 'copilot-fast' });
        expect(inspectSpy).not.toHaveBeenCalled();
        expect(m1.sendRequest).not.toHaveBeenCalled();
        expect(m2.sendRequest).not.toHaveBeenCalled();
    });

    it('10. Model change before DLP Coach Proceed invalidates ticket without dispatch', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const m2 = makeModel('copilot-fast', 'Copilot Fast');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1, m2]),
            },
        };
        client.setDlpCoach();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        const ticket = controller.getActiveTicket()!;
        expect(ticket.state).toBe('PENDING');
        expect(ticket.coachReason).toBe('DataProtection');

        // Directly attempt coachProceed with a different model ID
        await provider.handleWebviewMessage({
            type: 'coachProceed',
            prompt: NEUTRAL_PROMPT_1,
            modelId: 'copilot-fast',
        });

        expect(ticket.state).toBe('INVALIDATED');
        expect(controller.getBanner().title).toContain('Model Changed');
        expect(m1.sendRequest).not.toHaveBeenCalled();
        expect(m2.sendRequest).not.toHaveBeenCalled();
    });

    it('11. Model change before Redact confirmation invalidates ticket without dispatch', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const m2 = makeModel('copilot-fast', 'Copilot Fast');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1, m2]),
            },
        };
        client.setDlpRedact(NEUTRAL_SANITIZED_SNIPPET);
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        const ticket = controller.getActiveTicket()!;
        expect(ticket.state).toBe('PENDING');
        expect(ticket.action).toBe('Redact');

        // Directly attempt redactProceed with different model
        await provider.handleWebviewMessage({
            type: 'redactProceed',
            modelId: 'copilot-fast',
        });

        expect(ticket.state).toBe('INVALIDATED');
        expect(controller.getBanner().title).toContain('Model Changed');
        expect(m1.sendRequest).not.toHaveBeenCalled();
        expect(m2.sendRequest).not.toHaveBeenCalled();
    });

    it('12. Model disappearing or changing immediately before sendRequest prevents dispatch', async () => {
        let models = [
            makeModel('gpt-4o-mini', 'GPT-4o mini'),
            makeModel('copilot-fast', 'Copilot Fast'),
        ];
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => models),
            },
        };

        // Simulate model disappearing during IPC inspection before dispatch runs
        client.inspect = vi.fn(async () => {
            models = [makeModel('copilot-fast', 'Copilot Fast')];
            return {
                detections_count: 0,
                detections: [],
                risk_assessment: { score: 0, level: 'Low' as any, primary_detection_index: null },
                action: 'Allow' as const,
                sanitized_content: null,
                processing_duration_ms: 1,
            };
        });

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const ticket = controller.getActiveTicket()!;
        expect(ticket.state).toBe('INVALIDATED');
        expect(controller.getBanner().type).toBe('Disconnected');
        expect(models[0].sendRequest).not.toHaveBeenCalled();
    });

    it('13. Webview reload clears selected model and invalidates authorization', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const m2 = makeModel('copilot-fast', 'Copilot Fast');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1, m2]),
            },
        };
        client.setAllow();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: false,
        });
        const { view } = createMockWebviewView();

        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'gpt-4o-mini',
        });
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const authorizedTicket = controller.getActiveTicket()!;
        expect(authorizedTicket.state).toBe('AUTHORIZED');
        expect(provider.getState().selectedModelId).toBe('gpt-4o-mini');

        // Reload webview
        const { view: reloadedView } = createMockWebviewView();
        provider.resolveWebviewView(reloadedView, {} as any, {} as any);

        expect(authorizedTicket.state).toBe('INVALIDATED');
        expect(provider.getState().selectedModelId).toBeUndefined();
    });

    it('14. Stale discovery results cannot override newer discovery results', async () => {
        let resolveFirst!: (val: any[]) => void;
        let callIdx = 0;

        const staleModel = makeModel('stale-legacy-model', 'Stale Legacy Model');
        const freshModel1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const freshModel2 = makeModel('copilot-fast', 'Copilot Fast');

        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(() => {
                    callIdx++;
                    if (callIdx === 1) {
                        return new Promise<any[]>((resolve) => {
                            resolveFirst = resolve;
                        });
                    }
                    return Promise.resolve([freshModel1, freshModel2]);
                }),
            },
        };

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: false,
        });
        const { view } = createMockWebviewView();

        // Directly trigger slow first refresh and fast second refresh
        provider.resolveWebviewView(view, {} as any, {} as any);
        // Call 1 was kicked off by resolveWebviewView; kick off Call 2 (fast)
        await provider.refreshAvailableModels();
        expect(provider.getState().availableModels.map((m) => m.id)).toEqual([
            'gpt-4o-mini',
            'copilot-fast',
        ]);

        // Now resolve slow first call with stale results
        resolveFirst([staleModel]);
        await new Promise((r) => setTimeout(r, 10));

        // Newer results MUST be preserved!
        expect(provider.getState().availableModels.map((m) => m.id)).toEqual([
            'gpt-4o-mini',
            'copilot-fast',
        ]);
    });

    it('15. Forged or arbitrary model ID and unapproved provider from webview are rejected', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1]),
            },
        };
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        // Forged model ID via modelSelectionChanged
        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'forged-gpt-5-turbo',
        });
        expect(provider.getState().selectedModelId).toBeUndefined();
        expect(controller.getBanner().type).toBe('Disconnected');

        // Forged model ID via submit
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'forged-gpt-5-turbo',
        });
        expect(m1.sendRequest).not.toHaveBeenCalled();

        // Unapproved provider via submit or providerChanged
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'chatgpt',
            modelId: 'gpt-4o-mini',
        });
        expect(controller.getBanner().type).toBe('Block');
        expect(controller.getBanner().title).toBe('Unapproved AI Provider');
        expect(m1.sendRequest).not.toHaveBeenCalled();
    });

    it('16. Duplicate Submit while in-flight is rejected without double inspection or double dispatch', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1]),
            },
        };
        client.setAllow();
        client.setArtificialDelay(25);
        const inspectSpy = vi.spyOn(client, 'inspect');

        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        const p1 = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        const p2 = provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        await Promise.all([p1, p2]);
        expect(inspectSpy).toHaveBeenCalledTimes(1);
        expect(m1.sendRequest).toHaveBeenCalledTimes(1);
    });

    it('17. Duplicate Proceed on a Coach ticket executes only once', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [m1]),
            },
        };
        client.setDlpCoach();
        const provider = new PromptViewProvider(controller, {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        await provider.handleWebviewMessage({
            type: 'coachProceed',
            prompt: NEUTRAL_PROMPT_1,
            modelId: 'gpt-4o-mini',
        });
        await provider.handleWebviewMessage({
            type: 'coachProceed',
            prompt: NEUTRAL_PROMPT_1,
            modelId: 'gpt-4o-mini',
        });

        expect(m1.sendRequest).toHaveBeenCalledTimes(1);
        expect(controller.getActiveTicket()?.state).toBe('CONSUMED');
    });

    it('18. Consumed ticket reuse is strictly rejected across dispatcher calls', async () => {
        const m1 = makeModel('gpt-4o-mini', 'GPT-4o mini');
        client.setAllow();

        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        expect(ticket.state).toBe('AUTHORIZED');

        const first = await ControlledDispatcher.dispatchToModel(ticket, m1);
        expect(first.success).toBe(true);
        expect(ticket.state).toBe('CONSUMED');

        await expect(ControlledDispatcher.dispatchToModel(ticket, m1)).rejects.toThrow(
            /unauthorized state "CONSUMED"/
        );
        expect(m1.sendRequest).toHaveBeenCalledTimes(1);
    });

    it('19. "auto" dynamic routing model cannot bypass exact model binding', async () => {
        const autoModel = makeModel('auto', 'Auto', 'copilot', 'auto');
        const concreteModel = makeModel('gpt-4o-mini', 'GPT-4o mini', 'copilot', 'gpt-4o-mini');
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [autoModel, concreteModel]),
            },
        };

        // Discovery marks "auto" unselectable
        const discovery = await ModelSelector.discoverApprovedModels(mockVscode, 'github_copilot');
        const autoInfo = discovery.models.find((m) => m.id === 'auto');
        const concreteInfo = discovery.models.find((m) => m.id === 'gpt-4o-mini');
        expect(autoInfo?.selectable).toBe(false);
        expect(concreteInfo?.selectable).toBe(true);

        // Explicit resolution of "auto" rejects
        await expect(ModelSelector.resolveApprovedModel(mockVscode, 'auto')).rejects.toThrow(
            /Dynamic routing model "auto" is rejected/i
        );

        // Even if "auto" is the only returned model, resolution rejects
        const onlyAutoVscode = {
            lm: { selectChatModels: vi.fn(async () => [autoModel]) },
        };
        await expect(ModelSelector.resolveApprovedModel(onlyAutoVscode)).rejects.toThrow(
            /Dynamic routing model "auto" is rejected/i
        );

        // Controller fails closed if "auto" is passed
        const autoTicket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'auto', modelVendor: 'copilot' }
        );
        expect(autoTicket.state).toBe('INVALIDATED');

        // Dispatcher rejects "auto" directly even with an AUTHORIZED ticket
        const validTicket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        await expect(ControlledDispatcher.dispatchToModel(validTicket, autoModel)).rejects.toThrow(
            /Dynamic routing model "auto" cannot be used for dispatch/
        );
        expect(autoModel.sendRequest).not.toHaveBeenCalled();

        // UI renders "auto" as disabled with blocked label
        const provider = new PromptViewProvider(controller, { vscodeRef: mockVscode });
        const { view } = createMockWebviewView();
        provider.resolveWebviewView(view, {} as any, {} as any);
        await provider.refreshAvailableModels();
        expect(view.webview.html).toContain('value="auto" disabled');

        // Attempting submit with "auto" via forged webview message fails closed
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'auto',
        });
        expect(autoModel.sendRequest).not.toHaveBeenCalled();
    });

    it('HTML generation safely escapes model metadata and excludes unapproved providers', () => {
        const html = getWebviewHtml({
            promptText: '',
            selectedService: 'github_copilot',
            selectedModelId: 'gpt-4o-mini',
            availableModels: [
                {
                    id: 'gpt-4o-mini',
                    name: 'GPT-4o mini <script>alert(1)</script>',
                    vendor: 'copilot',
                    family: 'gpt-4o-mini',
                    selectable: true,
                },
            ],
            modelDiscoveryStatus: 'ready',
            discoveryGeneration: 1,
            banner: { type: 'None' },
            isInspecting: false,
            lastResponse: '<b>safe text</b>',
        });

        expect(html).toContain('id="service-select"');
        expect(html).toContain('id="model-select"');
        expect(html).toContain('GitHub Copilot');
        expect(html).not.toContain('value="chatgpt"');
        expect(html).not.toContain('value="claude"');
        expect(html).not.toContain('value="gemini"');
        expect(html).not.toContain('<script>alert(1)</script>');
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(html).not.toContain('<b>safe text</b>');
        expect(html).toContain('&lt;b&gt;safe text&lt;/b&gt;');
    });
});
