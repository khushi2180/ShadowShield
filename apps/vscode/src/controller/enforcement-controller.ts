import { IIpcClient } from '../ipc/client-interface';
import { ModelSelector } from '../model/model-selector';
import { BannerState, DispatchTicket } from './types';
import { hashContent } from '../util/crypto';

export class VsCodeEnforcementController {
    private client: IIpcClient;
    private ticketCounter = 0;
    private activeTicket: DispatchTicket | null = null;
    private currentBanner: BannerState = { type: 'None' };
    private isInspecting = false;

    constructor(client: IIpcClient) {
        this.client = client;
    }

    public getClient(): IIpcClient {
        return this.client;
    }

    public setClient(client: IIpcClient): void {
        this.client = client;
    }

    public getActiveTicket(): DispatchTicket | null {
        return this.activeTicket;
    }

    public getBanner(): BannerState {
        return this.currentBanner;
    }

    public setBanner(banner: BannerState): void {
        this.currentBanner = banner;
    }

    public isBusy(): boolean {
        return this.isInspecting;
    }

    public clearBanner(): void {
        this.currentBanner = { type: 'None' };
    }

    /**
     * Entrypoint for developer prompt submission.
     * Evaluates AI Access first, followed by DLP inspection if cleared.
     * Binds immutable content snapshot and model identity to the created ticket.
     */
    public async startSubmission(
        promptText: string,
        selectedCode?: string,
        serviceId: string = 'github_copilot',
        modelInfo?: { modelId: string; modelVendor: string }
    ): Promise<DispatchTicket> {
        if (this.isInspecting) {
            throw new Error('A security inspection is already in progress.');
        }

        // Invalidate any previously pending or authorized ticket on new submission
        if (this.activeTicket && this.activeTicket.state !== 'CONSUMED') {
            this.activeTicket.state = 'INVALIDATED';
        }

        const trimmedPrompt = promptText.trim();
        if (!trimmedPrompt) {
            throw new Error('Prompt cannot be empty');
        }

        // Strict provider and model identity validation
        if (serviceId !== 'github_copilot') {
            const ticketId = `sub_${Date.now()}_${++this.ticketCounter}`;
            const failedTicket: DispatchTicket = {
                id: ticketId,
                contentHash: hashContent(promptText),
                targetService: serviceId,
                state: 'INVALIDATED',
                rawContent: promptText,
                createdAt: Date.now(),
                modelId: modelInfo?.modelId,
                modelVendor: modelInfo?.modelVendor,
            };
            this.failClosed(
                failedTicket,
                `Security violation: Provider "${serviceId}" is unapproved (expected "github_copilot").`
            );
            return failedTicket;
        }

        if (modelInfo && modelInfo.modelVendor !== 'copilot') {
            const ticketId = `sub_${Date.now()}_${++this.ticketCounter}`;
            const failedTicket: DispatchTicket = {
                id: ticketId,
                contentHash: hashContent(promptText),
                targetService: serviceId,
                state: 'INVALIDATED',
                rawContent: promptText,
                createdAt: Date.now(),
                modelId: modelInfo.modelId,
                modelVendor: modelInfo.modelVendor,
            };
            this.failClosed(
                failedTicket,
                `Security violation: Model vendor "${modelInfo.modelVendor}" is unapproved (expected "copilot").`
            );
            return failedTicket;
        }

        if (modelInfo && ModelSelector.isDynamicRoutingModel(modelInfo.modelId)) {
            const ticketId = `sub_${Date.now()}_${++this.ticketCounter}`;
            const failedTicket: DispatchTicket = {
                id: ticketId,
                contentHash: hashContent(promptText),
                targetService: serviceId,
                state: 'INVALIDATED',
                rawContent: promptText,
                createdAt: Date.now(),
                modelId: modelInfo.modelId,
                modelVendor: modelInfo.modelVendor,
            };
            this.failClosed(
                failedTicket,
                `Security violation: Dynamic routing model "${modelInfo.modelId}" cannot be bound to authorization.`
            );
            return failedTicket;
        }

        const fullSnapshot = promptText + (selectedCode ? '\n' + selectedCode : '');
        const contentHash = hashContent(fullSnapshot);

        const ticketId = `sub_${Date.now()}_${++this.ticketCounter}`;
        const ticket: DispatchTicket = {
            id: ticketId,
            contentHash,
            targetService: serviceId,
            state: 'PENDING',
            rawContent: fullSnapshot,
            promptText,
            selectedCode,
            modelId: modelInfo?.modelId,
            modelVendor: modelInfo?.modelVendor,
            createdAt: Date.now(),
        };

        this.activeTicket = ticket;
        this.isInspecting = true;

        try {
            if (!(await this.ensureConnected(ticket))) {
                return ticket;
            }

            if (this.isTicketInvalidated(ticket)) {
                return ticket;
            }

            // Step 1: Evaluate AI Access first (authoritative policy check)
            const accessResp = await this.client.evaluateAiAccess(serviceId, 'Policy');

            if (this.isTicketInvalidated(ticket)) {
                return ticket;
            }

            if (!accessResp || !accessResp.decision) {
                this.failClosed(ticket, 'Malformed AI Access response from security engine.');
                return ticket;
            }

            if (accessResp.decision === 'Block') {
                ticket.state = 'INVALIDATED';
                ticket.action = 'Block';
                this.currentBanner = {
                    type: 'Block',
                    title: 'AI Service Blocked',
                    message: `ShadowShield blocked access to ${serviceId} based on organization policy.`,
                };
                return ticket;
            }

            if (accessResp.decision === 'Coach') {
                ticket.state = 'PENDING';
                ticket.action = 'Coach';
                ticket.coachReason = 'AiAccess';
                this.currentBanner = {
                    type: 'Coach',
                    coachReason: 'AiAccess',
                    title: 'AI Service Review',
                    message: `This AI service (${serviceId}) requires review under your organization's policy.`,
                };
                return ticket;
            }

            if (accessResp.decision === 'Allow' || accessResp.decision === 'AllowRestricted') {
                // Step 2: Proceed to DLP Inspect
                return await this.runDlpInspection(ticket);
            }

            // Unknown AI Access decision fails closed
            this.failClosed(
                ticket,
                `Unknown AI Access decision "${(accessResp as any).decision}" from security engine.`
            );
            return ticket;
        } catch (err: any) {
            if (this.isTicketInvalidated(ticket)) {
                return ticket;
            }
            const msg = err?.message || 'Inspection error';
            this.failClosed(ticket, `ShadowShield request failed: ${msg}`);
            return ticket;
        } finally {
            if (this.activeTicket === ticket) {
                this.isInspecting = false;
            }
        }
    }

    /**
     * Executes DLP inspection against the Rust core.
     * Only called after AI Access is confirmed.
     */
    private async runDlpInspection(ticket: DispatchTicket): Promise<DispatchTicket> {
        try {
            const inspectResp = await this.client.inspect({
                source: 'VSCode',
                ai_service: ticket.targetService,
                content: ticket.rawContent,
                timestamp: Date.now(),
            });

            if (ticket.state === 'INVALIDATED') {
                return ticket;
            }

            if (!inspectResp || !inspectResp.action) {
                this.failClosed(ticket, 'Malformed DLP response from security engine.');
                return ticket;
            }

            ticket.action = inspectResp.action;

            switch (inspectResp.action) {
                case 'Allow':
                    ticket.state = 'AUTHORIZED';
                    ticket.authorizedContent = ticket.rawContent;
                    this.currentBanner = {
                        type: 'Allow',
                        title: 'Submission Allowed',
                        message: 'ShadowShield verified prompt content against security policy.',
                    };
                    break;

                case 'Coach':
                    ticket.state = 'PENDING';
                    ticket.coachReason = 'DataProtection';
                    this.currentBanner = {
                        type: 'Coach',
                        coachReason: 'DataProtection',
                        title: 'Sensitive Information Detected',
                        message:
                            'ShadowShield detected potentially sensitive information in this request. Review before continuing.',
                    };
                    break;

                case 'Redact':
                    if (
                        inspectResp.sanitized_content !== null &&
                        inspectResp.sanitized_content !== undefined &&
                        typeof inspectResp.sanitized_content === 'string'
                    ) {
                        ticket.state = 'PENDING';
                        ticket.authorizedContent = inspectResp.sanitized_content;
                        this.currentBanner = {
                            type: 'Redact',
                            title: 'Data Redacted',
                            message:
                                'Sensitive information was removed from this request before dispatch.',
                            sanitizedContent: inspectResp.sanitized_content,
                        };
                    } else {
                        // Fail closed if sanitized_content is unexpectedly missing or invalid
                        this.failClosed(ticket, 'Redaction engine returned empty or invalid content.');
                    }
                    break;

                case 'Block':
                    ticket.state = 'INVALIDATED';
                    this.currentBanner = {
                        type: 'Block',
                        title: 'Submission Blocked',
                        message:
                            "ShadowShield blocked this request based on your organization's policy.",
                    };
                    break;

                default:
                    this.failClosed(
                        ticket,
                        `Unknown DLP action "${(inspectResp as any).action}" from security engine.`
                    );
                    break;
            }

            return ticket;
        } catch (err: any) {
            if (this.isTicketInvalidated(ticket)) {
                return ticket;
            }
            const msg = err?.message || 'DLP inspection failure';
            this.failClosed(ticket, `DLP inspection failed: ${msg}`);
            return ticket;
        }
    }

    /**
     * Handles user clicking Proceed on a Coach banner.
     * Enforces stale-content and model/provider-stability protection before resuming.
     */
    public async handleCoachProceed(
        ticketId: string,
        currentPromptText: string,
        currentSelectedCode?: string,
        currentModelInfo?: { modelId: string; modelVendor: string },
        currentServiceId?: string
    ): Promise<DispatchTicket> {
        if (this.isInspecting) {
            throw new Error('A security inspection is already in progress.');
        }

        const ticket = this.validatePendingTicket(ticketId);

        if (!this.client.isConnected()) {
            this.failClosed(ticket, 'Agent disconnected. Submission blocked.');
            return ticket;
        }

        // Stale-content check: Verify user did not edit content while coach banner was displayed
        const currentSnapshot =
            currentPromptText + (currentSelectedCode ? '\n' + currentSelectedCode : '');
        const currentHash = hashContent(currentSnapshot);

        if (currentHash !== ticket.contentHash) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Stale Content)',
                message:
                    'Composer content was modified while awaiting confirmation. Inspection discarded.',
            };
            return ticket;
        }

        if (!this.verifyModelAndProviderStability(ticket, currentModelInfo, currentServiceId)) {
            return ticket;
        }

        // If this was an AI Access coach, proceeding now advances to DLP inspection
        if (ticket.coachReason === 'AiAccess') {
            this.isInspecting = true;
            try {
                return await this.runDlpInspection(ticket);
            } finally {
                this.isInspecting = false;
            }
        }

        // If this was DLP coach, proceeding authorizes the original snapshot
        if (ticket.coachReason === 'DataProtection') {
            ticket.state = 'AUTHORIZED';
            ticket.authorizedContent = ticket.rawContent;
            this.currentBanner = {
                type: 'Allow',
                title: 'Submission Authorized',
                message: 'Developer acknowledged coach advisory. Ready for dispatch.',
            };
            return ticket;
        }

        ticket.state = 'INVALIDATED';
        return ticket;
    }

    /**
     * Handles user clicking Cancel on a Coach banner.
     */
    public handleCoachCancel(ticketId: string): DispatchTicket {
        const ticket = this.validatePendingTicket(ticketId);
        ticket.state = 'INVALIDATED';
        this.currentBanner = { type: 'None' };
        return ticket;
    }

    /**
     * Handles user confirming redaction write-back and dispatch.
     * Verifies that the prompt reflects the sanitized text and model hasn't changed.
     */
    public handleRedactProceed(
        ticketId: string,
        currentPromptText: string,
        currentSelectedCode?: string,
        currentModelInfo?: { modelId: string; modelVendor: string },
        currentServiceId?: string
    ): DispatchTicket {
        const ticket = this.validatePendingTicket(ticketId);

        if (!this.client.isConnected()) {
            this.failClosed(ticket, 'Agent disconnected. Submission blocked.');
            return ticket;
        }

        if (!ticket.authorizedContent) {
            this.failClosed(ticket, 'No sanitized content available for dispatch.');
            return ticket;
        }

        // Write-back verification: if prompt text is provided, it must equal authorized sanitized content
        if (
            typeof currentPromptText === 'string' &&
            currentPromptText !== ticket.authorizedContent
        ) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Stale Content)',
                message:
                    'Redacted text was modified before dispatch. Security authorization discarded.',
            };
            return ticket;
        }

        // Selected code check: if code was originally selected, it must not be mutated
        if (
            ticket.selectedCode !== undefined &&
            currentSelectedCode !== ticket.selectedCode
        ) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Stale Content)',
                message:
                    'Selected code was modified before dispatch. Security authorization discarded.',
            };
            return ticket;
        }

        if (!this.verifyModelAndProviderStability(ticket, currentModelInfo, currentServiceId)) {
            return ticket;
        }

        ticket.state = 'AUTHORIZED';
        this.currentBanner = {
            type: 'Allow',
            title: 'Redacted Prompt Authorized',
            message: 'Sanitized text ready for dispatch.',
        };
        return ticket;
    }

    public handleRedactCancel(ticketId: string): DispatchTicket {
        const ticket = this.validatePendingTicket(ticketId);
        ticket.state = 'INVALIDATED';
        this.currentBanner = { type: 'None' };
        return ticket;
    }

    /**
     * Pre-dispatch validation gate verifying that an AUTHORIZED ticket remains bound
     * to the exact content and model identity at the moment of dispatch.
     */
    public validateTicketBeforeDispatch(
        ticketId: string,
        currentPromptText: string,
        currentSelectedCode?: string,
        currentModelId?: string,
        currentModelVendor?: string,
        currentServiceId?: string
    ): DispatchTicket {
        const ticket = this.activeTicket;
        if (!ticket || ticket.id !== ticketId) {
            throw new Error(`Ticket ${ticketId} not found or inactive`);
        }
        if (ticket.state !== 'AUTHORIZED') {
            throw new Error(
                `Ticket ${ticketId} is not in AUTHORIZED state (is: ${ticket.state})`
            );
        }

        if (currentServiceId !== undefined && currentServiceId !== ticket.targetService) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Provider Changed)',
                message: 'Target AI provider changed after authorization. Submission blocked.',
            };
            throw new Error('Security violation: Provider identity changed after authorization.');
        }

        // Verify model identity
        if (
            ticket.modelId &&
            currentModelId !== undefined &&
            ticket.modelId !== currentModelId
        ) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Model Changed)',
                message: 'Target language model changed after authorization. Submission blocked.',
            };
            throw new Error('Security violation: Model identity changed after authorization.');
        }

        if (
            ticket.modelVendor &&
            currentModelVendor !== undefined &&
            ticket.modelVendor !== currentModelVendor
        ) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Model Changed)',
                message: 'Target language model vendor changed after authorization. Submission blocked.',
            };
            throw new Error('Security violation: Model vendor changed after authorization.');
        }

        // Content verification
        if (ticket.action === 'Redact') {
            if (currentPromptText !== ticket.authorizedContent) {
                ticket.state = 'INVALIDATED';
                this.currentBanner = {
                    type: 'Block',
                    title: 'Submission Cancelled (Stale Content)',
                    message: 'Redacted content was modified before dispatch. Submission blocked.',
                };
                throw new Error('Security violation: Redacted content was modified before dispatch.');
            }
        } else {
            const currentSnapshot =
                currentPromptText + (currentSelectedCode ? '\n' + currentSelectedCode : '');
            const currentHash = hashContent(currentSnapshot);
            if (currentHash !== ticket.contentHash) {
                ticket.state = 'INVALIDATED';
                this.currentBanner = {
                    type: 'Block',
                    title: 'Submission Cancelled (Stale Content)',
                    message: 'Composer content was modified after authorization. Submission blocked.',
                };
                throw new Error('Security violation: Content modified after authorization.');
            }
        }

        return ticket;
    }

    public handleDisconnect(reason: string = 'Agent disconnected'): void {
        if (this.activeTicket) {
            this.activeTicket.state = 'INVALIDATED';
        }
        this.currentBanner = {
            type: 'Disconnected',
            title: 'Protection Unavailable (Fail Closed)',
            message: reason,
        };
        this.isInspecting = false;
    }

    public invalidateActiveTicket(reason: string): DispatchTicket | null {
        const hadActiveOperation =
            this.isInspecting ||
            (this.activeTicket !== null &&
                (this.activeTicket.state === 'PENDING' ||
                    this.activeTicket.state === 'AUTHORIZED' ||
                    this.activeTicket.state === 'DISPATCHING'));

        if (this.activeTicket && this.activeTicket.state !== 'CONSUMED') {
            this.activeTicket.state = 'INVALIDATED';
        }

        if (hadActiveOperation) {
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled',
                message: reason,
            };
        } else {
            this.currentBanner = { type: 'None' };
        }

        this.isInspecting = false;
        return this.activeTicket;
    }

    private validatePendingTicket(ticketId: string): DispatchTicket {
        if (!this.activeTicket || this.activeTicket.id !== ticketId) {
            throw new Error(`Ticket ${ticketId} not found or inactive`);
        }
        if (this.activeTicket.state !== 'PENDING') {
            throw new Error(
                `Ticket ${ticketId} is not in PENDING state (is: ${this.activeTicket.state})`
            );
        }
        return this.activeTicket;
    }

    private async ensureConnected(ticket: DispatchTicket): Promise<boolean> {
        if (this.client.isConnected()) {
            return true;
        }

        if (typeof this.client.connect === 'function') {
            try {
                await this.client.connect();
            } catch (err: any) {
                const msg = err?.message || 'Agent disconnected';
                this.failClosed(ticket, `Agent disconnected. Submission blocked (${msg}).`);
                return false;
            }
        }

        if (!this.client.isConnected()) {
            this.failClosed(ticket, 'Agent disconnected. Submission blocked.');
            return false;
        }

        return true;
    }

    private verifyModelAndProviderStability(
        ticket: DispatchTicket,
        currentModelInfo?: { modelId: string; modelVendor: string },
        currentServiceId?: string
    ): boolean {
        if (currentServiceId !== undefined && currentServiceId !== ticket.targetService) {
            ticket.state = 'INVALIDATED';
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Provider Changed)',
                message:
                    'Target AI provider changed while awaiting confirmation. Inspection discarded.',
            };
            return false;
        }

        if (ticket.modelId && currentModelInfo) {
            if (
                currentModelInfo.modelId !== ticket.modelId ||
                (ticket.modelVendor && currentModelInfo.modelVendor !== ticket.modelVendor)
            ) {
                ticket.state = 'INVALIDATED';
                this.currentBanner = {
                    type: 'Block',
                    title: 'Submission Cancelled (Model Changed)',
                    message:
                        'Target language model changed while awaiting confirmation. Inspection discarded.',
                };
                return false;
            }
        }

        return true;
    }

    private isTicketInvalidated(ticket: DispatchTicket): boolean {
        return ticket.state === 'INVALIDATED';
    }

    private failClosed(ticket: DispatchTicket, reason: string): void {
        ticket.state = 'INVALIDATED';
        this.currentBanner = {
            type: 'Disconnected',
            title: 'Protection Unavailable (Fail Closed)',
            message: reason,
        };
    }
}
