import { describe, it, expect, beforeEach, vi } from 'vitest';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { ControlledDispatcher } from '../../src/model/dispatcher';
import { PromptViewProvider } from '../../src/ui/prompt-view-provider';
import { MockIpcClient } from '../../src/ipc/mock-client';
import { getWebviewHtml } from '../../src/ui/webview-html';
import { NEUTRAL_PROMPT_1 } from '../fixtures/neutral-fixtures';

function createStreamingModel(chunks: Array<string | { delayMs?: number; value?: string; error?: Error }>) {
    return {
        id: 'gpt-4o-mini',
        name: 'GPT-4o mini',
        vendor: 'copilot',
        family: 'gpt-4o-mini',
        sendRequest: vi.fn(async () => ({
            text: (async function* () {
                for (const item of chunks) {
                    if (typeof item === 'string') {
                        yield item;
                    } else {
                        if (item.delayMs && item.delayMs > 0) {
                            await new Promise((r) => setTimeout(r, item.delayMs));
                        }
                        if (item.error) {
                            throw item.error;
                        }
                        if (item.value !== undefined) {
                            yield item.value;
                        }
                    }
                }
            })(),
        })),
    };
}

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

describe('Maintenance Fix 2 — Copilot Response Stream Assembly & Rendering Integrity', () => {
    let client: MockIpcClient;
    let controller: VsCodeEnforcementController;

    beforeEach(() => {
        vi.clearAllMocks();
        client = new MockIpcClient();
        client.setAllow();
        controller = new VsCodeEnforcementController(client);
    });

    it('1. assembles streamed fragments in exact arrival order without dropping words', async () => {
        const fragments = [
            'Binary search ',
            'repeatedly halves ',
            'the search interval.',
        ];
        const model = createStreamingModel(fragments);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe('Binary search repeatedly halves the search interval.');
        expect(ticket.state).toBe('CONSUMED');
    });

    it('1b. preserves fine-grained word-by-word tokens cleanly without skipping alternating tokens', async () => {
        const tokenFragments = [
            'Binary',
            ' search',
            ' is',
            ' an',
            ' algorithm',
            ' that',
            ' finds',
            ' a',
            ' target',
            ' value',
            ' in',
            ' a',
            ' sorted',
            ' array',
            ' by',
            ' repeatedly',
            ' dividing',
            ' the',
            ' search',
            ' interval',
            '.',
        ];
        const model = createStreamingModel(tokenFragments);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe(
            'Binary search is an algorithm that finds a target value in a sorted array by repeatedly dividing the search interval.'
        );
    });

    it('2. preserves leading, trailing, and repeated whitespace verbatim across chunks', async () => {
        const model = createStreamingModel(['  Leading ', '  double  space  ', 'end\t\ttabs  ']);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe('  Leading   double  space  end\t\ttabs  ');
    });

    it('3. handles empty string fragments safely without inserting separators or artifacts', async () => {
        const model = createStreamingModel(['', 'Alpha', '', ' ', '', 'Beta', '']);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe('Alpha Beta');
    });

    it('4. preserves multiline newlines across chunk boundaries verbatim', async () => {
        const model = createStreamingModel(['Line 1\n', 'Line 2\r\n', 'Line 3\n\nCode:\n`x = 1`']);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe('Line 1\nLine 2\r\nLine 3\n\nCode:\n`x = 1`');
    });

    it('5. preserves Unicode characters across streamed chunks without corruption', async () => {
        const model = createStreamingModel(['O(log₂ n) ', '— ', '日本語テスト ', '✓ 🚀']);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe('O(log₂ n) — 日本語テスト ✓ 🚀');
    });

    it('6. preserves strict arrival order even with variable inter-chunk async delays', async () => {
        const model = createStreamingModel([
            { delayMs: 25, value: 'First ' },
            { delayMs: 2, value: 'Second ' },
            { delayMs: 15, value: 'Third.' },
        ]);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model);

        expect(result.success).toBe(true);
        expect(result.output).toBe('First Second Third.');
    });

    it('7. consumes single-use ticket cleanly on stream completion with at-most-once dispatch', async () => {
        const model = createStreamingModel(['Done.']);
        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const res1 = await ControlledDispatcher.dispatchToModel(ticket, model);
        expect(res1.success).toBe(true);
        expect(ticket.state).toBe('CONSUMED');
        expect(model.sendRequest).toHaveBeenCalledTimes(1);

        await expect(ControlledDispatcher.dispatchToModel(ticket, model)).rejects.toThrow(
            /unauthorized state "CONSUMED"/
        );
        expect(model.sendRequest).toHaveBeenCalledTimes(1);
    });

    it('8. fails safely on mid-stream errors without displaying partial text or retrying', async () => {
        const model = createStreamingModel([
            { value: 'Partial fragment ' },
            { delayMs: 5, error: new Error('Stream connection reset') },
        ]);
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [model]),
            },
            LanguageModelChatMessage: {
                User: (content: string) => ({ role: 1, content }),
            },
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
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        expect(model.sendRequest).toHaveBeenCalledTimes(1);
        expect(controller.getActiveTicket()?.state).toBe('CONSUMED');
        expect(provider.getState().lastResponse).toBeUndefined();
        expect(controller.getBanner().title).toBe('Dispatch Failed');
        expect(controller.getBanner().message).toContain('Stream connection reset');
        expect(view.webview.html).not.toContain('Partial fragment');
    });

    it('9 & 10. renders exact assembled response once in webview HTML with safe escaping and no duplication', async () => {
        const model = createStreamingModel([
            'Binary search ',
            'repeatedly halves ',
            'the search interval (<O(log n)>).',
        ]);
        const mockVscode = {
            lm: {
                selectChatModels: vi.fn(async () => [model]),
            },
            LanguageModelChatMessage: {
                User: (content: string) => ({ role: 1, content }),
            },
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
            prompt: NEUTRAL_PROMPT_1,
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });

        const expectedText = 'Binary search repeatedly halves the search interval (<O(log n)>).';
        expect(provider.getState().lastResponse).toBe(expectedText);

        const renderedHtml = view.webview.html;
        const expectedEscaped =
            'Binary search repeatedly halves the search interval (&lt;O(log n)&gt;).';
        expect(renderedHtml).toContain(`<pre class="response-body">${expectedEscaped}</pre>`);

        // Ensure response region and escaped text each appear exactly once (no duplication)
        const regionMatches = renderedHtml.match(/id="response-region"/g) || [];
        const textMatches = renderedHtml.split(expectedEscaped).length - 1;
        expect(regionMatches).toHaveLength(1);
        expect(textMatches).toBe(1);

        // Also check direct getWebviewHtml preserves multiline spacing cleanly
        const multilineHtml = getWebviewHtml({
            ...provider.getState(),
            lastResponse: 'Line A\n  Indented Line B',
        });
        expect(multilineHtml).toContain('<pre class="response-body">Line A\n  Indented Line B</pre>');
    });

    it('11. evaluates VS Code side-effecting response.text getter strictly once without dropping chunks', async () => {
        // Mirrors VS Code ExtHostLanguageModels LanguageModelChatResponse:
        // each read of `response.text` attaches a new competing consumer to a shared stream queue.
        let getterAccessCount = 0;

        class SharedProducerQueue {
            private waiters: Array<(res: IteratorResult<string>) => void> = [];
            private buffer: Array<IteratorResult<string>> = [];
            private ended = false;

            public push(chunk: string) {
                const res: IteratorResult<string> = { done: false, value: chunk };
                const waiter = this.waiters.shift();
                if (waiter) waiter(res);
                else this.buffer.push(res);
            }

            public finish() {
                this.ended = true;
                const res: IteratorResult<string> = { done: true, value: undefined };
                while (this.waiters.length > 0) {
                    this.waiters.shift()!(res);
                }
            }

            public next(): Promise<IteratorResult<string>> {
                if (this.buffer.length > 0) {
                    return Promise.resolve(this.buffer.shift()!);
                }
                if (this.ended) {
                    return Promise.resolve({ done: true, value: undefined });
                }
                return new Promise((resolve) => this.waiters.push(resolve));
            }
        }

        const makeVsCodeLikeModel = (chunks: string[]) => ({
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            vendor: 'copilot',
            family: 'gpt-4o-mini',
            sendRequest: vi.fn(async () => {
                const queue = new SharedProducerQueue();
                // Emit chunks asynchronously after response object returns
                void (async () => {
                    for (const ch of chunks) {
                        await new Promise((r) => setTimeout(r, 3));
                        queue.push(ch);
                    }
                    queue.finish();
                })();

                return {
                    get text() {
                        getterAccessCount++;
                        // Each getter access starts a background consumer competing on `queue`,
                        // matching VS Code's `n.map(...).coalesce()` queueMicrotask behavior.
                        const derivedQueue = new SharedProducerQueue();
                        queueMicrotask(async () => {
                            while (true) {
                                const item = await queue.next();
                                if (item.done) {
                                    derivedQueue.finish();
                                    break;
                                }
                                derivedQueue.push(item.value);
                            }
                        });
                        return {
                            [Symbol.asyncIterator]() {
                                return { next: () => derivedQueue.next() };
                            },
                        };
                    },
                };
            }),
        });

        // Test A: "TEST" + " SUCCESS" + "FUL" must NOT degrade into "FUL"
        getterAccessCount = 0;
        const modelA = makeVsCodeLikeModel(['TEST', ' SUCCESS', 'FUL']);
        const ticketA = await controller.startSubmission(
            'Reply with exactly: TEST SUCCESSFUL',
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        const resA = await ControlledDispatcher.dispatchToModel(ticketA, modelA);
        expect(getterAccessCount).toBe(1);
        expect(resA.success).toBe(true);
        expect(resA.output).toBe('TEST SUCCESSFUL');
        expect(resA.streamStats).toEqual({ fragmentCount: 3, charCount: 15 });

        // Test B: multi-word response must preserve every word and space
        getterAccessCount = 0;
        const modelB = makeVsCodeLikeModel(['ALPHA ', 'BRAVO ', 'CHARLIE ', 'DELTA ', 'ECHO']);
        const ticketB = await controller.startSubmission(
            'Reply with exactly: ALPHA BRAVO CHARLIE DELTA ECHO',
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );
        const resB = await ControlledDispatcher.dispatchToModel(ticketB, modelB);
        expect(getterAccessCount).toBe(1);
        expect(resB.success).toBe(true);
        expect(resB.output).toBe('ALPHA BRAVO CHARLIE DELTA ECHO');
        expect(resB.streamStats).toEqual({ fragmentCount: 5, charCount: 30 });
    });

    it('12. mid-stream cancellation consumes ticket cleanly and prevents partial response display', async () => {
        const token = { isCancellationRequested: false };
        const model = {
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            vendor: 'copilot',
            family: 'gpt-4o-mini',
            sendRequest: vi.fn(async () => ({
                text: (async function* () {
                    yield 'First ';
                    token.isCancellationRequested = true;
                    yield 'Second';
                })(),
            })),
        };

        const ticket = await controller.startSubmission(
            NEUTRAL_PROMPT_1,
            undefined,
            'github_copilot',
            { modelId: 'gpt-4o-mini', modelVendor: 'copilot' }
        );

        const result = await ControlledDispatcher.dispatchToModel(ticket, model, {
            cancellationToken: token,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('cancelled during streaming');
        expect(ticket.state).toBe('CONSUMED');
        expect(model.sendRequest).toHaveBeenCalledTimes(1);
    });
});
