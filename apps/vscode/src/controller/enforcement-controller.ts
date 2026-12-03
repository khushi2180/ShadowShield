import { IIpcClient } from '../ipc/client-interface';
import { IPC_CONSTANTS } from '../ipc/framing';
import { ModelSelector } from '../model/model-selector';
import {
    CONVERSATION_LIMITS,
    FramedConversationPayload,
    computeConversationPayloadHash,
    mapMultiTurnRedaction,
    serializeFramedConversation
} from './conversation';
import { BannerState, ConversationContext, DispatchTicket, OutboundChatMessage } from './types';
import { hashContent } from '../util/crypto';

export class VsCodeEnforcementController {
    private client: IIpcClient;
    private ticketCounter = 0;
    private activeTicket: DispatchTicket | null = null;
    private currentBanner: BannerState = { type: 'None' };
    private isInspecting = false;
    private framedPayloads = new Map<
        string,
        { framed: FramedConversationPayload; priorMessages: OutboundChatMessage[] }
    >();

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
     * Binds immutable content snapshot, conversation payload hash, and model identity to the created ticket.
     */
    public async startSubmission(
        promptText: string,
        selectedCode?: string,
        serviceId: string = 'github_copilot',
        modelInfo?: { modelId: string; modelVendor: string },
        conversationContext?: ConversationContext
    ): Promise<DispatchTicket> {
        if (this.isInspecting) {
            throw new Error('A security inspection is already in progress.');
        }

        // Invalidate any previously pending or authorized ticket on new submission
        if (this.activeTicket && this.activeTicket.state !== 'CONSUMED') {
            this.activeTicket.state = 'INVALIDATED';
            this.framedPayloads.delete(this.activeTicket.id);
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

        const priorMessages = conversationContext?.priorMessages ?? [];
        const outboundMessages: OutboundChatMessage[] = [
            ...priorMessages,
            { role: 'user', content: fullSnapshot }
        ];

        let framedPayload: FramedConversationPayload | undefined;
        let payloadHash: string | undefined;

        if (conversationContext) {
            const effectiveLimit = Math.min(
                CONVERSATION_LIMITS.MAX_OUTBOUND_PAYLOAD_BYTES,
                IPC_CONSTANTS.MAX_FRAME_LENGTH_BYTES - 4096,
                conversationContext.maxModelInputBytes && conversationContext.maxModelInputBytes > 0
                    ? conversationContext.maxModelInputBytes
                    : Number.POSITIVE_INFINITY
            );

            if (priorMessages.length > 0) {
                framedPayload = serializeFramedConversation(outboundMessages);
                if (framedPayload.totalBytes > effectiveLimit) {
                    const failedTicket: DispatchTicket = {
                        id: ticketId,
                        contentHash,
                        targetService: serviceId,
                        state: 'INVALIDATED',
                        rawContent: fullSnapshot,
                        conversationId: conversationContext.conversationId,
                        sessionGeneration: conversationContext.sessionGeneration,
                        createdAt: Date.now(),
                        modelId: modelInfo?.modelId,
                        modelVendor: modelInfo?.modelVendor,
                    };
                    this.failClosed(
                        failedTicket,
                        'Conversation payload exceeds maximum inspection or model context limit; fail-closed.'
                    );
                    return failedTicket;
                }
            } else if (Buffer.byteLength(fullSnapshot, 'utf8') > effectiveLimit) {
                const failedTicket: DispatchTicket = {
                    id: ticketId,
                    contentHash,
                    targetService: serviceId,
                    state: 'INVALIDATED',
                    rawContent: fullSnapshot,
                    conversationId: conversationContext.conversationId,
                    sessionGeneration: conversationContext.sessionGeneration,
                    createdAt: Date.now(),
                    modelId: modelInfo?.modelId,
                    modelVendor: modelInfo?.modelVendor,
                };
                this.failClosed(
                    failedTicket,
                    'Prompt payload exceeds maximum inspection or model context limit; fail-closed.'
                );
                return failedTicket;
            }

            payloadHash = computeConversationPayloadHash({
                conversationId: conversationContext.conversationId,
                sessionGeneration: conversationContext.sessionGeneration,
                serviceId,
                modelId: modelInfo?.modelId ?? '',
                modelVendor: modelInfo?.modelVendor ?? '',
                messages: outboundMessages,
            });
        }

        const ticket: DispatchTicket = {
            id: ticketId,
            contentHash,
            payloadHash,
            conversationId: conversationContext?.conversationId,
            sessionGeneration: conversationContext?.sessionGeneration,
            targetService: serviceId,
            state: 'PENDING',
            rawContent: fullSnapshot,
            promptText,
            selectedCode,
            modelId: modelInfo?.modelId,
            modelVendor: modelInfo?.modelVendor,
            createdAt: Date.now(),
        };

        if (framedPayload) {
            this.framedPayloads.set(ticket.id, {
                framed: framedPayload,
                priorMessages: priorMessages.map((m) => ({ role: m.role, content: m.content })),
            });
        }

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
        const multiTurn = this.framedPayloads.get(ticket.id);
        const inspectContent = multiTurn ? multiTurn.framed.framedText : ticket.rawContent;

        try {
            const inspectResp = await this.client.inspect({
                source: 'VSCode',
                ai_service: ticket.targetService,
                content: inspectContent,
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
                    this.bindAuthorizedMessages(
                        ticket,
                        multiTurn
                            ? [
                                  ...multiTurn.priorMessages.map((m) => ({
                                      role: m.role,
                                      content: m.content,
                                  })),
                                  { role: 'user', content: ticket.rawContent },
                              ]
                            : [{ role: 'user', content: ticket.rawContent }]
                    );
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
                        if (multiTurn) {
                            const mapping = mapMultiTurnRedaction(multiTurn.framed, inspectResp);
                            if (!mapping.ok) {
                                this.failClosed(ticket, mapping.reason);
                                break;
                            }
                            ticket.state = 'PENDING';
                            ticket.authorizedContent = mapping.currentTurnContent;
                            ticket.redactionUpdate = {
                                priorSanitizedMessages: mapping.priorSanitizedMessages,
                                currentTurnContent: mapping.currentTurnContent,
                            };
                            this.bindAuthorizedMessages(ticket, [
                                ...multiTurn.priorMessages.map((m, idx) => ({
                                    role: m.role,
                                    content: mapping.priorSanitizedMessages[idx],
                                })),
                                { role: 'user', content: mapping.currentTurnContent },
                            ]);
                            this.currentBanner = {
                                type: 'Redact',
                                title: 'Data Redacted',
                                message:
                                    'Sensitive information was removed from this request before dispatch.',
                                sanitizedContent: mapping.currentTurnContent,
                            };
                        } else {
                            ticket.state = 'PENDING';
                            ticket.authorizedContent = inspectResp.sanitized_content;
                            this.bindAuthorizedMessages(ticket, [
                                { role: 'user', content: inspectResp.sanitized_content },
                            ]);
                            this.currentBanner = {
                                type: 'Redact',
                                title: 'Data Redacted',
                                message:
                                    'Sensitive information was removed from this request before dispatch.',
                                sanitizedContent: inspectResp.sanitized_content,
                            };
                        }
                    } else {
                        // Fail closed if sanitized_content is unexpectedly missing or invalid
                        this.failClosed(ticket, 'Redaction engine returned empty or invalid content.');
                    }
                    break;

                case 'Block':
                    ticket.state = 'INVALIDATED';
                    this.framedPayloads.delete(ticket.id);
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
     * Enforces stale-content, conversation integrity, and model/provider-stability protection before resuming.
     */
    public async handleCoachProceed(
        ticketId: string,
        currentPromptText: string,
        currentSelectedCode?: string,
        currentModelInfo?: { modelId: string; modelVendor: string },
        currentServiceId?: string,
        currentConversationContext?: ConversationContext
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
            this.framedPayloads.delete(ticket.id);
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

        if (
            !this.verifyConversationStability(
                ticket,
                currentSnapshot,
                currentModelInfo?.modelId,
                currentModelInfo?.modelVendor,
                currentServiceId,
                currentConversationContext
            )
        ) {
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

        // If this was DLP coach, proceeding authorizes the original snapshot & prior context
        if (ticket.coachReason === 'DataProtection') {
            const multiTurn = this.framedPayloads.get(ticket.id);
            ticket.state = 'AUTHORIZED';
            ticket.authorizedContent = ticket.rawContent;
            this.bindAuthorizedMessages(
                ticket,
                multiTurn
                    ? [
                          ...multiTurn.priorMessages.map((m) => ({
                              role: m.role,
                              content: m.content,
                          })),
                          { role: 'user', content: ticket.rawContent },
                      ]
                    : [{ role: 'user', content: ticket.rawContent }]
            );
            this.currentBanner = {
                type: 'Allow',
                title: 'Submission Authorized',
                message: 'Developer acknowledged coach advisory. Ready for dispatch.',
            };
            return ticket;
        }

        ticket.state = 'INVALIDATED';
        this.framedPayloads.delete(ticket.id);
        return ticket;
    }

    /**
     * Handles user clicking Cancel on a Coach banner.
     */
    public handleCoachCancel(ticketId: string): DispatchTicket {
        const ticket = this.validatePendingTicket(ticketId);
        ticket.state = 'INVALIDATED';
        this.framedPayloads.delete(ticket.id);
        this.currentBanner = { type: 'None' };
        return ticket;
    }

    /**
     * Handles user confirming redaction write-back and dispatch.
     * Verifies that the prompt reflects the sanitized text, conversation context hasn't changed,
     * and model/provider hasn't changed.
     */
    public handleRedactProceed(
        ticketId: string,
        currentPromptText: string,
        currentSelectedCode?: string,
        currentModelInfo?: { modelId: string; modelVendor: string },
        currentServiceId?: string,
        currentConversationContext?: ConversationContext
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
            this.framedPayloads.delete(ticket.id);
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
            this.framedPayloads.delete(ticket.id);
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

        if (
            !this.verifyConversationStability(
                ticket,
                ticket.rawContent,
                currentModelInfo?.modelId,
                currentModelInfo?.modelVendor,
                currentServiceId,
                currentConversationContext
            )
        ) {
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
        this.framedPayloads.delete(ticket.id);
        this.currentBanner = { type: 'None' };
        return ticket;
    }

    /**
     * Pre-dispatch validation gate verifying that an AUTHORIZED ticket remains bound
     * to the exact content, conversation context, and model identity at the moment of dispatch.
     */
    public validateTicketBeforeDispatch(
        ticketId: string,
        currentPromptText: string,
        currentSelectedCode?: string,
        currentModelId?: string,
        currentModelVendor?: string,
        currentServiceId?: string,
        currentConversationContext?: ConversationContext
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
            this.framedPayloads.delete(ticket.id);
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
            this.framedPayloads.delete(ticket.id);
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
            this.framedPayloads.delete(ticket.id);
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Model Changed)',
                message: 'Target language model vendor changed after authorization. Submission blocked.',
            };
            throw new Error('Security violation: Model vendor changed after authorization.');
        }

        const currentSnapshot =
            currentPromptText + (currentSelectedCode ? '\n' + currentSelectedCode : '');

        // Content verification
        if (ticket.action === 'Redact') {
            if (currentPromptText !== ticket.authorizedContent) {
                ticket.state = 'INVALIDATED';
                this.framedPayloads.delete(ticket.id);
                this.currentBanner = {
                    type: 'Block',
                    title: 'Submission Cancelled (Stale Content)',
                    message: 'Redacted content was modified before dispatch. Submission blocked.',
                };
                throw new Error('Security violation: Redacted content was modified before dispatch.');
            }
            if (
                !this.verifyConversationStability(
                    ticket,
                    ticket.rawContent,
                    currentModelId,
                    currentModelVendor,
                    currentServiceId,
                    currentConversationContext
                )
            ) {
                throw new Error('Security violation: Conversation context changed after authorization.');
            }
        } else {
            const currentHash = hashContent(currentSnapshot);
            if (currentHash !== ticket.contentHash) {
                ticket.state = 'INVALIDATED';
                this.framedPayloads.delete(ticket.id);
                this.currentBanner = {
                    type: 'Block',
                    title: 'Submission Cancelled (Stale Content)',
                    message: 'Composer content was modified after authorization. Submission blocked.',
                };
                throw new Error('Security violation: Content modified after authorization.');
            }
            if (
                !this.verifyConversationStability(
                    ticket,
                    currentSnapshot,
                    currentModelId,
                    currentModelVendor,
                    currentServiceId,
                    currentConversationContext
                )
            ) {
                throw new Error('Security violation: Conversation context changed after authorization.');
            }
        }

        if (!this.verifyAuthorizedPayloadIntegrity(ticket)) {
            ticket.state = 'INVALIDATED';
            this.framedPayloads.delete(ticket.id);
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Tampered Payload)',
                message: 'Authorized payload sequence was altered before dispatch. Submission blocked.',
            };
            throw new Error('Security violation: Authorized payload integrity check failed.');
        }

        this.framedPayloads.delete(ticket.id);
        return ticket;
    }

    public handleDisconnect(reason: string = 'Agent disconnected'): void {
        if (this.activeTicket) {
            this.activeTicket.state = 'INVALIDATED';
            this.framedPayloads.delete(this.activeTicket.id);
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
            this.framedPayloads.delete(this.activeTicket.id);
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
            this.framedPayloads.delete(ticket.id);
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
                this.framedPayloads.delete(ticket.id);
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

    private verifyConversationStability(
        ticket: DispatchTicket,
        turnContentForPayloadHash: string,
        currentModelId?: string,
        currentModelVendor?: string,
        currentServiceId?: string,
        currentConversationContext?: ConversationContext
    ): boolean {
        if (ticket.conversationId === undefined && ticket.payloadHash === undefined) {
            return true;
        }

        if (
            !currentConversationContext ||
            currentConversationContext.conversationId !== ticket.conversationId ||
            currentConversationContext.sessionGeneration !== ticket.sessionGeneration
        ) {
            ticket.state = 'INVALIDATED';
            this.framedPayloads.delete(ticket.id);
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Conversation Changed)',
                message:
                    'Conversation session was reset or changed after inspection. Authorization discarded.',
            };
            return false;
        }

        const expectedHash = computeConversationPayloadHash({
            conversationId: currentConversationContext.conversationId,
            sessionGeneration: currentConversationContext.sessionGeneration,
            serviceId: currentServiceId ?? ticket.targetService,
            modelId: currentModelId ?? ticket.modelId ?? '',
            modelVendor: currentModelVendor ?? ticket.modelVendor ?? '',
            messages: [
                ...currentConversationContext.priorMessages,
                { role: 'user', content: turnContentForPayloadHash },
            ],
        });

        if (expectedHash !== ticket.payloadHash) {
            ticket.state = 'INVALIDATED';
            this.framedPayloads.delete(ticket.id);
            this.currentBanner = {
                type: 'Block',
                title: 'Submission Cancelled (Stale Conversation)',
                message:
                    'Conversation history changed after inspection. Authorization discarded.',
            };
            return false;
        }

        return true;
    }

    private bindAuthorizedMessages(
        ticket: DispatchTicket,
        messages: OutboundChatMessage[]
    ): void {
        const frozenMessages = messages.map((m) =>
            Object.freeze({ role: m.role, content: m.content })
        );
        ticket.authorizedMessages = Object.freeze(frozenMessages) as unknown as OutboundChatMessage[];
        ticket.authorizedPayloadHash = computeConversationPayloadHash({
            conversationId: ticket.conversationId ?? '',
            sessionGeneration: ticket.sessionGeneration ?? 0,
            serviceId: ticket.targetService,
            modelId: ticket.modelId ?? '',
            modelVendor: ticket.modelVendor ?? '',
            messages: frozenMessages,
        });
    }

    private verifyAuthorizedPayloadIntegrity(ticket: DispatchTicket): boolean {
        if (!ticket.authorizedMessages || ticket.authorizedMessages.length === 0) {
            return false;
        }
        const lastMessage = ticket.authorizedMessages[ticket.authorizedMessages.length - 1];
        if (lastMessage.role !== 'user' || lastMessage.content !== ticket.authorizedContent) {
            return false;
        }
        if (ticket.authorizedPayloadHash !== undefined) {
            const actualHash = computeConversationPayloadHash({
                conversationId: ticket.conversationId ?? '',
                sessionGeneration: ticket.sessionGeneration ?? 0,
                serviceId: ticket.targetService,
                modelId: ticket.modelId ?? '',
                modelVendor: ticket.modelVendor ?? '',
                messages: ticket.authorizedMessages,
            });
            if (actualHash !== ticket.authorizedPayloadHash) {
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
        this.framedPayloads.delete(ticket.id);
        this.currentBanner = {
            type: 'Disconnected',
            title: 'Protection Unavailable (Fail Closed)',
            message: reason,
        };
    }
}
