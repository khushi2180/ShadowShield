import * as vscode from 'vscode';
import { VsCodeEnforcementController } from '../controller/enforcement-controller';
import {
    DispatchTicket,
    WebviewModelOption,
    WebviewState,
} from '../controller/types';
import { ControlledDispatcher } from '../model/dispatcher';
import { ModelSelector, VerifiedModelTarget } from '../model/model-selector';
import { getWebviewHtml } from './webview-html';

export class PromptViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'shadowshield.promptView';

    private view?: vscode.WebviewView;
    private controller: VsCodeEnforcementController;
    private vscodeRef: any;

    private state: WebviewState = {
        promptText: '',
        selectedService: 'github_copilot',
        availableModels: [],
        modelDiscoveryStatus: 'idle',
        discoveryGeneration: 0,
        banner: { type: 'None' },
        isInspecting: false,
    };

    private autoDispatch: boolean;
    private isDisposed = false;
    private isSubmitting = false;
    private isProceeding = false;
    private viewSessionId = 0;
    private activeDispatchCancellation: { cancel: () => void } | null = null;
    private modelChangeSubscription?: { dispose: () => void };

    constructor(
        controller: VsCodeEnforcementController,
        optionsOrVscodeRef?: any
    ) {
        this.controller = controller;
        if (optionsOrVscodeRef && typeof optionsOrVscodeRef === 'object') {
            if ('autoDispatch' in optionsOrVscodeRef || 'vscodeRef' in optionsOrVscodeRef) {
                this.autoDispatch = !!optionsOrVscodeRef.autoDispatch;
                this.vscodeRef = optionsOrVscodeRef.vscodeRef || vscode;
            } else {
                this.vscodeRef = optionsOrVscodeRef;
                this.autoDispatch = false;
            }
        } else {
            this.vscodeRef = typeof vscode !== 'undefined' ? vscode : null;
            this.autoDispatch = false;
        }
    }

    private resetSessionLifecycle(invalidationReason: string, discoveryStatus: WebviewState['modelDiscoveryStatus']): void {
        this.viewSessionId++;
        if (this.activeDispatchCancellation) {
            this.activeDispatchCancellation.cancel();
            this.activeDispatchCancellation = null;
        }
        this.isSubmitting = false;
        this.isProceeding = false;
        this.controller.invalidateActiveTicket(invalidationReason);
        this.state.promptText = '';
        this.state.selectedCode = undefined;
        this.state.activeFile = undefined;
        this.state.languageId = undefined;
        this.state.selectedService = 'github_copilot';
        this.state.selectedModelId = undefined;
        this.state.selectedModelVendor = undefined;
        this.state.availableModels = [];
        this.state.modelDiscoveryStatus = discoveryStatus;
        this.state.modelDiscoveryError = undefined;
        this.state.discoveryGeneration++;
        this.state.banner = this.controller.getBanner();
        this.state.isInspecting = false;
        this.state.lastResponse = undefined;
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ): void {
        this.isDisposed = false;
        this.disposeModelSubscription();
        this.resetSessionLifecycle('Webview reloaded', 'loading');

        this.view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [],
        };

        this.updateView();

        if (typeof (webviewView as any).onDidDispose === 'function') {
            (webviewView as any).onDidDispose(() => {
                this.handleDisposal();
            });
        }

        if (typeof this.vscodeRef?.lm?.onDidChangeChatModels === 'function') {
            this.modelChangeSubscription = this.vscodeRef.lm.onDidChangeChatModels(() => {
                if (!this.isDisposed) {
                    void this.refreshAvailableModels();
                }
            });
        }

        webviewView.webview.onDidReceiveMessage(async (message) => {
            await this.handleWebviewMessage(message);
        });

        const client = this.controller.getClient();
        if (!client.isConnected() && typeof client.connect === 'function') {
            void client.connect().catch(() => {
                // Best-effort pre-connect when Composer view opens; submission paths fail closed.
            });
        }

        void this.refreshAvailableModels();
    }

    public isWebviewDisposed(): boolean {
        return this.isDisposed;
    }

    private disposeModelSubscription(): void {
        if (this.modelChangeSubscription && typeof this.modelChangeSubscription.dispose === 'function') {
            this.modelChangeSubscription.dispose();
        }
        this.modelChangeSubscription = undefined;
    }

    public handleDisposal(): void {
        this.isDisposed = true;
        this.disposeModelSubscription();
        this.resetSessionLifecycle('Webview disposed', 'idle');
        this.view = undefined;
    }

    public resetSession(): void {
        this.resetSessionLifecycle('Session reset', this.state.modelDiscoveryStatus);
        this.updateView();
    }

    public getState(): WebviewState {
        return {
            ...this.state,
            availableModels: [...this.state.availableModels],
        };
    }

    private postMessageToWebview(message: any): void {
        if (this.view && typeof (this.view.webview as any).postMessage === 'function') {
            void (this.view.webview as any).postMessage(message);
        }
    }

    /**
     * Queries vscode.lm via ModelSelector and updates state using a generation token
     * so stale discovery responses cannot overwrite newer discovery results.
     */
    public async refreshAvailableModels(): Promise<void> {
        if (this.isDisposed) {
            return;
        }

        const generation = ++this.state.discoveryGeneration;
        const previousModelId = this.state.selectedModelId;

        this.state.modelDiscoveryStatus = 'loading';
        this.state.modelDiscoveryError = undefined;

        const discovery = await ModelSelector.discoverApprovedModels(
            this.vscodeRef,
            this.state.selectedService
        );

        // Reject stale or post-disposal results
        if (this.isDisposed || generation !== this.state.discoveryGeneration) {
            return;
        }

        if (discovery.error && discovery.models.length === 0) {
            this.state.availableModels = [];
            this.state.modelDiscoveryStatus = discovery.error.includes('No language models')
                ? 'empty'
                : 'error';
            this.state.modelDiscoveryError = discovery.error;
            this.state.selectedModelId = undefined;
            this.state.selectedModelVendor = undefined;

            const activeTicket = this.controller.getActiveTicket();
            if (activeTicket && (activeTicket.state === 'PENDING' || activeTicket.state === 'AUTHORIZED')) {
                this.controller.invalidateActiveTicket('Selected model became unavailable');
            }

            this.postMessageToWebview({
                type: 'modelUnavailable',
                modelId: previousModelId,
                reason: discovery.error,
            });
        } else {
            const options: WebviewModelOption[] = discovery.models.map((m) => ({
                id: m.id,
                name: m.name,
                vendor: m.vendor,
                family: m.family,
                selectable: m.selectable,
                disabledReason: m.disabledReason,
            }));
            const selectable = options.filter((m) => m.selectable);

            this.state.availableModels = options;
            this.state.modelDiscoveryStatus = selectable.length > 0 ? 'ready' : 'empty';
            this.state.modelDiscoveryError =
                selectable.length === 0
                    ? 'Only blocked dynamic routing models were found. No eligible Copilot model is available.'
                    : undefined;

            const activeSelection = this.state.selectedModelId ?? previousModelId;

            if (activeSelection) {
                const stillAvailable = selectable.find((m) => m.id === activeSelection);
                if (stillAvailable) {
                    this.state.selectedModelId = stillAvailable.id;
                    this.state.selectedModelVendor = stillAvailable.vendor;
                } else {
                    // Previously selected model disappeared! Fail closed & invalidate active ticket.
                    this.state.selectedModelId = undefined;
                    this.state.selectedModelVendor = undefined;
                    const activeTicket = this.controller.getActiveTicket();
                    if (activeTicket && (activeTicket.state === 'PENDING' || activeTicket.state === 'AUTHORIZED')) {
                        this.controller.invalidateActiveTicket(
                            `Previously selected model "${activeSelection}" is no longer available`
                        );
                    }
                    this.postMessageToWebview({
                        type: 'modelUnavailable',
                        modelId: activeSelection,
                        reason: `Model "${activeSelection}" disappeared and is no longer available.`,
                    });
                }
            } else if (options.length === 1 && selectable.length === 1) {
                // Follow existing policy: single unambiguous Copilot model may be pre-selected
                this.state.selectedModelId = selectable[0].id;
                this.state.selectedModelVendor = selectable[0].vendor;
            } else {
                // Multiple models exist: never auto-select the first one
                this.state.selectedModelId = undefined;
                this.state.selectedModelVendor = undefined;
            }
        }

        if (!this.isSubmitting && !this.isProceeding && !this.controller.isBusy()) {
            this.updateView();
        }

        this.postMessageToWebview({
            type: 'modelsDiscovered',
            models: this.state.availableModels,
            selectedModelId: this.state.selectedModelId,
            status: this.state.modelDiscoveryStatus,
            error: this.state.modelDiscoveryError,
            generation,
        });
    }

    public captureActiveEditorSelection(): void {
        const editor = this.vscodeRef?.window?.activeTextEditor;
        if (!editor || editor.selection.isEmpty) {
            this.vscodeRef?.window?.showInformationMessage(
                'No active code selection found in editor.'
            );
            return;
        }

        const selectedText = editor.document.getText(editor.selection);
        this.state.selectedCode = selectedText;
        this.state.activeFile = editor.document.fileName.split(/[\\/]/).pop() || 'Editor';
        this.state.languageId = editor.document.languageId;
        this.updateView();
    }

    public clearSelection(): void {
        this.state.selectedCode = undefined;
        this.state.activeFile = undefined;
        this.state.languageId = undefined;
        this.updateView();
    }

    public updateView(): void {
        if (!this.view) return;
        this.state.banner = this.controller.getBanner();
        this.state.isInspecting = this.controller.isBusy();
        this.view.webview.html = getWebviewHtml(this.state);
    }

    private createFallbackCancellationTokenSource(): {
        token: {
            isCancellationRequested: boolean;
            onCancellationRequested: (listener: (e?: any) => any) => { dispose: () => void };
        };
        cancel: () => void;
        dispose: () => void;
    } {
        let cancelled = false;
        const listeners = new Set<(e?: any) => any>();
        return {
            token: {
                get isCancellationRequested() {
                    return cancelled;
                },
                onCancellationRequested: (listener: (e?: any) => any) => {
                    if (cancelled) {
                        try {
                            listener();
                        } catch (_) {}
                        return { dispose: () => {} };
                    }
                    listeners.add(listener);
                    return {
                        dispose: () => {
                            listeners.delete(listener);
                        },
                    };
                },
            },
            cancel: () => {
                if (cancelled) return;
                cancelled = true;
                for (const listener of Array.from(listeners)) {
                    try {
                        listener();
                    } catch (_) {}
                }
                listeners.clear();
            },
            dispose: () => {
                listeners.clear();
            },
        };
    }

    /**
     * Re-resolves the exact target model from vscode.lm immediately prior to sendRequest()
     * and validates the AUTHORIZED ticket before dispatching.
     */
    public async executeDispatch(ticket: DispatchTicket, _targetModel?: any): Promise<void> {
        const sessionEpoch = this.viewSessionId;
        const cts =
            typeof this.vscodeRef?.CancellationTokenSource === 'function'
                ? new this.vscodeRef.CancellationTokenSource()
                : this.createFallbackCancellationTokenSource();
        const dispatchToken = cts.token;
        const cancelHandle = {
            cancel: () => {
                try {
                    cts.cancel();
                } catch (_) {}
            },
        };
        this.activeDispatchCancellation = cancelHandle;

        try {
            if (
                this.isDisposed ||
                sessionEpoch !== this.viewSessionId ||
                dispatchToken?.isCancellationRequested
            ) {
                return;
            }

            if (
                this.state.selectedModelId &&
                ticket.modelId &&
                this.state.selectedModelId !== ticket.modelId
            ) {
                this.controller.invalidateActiveTicket(
                    'Target language model changed immediately before dispatch.'
                );
                return;
            }

            const freshTarget = await ModelSelector.resolveApprovedModel(
                this.vscodeRef,
                ticket.modelId
            );

            if (
                this.isDisposed ||
                sessionEpoch !== this.viewSessionId ||
                dispatchToken?.isCancellationRequested
            ) {
                return;
            }

            this.controller.validateTicketBeforeDispatch(
                ticket.id,
                this.state.promptText,
                this.state.selectedCode,
                freshTarget.modelId,
                freshTarget.vendor,
                freshTarget.serviceId
            );

            const result = await ControlledDispatcher.dispatchToModel(ticket, freshTarget.model, {
                vscodeRef: this.vscodeRef,
                cancellationToken: dispatchToken,
            });

            // Drop late asynchronous responses from a superseded or disposed webview session
            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                return;
            }

            if (result.success && typeof result.output === 'string') {
                this.state.lastResponse = result.output;
                this.controller.setBanner({
                    type: 'Allow',
                    title: 'Response Received',
                    message: `Response from ${result.destinationService} (${freshTarget.modelId}) received successfully.`,
                });
            } else if (!result.success) {
                this.controller.setBanner({
                    type: 'Disconnected',
                    title: 'Dispatch Failed',
                    message: result.error || 'Failed to dispatch request to language model.',
                });
            }
        } catch (err: any) {
            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                return;
            }
            if (ticket.state !== 'CONSUMED') {
                this.controller.invalidateActiveTicket(
                    err?.message || 'Pre-dispatch model verification failed.'
                );
            }
            this.controller.setBanner({
                type: 'Disconnected',
                title: 'Protection Unavailable (Fail Closed)',
                message: err?.message || 'Error during language model dispatch.',
            });
        } finally {
            if (this.activeDispatchCancellation === cancelHandle) {
                this.activeDispatchCancellation = null;
            }
            if (typeof cts?.dispose === 'function') {
                cts.dispose();
            }
        }
    }

    private invalidateOnModelOrProviderChange(reason: string): void {
        const ticket = this.controller.getActiveTicket();
        if (ticket && (ticket.state === 'PENDING' || ticket.state === 'AUTHORIZED')) {
            this.controller.invalidateActiveTicket(reason);
        }
    }

    public async handleWebviewMessage(message: any): Promise<void> {
        if (this.isDisposed || !message || typeof message !== 'object') {
            return;
        }

        switch (message.type) {
            case 'refreshModels': {
                if (typeof message.prompt === 'string') {
                    this.state.promptText = message.prompt;
                }
                await this.refreshAvailableModels();
                break;
            }

            case 'providerChanged': {
                if (typeof message.prompt === 'string') {
                    this.state.promptText = message.prompt;
                }
                const nextService = typeof message.serviceId === 'string' ? message.serviceId : '';
                if (nextService !== 'github_copilot') {
                    this.state.selectedModelId = undefined;
                    this.state.selectedModelVendor = undefined;
                    this.invalidateOnModelOrProviderChange(
                        `Unapproved provider "${nextService}" rejected`
                    );
                    this.controller.setBanner({
                        type: 'Block',
                        title: 'Unapproved AI Provider',
                        message: `Provider "${nextService}" is not permitted. Only GitHub Copilot is supported.`,
                    });
                    this.updateView();
                    return;
                }
                if (nextService !== this.state.selectedService) {
                    this.state.selectedService = nextService;
                    this.state.selectedModelId = undefined;
                    this.state.selectedModelVendor = undefined;
                    this.invalidateOnModelOrProviderChange('AI provider changed');
                    await this.refreshAvailableModels();
                }
                break;
            }

            case 'selectModel':
            case 'modelSelectionChanged': {
                if (typeof message.prompt === 'string') {
                    this.state.promptText = message.prompt;
                }
                if (typeof message.modelId !== 'string') {
                    return;
                }

                const candidateId = message.modelId.trim();
                if (!candidateId) {
                    this.state.selectedModelId = undefined;
                    this.state.selectedModelVendor = undefined;
                    this.invalidateOnModelOrProviderChange('Model selection cleared');
                    this.updateView();
                    return;
                }

                try {
                    const verified = await ModelSelector.resolveApprovedModel(
                        this.vscodeRef,
                        candidateId
                    );
                    const changed = this.state.selectedModelId !== verified.modelId;
                    this.state.selectedModelId = verified.modelId;
                    this.state.selectedModelVendor = verified.vendor;
                    if (changed) {
                        this.invalidateOnModelOrProviderChange(
                            `Selected model changed to "${verified.modelId}". Re-inspect before submitting.`
                        );
                    }
                } catch (err: any) {
                    this.state.selectedModelId = undefined;
                    this.state.selectedModelVendor = undefined;
                    this.invalidateOnModelOrProviderChange(
                        err?.message || 'Selected model rejected by security policy'
                    );
                    this.controller.setBanner({
                        type: 'Disconnected',
                        title: 'Protection Unavailable (Fail Closed)',
                        message: err?.message || 'Invalid model selection rejected.',
                    });
                }
                this.updateView();
                break;
            }

            case 'promptChanged': {
                if (typeof message.prompt === 'string') {
                    this.state.promptText = message.prompt;
                }
                break;
            }

            case 'submit': {
                if (this.isSubmitting || this.controller.isBusy()) {
                    return;
                }
                if (typeof message.prompt !== 'string') {
                    return;
                }

                const sessionEpoch = this.viewSessionId;
                this.isSubmitting = true;
                try {
                    const requestedService =
                        typeof message.serviceId === 'string' && message.serviceId.trim()
                            ? message.serviceId.trim()
                            : 'github_copilot';
                    this.state.promptText = message.prompt;
                    this.state.lastResponse = undefined;

                    if (requestedService !== 'github_copilot') {
                        this.controller.setBanner({
                            type: 'Block',
                            title: 'Unapproved AI Provider',
                            message: `Provider "${requestedService}" is not permitted. Only GitHub Copilot is supported.`,
                        });
                        this.updateView();
                        return;
                    }
                    this.state.selectedService = requestedService;

                    const intendedModelId =
                        typeof message.modelId === 'string' && message.modelId.trim()
                            ? message.modelId.trim()
                            : this.state.selectedModelId;
                    this.updateView();

                    let verifiedTarget: VerifiedModelTarget;
                    try {
                        verifiedTarget = await ModelSelector.resolveApprovedModel(
                            this.vscodeRef,
                            intendedModelId
                        );
                        if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                            return;
                        }
                        this.state.selectedModelId = verifiedTarget.modelId;
                        this.state.selectedModelVendor = verifiedTarget.vendor;
                    } catch (err: any) {
                        if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                            return;
                        }
                        this.controller.setBanner({
                            type: 'Disconnected',
                            title: 'Protection Unavailable (Fail Closed)',
                            message: err?.message || 'Language model resolution failed',
                        });
                        this.updateView();
                        return;
                    }

                    try {
                        const ticket = await this.controller.startSubmission(
                            this.state.promptText,
                            this.state.selectedCode,
                            verifiedTarget.serviceId,
                            { modelId: verifiedTarget.modelId, modelVendor: verifiedTarget.vendor }
                        );

                        if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                            return;
                        }

                        if (this.autoDispatch && ticket.state === 'AUTHORIZED') {
                            await this.executeDispatch(ticket, verifiedTarget.model);
                        }
                    } catch (err: any) {
                        if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                            return;
                        }
                        this.controller.setBanner({
                            type: 'Disconnected',
                            title: 'Submission Error',
                            message: err?.message || 'Submission error',
                        });
                    }
                    if (!this.isDisposed && sessionEpoch === this.viewSessionId) {
                        this.updateView();
                    }
                } finally {
                    if (sessionEpoch === this.viewSessionId) {
                        this.isSubmitting = false;
                    }
                }
                break;
            }

            case 'captureSelection': {
                this.captureActiveEditorSelection();
                break;
            }

            case 'clearSelection': {
                this.clearSelection();
                break;
            }

            case 'clearPrompt': {
                this.state.promptText = '';
                this.state.lastResponse = undefined;
                this.controller.invalidateActiveTicket('Prompt cleared');
                this.controller.clearBanner();
                this.updateView();
                break;
            }

            case 'coachCancel': {
                const ticket = this.controller.getActiveTicket();
                if (ticket) {
                    this.controller.handleCoachCancel(ticket.id);
                }
                this.updateView();
                break;
            }

            case 'coachProceed': {
                if (this.isProceeding || this.controller.isBusy()) {
                    return;
                }
                const sessionEpoch = this.viewSessionId;
                this.isProceeding = true;
                try {
                    const ticket = this.controller.getActiveTicket();
                    if (ticket) {
                        const currentPrompt =
                            typeof message.prompt === 'string'
                                ? message.prompt
                                : this.state.promptText;
                        const currentSelectedModelId =
                            typeof message.modelId === 'string' && message.modelId.trim()
                                ? message.modelId.trim()
                                : this.state.selectedModelId ?? ticket.modelId;

                        try {
                            const verifiedTarget = await ModelSelector.resolveApprovedModel(
                                this.vscodeRef,
                                currentSelectedModelId
                            );

                            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                                return;
                            }

                            const updatedTicket = await this.controller.handleCoachProceed(
                                ticket.id,
                                currentPrompt,
                                this.state.selectedCode,
                                { modelId: verifiedTarget.modelId, modelVendor: verifiedTarget.vendor },
                                this.state.selectedService
                            );

                            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                                return;
                            }

                            if (this.autoDispatch && updatedTicket.state === 'AUTHORIZED') {
                                await this.executeDispatch(updatedTicket, verifiedTarget.model);
                            }
                        } catch (err: any) {
                            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                                return;
                            }
                            this.controller.invalidateActiveTicket(
                                err?.message || 'Coach proceed failed model validation'
                            );
                            this.controller.setBanner({
                                type: 'Disconnected',
                                title: 'Protection Unavailable (Fail Closed)',
                                message: err?.message || 'Coach proceed error',
                            });
                        }
                    }
                    if (!this.isDisposed && sessionEpoch === this.viewSessionId) {
                        this.updateView();
                    }
                } finally {
                    if (sessionEpoch === this.viewSessionId) {
                        this.isProceeding = false;
                    }
                }
                break;
            }

            case 'redactCancel': {
                const ticket = this.controller.getActiveTicket();
                if (ticket) {
                    this.controller.handleRedactCancel(ticket.id);
                }
                this.updateView();
                break;
            }

            case 'redactProceed': {
                if (this.isProceeding || this.controller.isBusy()) {
                    return;
                }
                const sessionEpoch = this.viewSessionId;
                this.isProceeding = true;
                try {
                    const ticket = this.controller.getActiveTicket();
                    if (ticket && ticket.authorizedContent) {
                        const currentSelectedModelId =
                            typeof message.modelId === 'string' && message.modelId.trim()
                                ? message.modelId.trim()
                                : this.state.selectedModelId ?? ticket.modelId;

                        try {
                            // Write sanitized text back into prompt
                            this.state.promptText = ticket.authorizedContent;

                            const verifiedTarget = await ModelSelector.resolveApprovedModel(
                                this.vscodeRef,
                                currentSelectedModelId
                            );

                            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                                return;
                            }

                            const updatedTicket = this.controller.handleRedactProceed(
                                ticket.id,
                                this.state.promptText,
                                this.state.selectedCode,
                                { modelId: verifiedTarget.modelId, modelVendor: verifiedTarget.vendor },
                                this.state.selectedService
                            );

                            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                                return;
                            }

                            if (this.autoDispatch && updatedTicket.state === 'AUTHORIZED') {
                                await this.executeDispatch(updatedTicket, verifiedTarget.model);
                            }
                        } catch (err: any) {
                            if (this.isDisposed || sessionEpoch !== this.viewSessionId) {
                                return;
                            }
                            this.controller.invalidateActiveTicket(
                                err?.message || 'Redact proceed failed model validation'
                            );
                            this.controller.setBanner({
                                type: 'Disconnected',
                                title: 'Protection Unavailable (Fail Closed)',
                                message: err?.message || 'Redact proceed error',
                            });
                        }
                    }
                    if (!this.isDisposed && sessionEpoch === this.viewSessionId) {
                        this.updateView();
                    }
                } finally {
                    if (sessionEpoch === this.viewSessionId) {
                        this.isProceeding = false;
                    }
                }
                break;
            }

            case 'clearBanner': {
                this.controller.clearBanner();
                this.updateView();
                break;
            }
        }
    }
}
