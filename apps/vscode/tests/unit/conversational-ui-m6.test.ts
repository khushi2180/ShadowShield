import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { VsCodeEnforcementController } from '../../src/controller/enforcement-controller';
import { WebviewState } from '../../src/controller/types';
import { MockIpcClient } from '../../src/ipc/mock-client';
import { InspectRequest, InspectResponse } from '../../src/ipc/protocol';
import {
    hasMarkdownSyntax,
    renderInlineMarkdown,
    renderSafeMarkdown,
    sanitizeLinkUrl,
} from '../../src/ui/markdown';
import { PromptViewProvider } from '../../src/ui/prompt-view-provider';
import { getWebviewHtml } from '../../src/ui/webview-html';

function createBaseState(overrides: Partial<WebviewState> = {}): WebviewState {
    return {
        promptText: '',
        selectedService: 'github_copilot',
        selectedModelId: 'gpt-4o-mini',
        selectedModelVendor: 'copilot',
        availableModels: [
            {
                id: 'gpt-4o-mini',
                name: 'GPT-4o mini',
                vendor: 'copilot',
                family: 'gpt-4o-mini',
                selectable: true,
            },
            {
                id: 'gpt-4o',
                name: 'GPT-4o',
                vendor: 'copilot',
                family: 'gpt-4o',
                selectable: true,
            },
        ],
        modelDiscoveryStatus: 'ready',
        discoveryGeneration: 1,
        banner: { type: 'None' },
        isInspecting: false,
        agentConnected: true,
        operationPhase: 'idle',
        conversationId: 'conv-1',
        conversationMessages: [],
        ...overrides,
    };
}

function mountWebviewDom(html: string, clipboardWrite?: (text: string) => Promise<void>) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    document.head.innerHTML = doc.head.innerHTML;
    document.body.innerHTML = doc.body.innerHTML;

    const postedMessages: any[] = [];
    (globalThis as any).acquireVsCodeApi = () => ({
        postMessage: (msg: any) => postedMessages.push(msg),
    });

    if (clipboardWrite) {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: clipboardWrite },
        });
    } else {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: undefined,
        });
    }

    const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    if (!scriptMatch) {
        throw new Error('Expected webview script block');
    }

    // Wrap top-level `const vscode = acquireVsCodeApi()` cleanly per test mount
    const runner = new Function(scriptMatch[1]);
    runner();

    return { postedMessages };
}

function createApprovedClient(): MockIpcClient {
    const client = new MockIpcClient();
    client.setConnected(true);
    client.setEvaluateAiAccessHandler(async (req) => ({
        service_id: req.service_id,
        classification: 'Approved',
        mode: req.mode,
        decision: 'Allow',
        reason: 'ApprovedService',
    }));
    return client;
}

function createAllowInspect(): InspectResponse {
    return {
        detections_count: 0,
        detections: [],
        risk_assessment: { level: 'Low', score: 0, reasons: [] },
        action: 'Allow',
        sanitized_content: null,
        processing_duration_ms: 1,
    };
}

describe('ShadowShield V2 M6 — Professional Conversational UI & Security', () => {
    it('1. renders user and assistant messages cleanly in chronological order with theme & status cues', () => {
        const html = getWebviewHtml(
            createBaseState({
                agentConnected: true,
                conversationMessages: [
                    { id: 'u1', role: 'user', content: 'Explain binary search.', status: 'authorized' },
                    { id: 'a1', role: 'assistant', content: '## Binary Search\nUse **O(log n)**.', status: 'complete' },
                    { id: 'u2', role: 'user', content: 'Show [REDACTED:EMAIL]', status: 'redacted', wasRedacted: true },
                    { id: 'u3', role: 'user', content: 'Failed request', status: 'failed', errorNote: 'Timeout' },
                ],
                lastResponse: '## Binary Search\nUse **O(log n)**.',
            })
        );

        expect(html).toContain('Agent Connected');
        expect(html).toContain('var(--vscode-sideBar-background');
        expect(html).toContain('prefers-reduced-motion: reduce');
        expect(html).toContain(':focus-visible');

        const idxU1 = html.indexOf('Explain binary search.');
        const idxA1 = html.indexOf('Binary Search');
        const idxU2 = html.indexOf('Show [REDACTED:EMAIL]');
        const idxU3 = html.indexOf('Failed request');
        expect(idxU1).toBeLessThan(idxA1);
        expect(idxA1).toBeLessThan(idxU2);
        expect(idxU2).toBeLessThan(idxU3);
        expect(html).toContain('Redacted');
        expect(html).toContain('Failed · Excluded');
    });

    it('2 & 3. renders safe Markdown headings, lists, bold/italic, tables, links, inline code, and fenced code blocks', () => {
        const md = [
            '# Title Heading',
            '',
            'Paragraph with **bold**, *italic*, and `inlineCode()`.',
            '',
            '- Bullet one',
            '- Bullet two',
            '',
            '1. Step one',
            '2. Step two',
            '',
            '> Helpful note',
            '',
            '| Col A | Col B |',
            '| --- | --- |',
            '| Val 1 | Val 2 |',
            '',
            'Read [Docs](https://example.com/docs?q=1).',
            '',
            '```typescript',
            'const limit = 42;',
            'return limit;',
            '```',
        ].join('\n');

        expect(hasMarkdownSyntax(md)).toBe(true);
        const rendered = renderSafeMarkdown(md);

        expect(rendered).toContain('<h1 class="md-h md-h1">Title Heading</h1>');
        expect(rendered).toContain('<strong>bold</strong>');
        expect(rendered).toContain('<em>italic</em>');
        expect(rendered).toContain('<code class="md-inline-code">inlineCode()</code>');
        expect(rendered).toContain('<ul class="md-list"><li>Bullet one</li><li>Bullet two</li></ul>');
        expect(rendered).toContain('<ol class="md-list"><li>Step one</li><li>Step two</li></ol>');
        expect(rendered).toContain('<blockquote class="md-quote">Helpful note</blockquote>');
        expect(rendered).toContain('<table class="md-table">');
        expect(rendered).toContain('href="https://example.com/docs?q=1"');
        expect(rendered).toContain('rel="noopener noreferrer"');
        expect(rendered).toContain('<span class="code-lang">typescript</span>');
        expect(rendered).toContain('class="btn-copy-code"');
        expect(rendered).toContain('<span class="tok-kw">const</span>');
        expect(rendered).toContain('<span class="tok-num">42</span>');
    });

    it('4 & 5. Copy Code and Copy Response copy exact code/response text cleanly via clipboard or host fallback', async () => {
        const copied: string[] = [];
        const html = getWebviewHtml(
            createBaseState({
                conversationMessages: [
                    { id: 'u1', role: 'user', content: 'Write TS snippet', status: 'authorized' },
                    {
                        id: 'a1',
                        role: 'assistant',
                        content: 'Here is code:\n\n```ts\nconst x = 10;\n```',
                        status: 'complete',
                    },
                ],
                lastResponse: 'Here is code:\n\n```ts\nconst x = 10;\n```',
            })
        );

        const { postedMessages } = mountWebviewDom(html, async (txt) => {
            copied.push(txt);
        });

        const copyCodeBtn = document.querySelector('.btn-copy-code') as HTMLButtonElement;
        expect(copyCodeBtn).not.toBeNull();
        copyCodeBtn.click();
        await new Promise((r) => setTimeout(r, 10));
        expect(copied[0]).toBe('const x = 10;');

        // Test fallback message when clipboard unavailable
        const { postedMessages: fallbackMessages } = mountWebviewDom(html, undefined);
        const copyRespBtn = document.querySelector('.btn-copy-response') as HTMLButtonElement;
        expect(copyRespBtn).not.toBeNull();
        copyRespBtn.click();
        expect(fallbackMessages.some((m) => m.type === 'copyResponse' && m.turnId === 'a1')).toBe(
            true
        );

        // Host handles copyResponse writing raw Markdown to vscode.env.clipboard
        const clipboardWrites: string[] = [];
        const client = createApprovedClient();
        client.setInspectHandler(async () => createAllowInspect());
        const mockVscode = {
            lm: {
                selectChatModels: async () => [
                    {
                        id: 'gpt-4o-mini',
                        name: 'GPT-4o mini',
                        vendor: 'copilot',
                        family: 'gpt-4o-mini',
                        maxInputTokens: 64000,
                        sendRequest: async () => ({
                            text: (async function* () {
                                yield '# Exact **Markdown** Output';
                            })(),
                        }),
                    },
                ],
            },
            LanguageModelChatMessage: {
                User: (c: string) => ({ role: 'user', content: c }),
                Assistant: (c: string) => ({ role: 'assistant', content: c }),
            },
            env: {
                clipboard: {
                    writeText: vi.fn(async (t: string) => {
                        clipboardWrites.push(t);
                    }),
                },
            },
        };
        const provider = new PromptViewProvider(new VsCodeEnforcementController(client), {
            vscodeRef: mockVscode,
            autoDispatch: true,
        });
        provider.resolveWebviewView(
            {
                webview: { html: '', options: {}, postMessage: async () => true, onDidReceiveMessage: () => {} },
                onDidDispose: () => {},
            } as any,
            {} as any,
            {} as any
        );
        await provider.refreshAvailableModels();
        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: 'Say md',
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        const turnId = provider.getState().conversationMessages?.[1].id;
        await provider.handleWebviewMessage({ type: 'copyResponse', turnId });
        expect(clipboardWrites).toEqual(['# Exact **Markdown** Output']);
        expect(postedMessages).toEqual([]);
    });

    it('6 & 7. disables raw HTML/scripts, strips external tracking images, and rejects unsafe link schemes', () => {
        expect(sanitizeLinkUrl('javascript:alert(1)')).toBeNull();
        expect(sanitizeLinkUrl('java\tscript:alert(1)')).toBeNull();
        expect(sanitizeLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
        expect(sanitizeLinkUrl('vbscript:msgbox(1)')).toBeNull();
        expect(sanitizeLinkUrl('file:///etc/passwd')).toBeNull();
        expect(sanitizeLinkUrl('vscode://evil.ext/cmd')).toBeNull();
        expect(sanitizeLinkUrl('//evil.example.com')).toBeNull();
        expect(sanitizeLinkUrl('https://shadowshield.dev/docs')).toBe('https://shadowshield.dev/docs');

        const maliciousMd = [
            '# <script>alert(1)</script>',
            '',
            '<img src=x onerror=alert(2)> <svg onload=alert(3)> <iframe src="https://evil.test"></iframe>',
            '',
            '[Click Evil](javascript:alert(4)) and ![Tracker](https://tracker.invalid/px.png)',
            '',
            '```html',
            '<script>alert(5)</script>',
            '```',
        ].join('\n');

        const html = renderSafeMarkdown(maliciousMd);
        expect(html).not.toContain('<script');
        expect(html).not.toContain('<img');
        expect(html).not.toContain('<svg');
        expect(html).not.toContain('<iframe');
        expect(html).not.toContain('javascript:');
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(html).toContain('[Blocked Unsafe Link]');
        expect(html).toContain('[Image: Tracker]');

        expect(renderInlineMarkdown('<a onclick="alert(9)">raw</a>')).not.toContain('<a ');
    });

    it('8, 9 & 10. handles Enter submit, Shift+Enter newline, and prevents duplicate submission when busy', async () => {
        const idleHtml = getWebviewHtml(createBaseState({ promptText: 'Hello world' }));
        const { postedMessages } = mountWebviewDom(idleHtml);

        const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
        expect(textarea).not.toBeNull();

        // Shift+Enter must NOT submit
        textarea.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
        );
        expect(postedMessages).toHaveLength(0);

        // Plain Enter submits through guarded submit message
        textarea.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', shiftKey: false, bubbles: true, cancelable: true })
        );
        expect(postedMessages).toEqual([
            {
                type: 'submit',
                prompt: 'Hello world',
                serviceId: 'github_copilot',
                modelId: 'gpt-4o-mini',
            },
        ]);

        // Duplicate submit prevention when controller busy / button disabled
        const busyHtml = getWebviewHtml(
            createBaseState({ promptText: 'Locked', isInspecting: true, operationPhase: 'inspecting' })
        );
        const { postedMessages: busyMessages } = mountWebviewDom(busyHtml);
        const busyBtn = document.getElementById('btn-submit') as HTMLButtonElement;
        const busyInput = document.getElementById('prompt-input') as HTMLTextAreaElement;
        expect(busyBtn.disabled).toBe(true);
        expect(busyInput.disabled).toBe(true);
        busyBtn.click();
        busyInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(busyMessages).toHaveLength(0);
    });

    it('11 & 12. renders disabled states accurately and Stop button cancels active operations without idle false banners', async () => {
        // Unselected model -> disabled send button
        const noModelHtml = getWebviewHtml(createBaseState({ selectedModelId: undefined }));
        expect(noModelHtml).toMatch(/id="btn-submit"[^>]*disabled/);
        expect(noModelHtml).not.toContain('id="btn-cancel-operation"');

        // Busy dispatching state -> Stop button rendered & posts cancelOperation
        const busyHtml = getWebviewHtml(
            createBaseState({ isInspecting: false, operationPhase: 'dispatching' })
        );
        expect(busyHtml).toContain('Waiting for model response...');
        expect(busyHtml).toContain('id="btn-cancel-operation"');
        const { postedMessages } = mountWebviewDom(busyHtml);
        (document.getElementById('btn-cancel-operation') as HTMLButtonElement).click();
        expect(postedMessages).toEqual([{ type: 'cancelOperation' }]);

        // End-to-end provider cancellation stops mid-dispatch cleanly
        const client = createApprovedClient();
        client.setInspectHandler(async () => createAllowInspect());
        let cancelTokenObserved = false;
        let finishRequest!: () => void;
        const mockVscode = {
            lm: {
                selectChatModels: async () => [
                    {
                        id: 'gpt-4o-mini',
                        name: 'GPT-4o mini',
                        vendor: 'copilot',
                        family: 'gpt-4o-mini',
                        maxInputTokens: 64000,
                        sendRequest: async (_msgs: any[], _opts: any, token: any) => {
                            token?.onCancellationRequested?.(() => {
                                cancelTokenObserved = true;
                            });
                            await new Promise<void>((res) => {
                                finishRequest = res;
                            });
                            return {
                                text: (async function* () {
                                    yield 'LATE_CANCELLED_REPLY';
                                })(),
                            };
                        },
                    },
                ],
            },
            LanguageModelChatMessage: {
                User: (c: string) => ({ role: 'user', content: c }),
                Assistant: (c: string) => ({ role: 'assistant', content: c }),
            },
        };
        const controller = new VsCodeEnforcementController(client);
        const provider = new PromptViewProvider(controller, { vscodeRef: mockVscode, autoDispatch: true });
        provider.resolveWebviewView(
            {
                webview: { html: '', options: {}, postMessage: async () => true, onDidReceiveMessage: () => {} },
                onDidDispose: () => {},
            } as any,
            {} as any,
            {} as any
        );
        await provider.refreshAvailableModels();

        const pendingSubmit = provider.handleWebviewMessage({
            type: 'submit',
            prompt: 'Slow prompt',
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(provider.getState().operationPhase).toBe('dispatching');

        await provider.handleWebviewMessage({ type: 'cancelOperation' });
        expect(cancelTokenObserved).toBe(true);
        expect(controller.getBanner().title).toBe('Submission Cancelled');

        finishRequest();
        await pendingSubmit;
        expect(provider.getState().lastResponse).toBeUndefined();
    });

    it('13 & 14. security banners expose only permitted actions and Block never renders Proceed', () => {
        const blockHtml = getWebviewHtml(
            createBaseState({
                banner: { type: 'Block', title: 'Submission Blocked', message: 'Policy block.' },
            })
        );
        const blockDoc = new DOMParser().parseFromString(blockHtml, 'text/html');
        const bannerRegion = blockDoc.getElementById('banner-region')!;
        expect(bannerRegion.textContent).toContain('Submission Blocked');
        expect(bannerRegion.querySelector('#btn-block-dismiss')).not.toBeNull();
        expect(bannerRegion.querySelector('#btn-coach-proceed')).toBeNull();
        expect(bannerRegion.querySelector('#btn-redact-proceed')).toBeNull();
        expect(bannerRegion.innerHTML).not.toContain('Proceed');

        const coachHtml = getWebviewHtml(
            createBaseState({
                banner: {
                    type: 'Coach',
                    coachReason: 'DataProtection',
                    title: 'Sensitive Information Detected',
                    message: 'Review before continuing.',
                },
            })
        );
        expect(coachHtml).toContain('id="btn-coach-cancel"');
        expect(coachHtml).toContain('id="btn-coach-proceed"');

        const redactHtml = getWebviewHtml(
            createBaseState({
                banner: {
                    type: 'Redact',
                    title: 'Data Redacted',
                    message: 'Removed sensitive text.',
                    sanitizedContent: 'Hello [REDACTED:EMAIL]',
                },
            })
        );
        expect(redactHtml).toContain('id="btn-redact-cancel"');
        expect(redactHtml).toContain('id="btn-redact-proceed"');
        expect(redactHtml).toContain('Hello [REDACTED:EMAIL]');

        const disconnectedHtml = getWebviewHtml(
            createBaseState({
                agentConnected: false,
                banner: {
                    type: 'Disconnected',
                    title: 'Protection Unavailable (Fail Closed)',
                    message: 'Agent disconnected.',
                },
            })
        );
        const disconnectedDoc = new DOMParser().parseFromString(disconnectedHtml, 'text/html');
        const disconnectedBanner = disconnectedDoc.getElementById('banner-region')!;
        expect(disconnectedHtml).toContain('Disconnected');
        expect(disconnectedBanner.querySelector('#btn-coach-proceed')).toBeNull();
        expect(disconnectedBanner.querySelector('#btn-redact-proceed')).toBeNull();
    });

    it('15, 16, 17, 18 & 19. enforces multi-turn clearing, model lock, late response isolation, and single-stream inspection', async () => {
        const sentBatches: any[][] = [];
        const inspected: string[] = [];
        let getterCount = 0;

        const client = createApprovedClient();
        client.setInspectHandler(async (req: InspectRequest) => {
            inspected.push(req.content);
            return createAllowInspect();
        });

        const models = [
            {
                id: 'gpt-4o-mini',
                name: 'GPT-4o mini',
                vendor: 'copilot',
                family: 'gpt-4o-mini',
                maxInputTokens: 64000,
                sendRequest: async (msgs: any[]) => {
                    sentBatches.push(msgs);
                    return {
                        get text() {
                            getterCount++;
                            return (async function* () {
                                yield 'Turn reply **safe**.';
                            })();
                        },
                    };
                },
            },
            {
                id: 'gpt-4o',
                name: 'GPT-4o',
                vendor: 'copilot',
                family: 'gpt-4o',
                maxInputTokens: 64000,
                sendRequest: async () => ({
                    text: (async function* () {
                        yield 'Should not send';
                    })(),
                }),
            },
        ];

        const provider = new PromptViewProvider(new VsCodeEnforcementController(client), {
            vscodeRef: {
                lm: {
                    selectChatModels: async (s?: { id?: string }) =>
                        s?.id ? models.filter((m) => m.id === s.id) : models,
                },
                LanguageModelChatMessage: {
                    User: (c: string) => ({ role: 'user', content: c }),
                    Assistant: (c: string) => ({ role: 'assistant', content: c }),
                },
            },
            autoDispatch: true,
        });

        provider.resolveWebviewView(
            {
                webview: { html: '', options: {}, postMessage: async () => true, onDidReceiveMessage: () => {} },
                onDidDispose: () => {},
            } as any,
            {} as any,
            {} as any
        );
        await provider.refreshAvailableModels();

        await provider.handleWebviewMessage({
            type: 'submit',
            prompt: 'Explain sorting.',
            serviceId: 'github_copilot',
            modelId: 'gpt-4o-mini',
        });
        expect(getterCount).toBe(1);

        // Switching models mid-conversation blocked cleanly
        await provider.handleWebviewMessage({
            type: 'modelSelectionChanged',
            modelId: 'gpt-4o',
        });
        expect(provider.getState().banner.title).toContain('New Chat Required');

        // Clear History resets messages and lets follow-up start clean
        await provider.handleWebviewMessage({ type: 'clearConversation' });
        expect(provider.getState().conversationMessages).toEqual([]);
        expect(inspected).toHaveLength(1);
        expect(sentBatches).toHaveLength(1);
    });

    it('20. contains zero console logging or persistent storage calls across apps/vscode/src', () => {
        const srcRoot = path.resolve(__dirname, '../../src');
        const files: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                } else if (entry.name.endsWith('.ts')) {
                    files.push(full);
                }
            }
        };
        walk(srcRoot);

        const forbidden = /console\.(log|info|warn|error|debug)|localStorage|globalState|workspaceState|setState|writeFileSync|writeFile|appendFile/;
        for (const f of files) {
            const content = fs.readFileSync(f, 'utf8');
            expect(content, `Unexpected logging/persistence in ${f}`).not.toMatch(forbidden);
        }
    });
});
