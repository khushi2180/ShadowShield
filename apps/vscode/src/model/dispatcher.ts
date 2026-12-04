import * as vscode from 'vscode';
import { computeConversationPayloadHash } from '../controller/conversation';
import { DispatchTicket, OutboundChatMessage } from '../controller/types';
import { ModelSelector } from './model-selector';

export interface DispatchStreamStats {
    fragmentCount: number;
    charCount: number;
}

export interface DispatchResult {
    success: boolean;
    destinationService: string;
    transmittedContent: string;
    transmittedMessages?: OutboundChatMessage[];
    output?: string;
    error?: string;
    streamStats?: DispatchStreamStats;
}

export interface ModelDispatchOptions {
    vscodeRef?: any;
    cancellationToken?: any;
}

/**
 * ControlledDispatcher ensures no prompt content is ever dispatched
 * to an external model or API unless backed by an AUTHORIZED ticket.
 *
 * Implements atomic state transition: AUTHORIZED -> DISPATCHING -> CONSUMED
 * Guarantees application-level single-use dispatch and fail-closed security.
 */
export class ControlledDispatcher {
    /**
     * Dispatches authorized prompt content to a verified LanguageModelChat from vscode.lm.
     *
     * Invariants:
     * 1. Ticket MUST be in AUTHORIZED state.
     * 2. Ticket MUST contain authorizedContent.
     * 3. Target model MUST be verified (vendor === 'copilot').
     * 4. Model ID MUST match ticket.modelId (prevents model mutation).
     * 5. Transitions atomically to DISPATCHING before calling sendRequest().
     * 6. Only authorizedContent is transmitted. Original raw content is NEVER transmitted after REDACT.
     * 7. Transitions to CONSUMED upon completion or error.
     * 8. Never retries ambiguous failures (prevents duplicate provider submissions).
     */
    public static async dispatchToModel(
        ticket: DispatchTicket,
        targetModel: any,
        options?: ModelDispatchOptions
    ): Promise<DispatchResult> {
        // Enforce the critical security invariant:
        // No direct AI/model submission path before ShadowShield authorization.
        if (ticket.state !== 'AUTHORIZED') {
            throw new Error(
                `Security violation: Attempted AI dispatch for ticket ${ticket.id} in unauthorized state "${ticket.state}"`
            );
        }

        if (!ticket.authorizedContent || ticket.authorizedContent.trim().length === 0) {
            ticket.state = 'INVALIDATED';
            throw new Error(
                `Security violation: Ticket ${ticket.id} is AUTHORIZED but contains no authorizedContent`
            );
        }

        // Enforce model identity invariants
        if (!targetModel) {
            ticket.state = 'INVALIDATED';
            throw new Error('Security violation: No target model provided for dispatch');
        }

        if (targetModel.vendor !== 'copilot') {
            ticket.state = 'INVALIDATED';
            throw new Error(
                `Security violation: Target model vendor "${targetModel.vendor}" is not approved (expected "copilot")`
            );
        }

        if (typeof targetModel.id !== 'string' || !targetModel.id.trim()) {
            ticket.state = 'INVALIDATED';
            throw new Error('Security violation: Target model is missing an exact model ID');
        }

        if (ModelSelector.isDynamicRoutingModel(targetModel)) {
            ticket.state = 'INVALIDATED';
            throw new Error(
                `Security violation: Dynamic routing model "${targetModel.id}" cannot be used for dispatch`
            );
        }

        if (ticket.modelVendor && targetModel.vendor !== ticket.modelVendor) {
            ticket.state = 'INVALIDATED';
            throw new Error(
                `Security violation: Target model vendor "${targetModel.vendor}" does not match authorized model vendor "${ticket.modelVendor}"`
            );
        }

        if (ticket.modelId && targetModel.id !== ticket.modelId) {
            ticket.state = 'INVALIDATED';
            throw new Error(
                `Security violation: Target model ID "${targetModel.id}" does not match authorized model ID "${ticket.modelId}"`
            );
        }

        const contentToSend = ticket.authorizedContent;
        const outboundMessages: OutboundChatMessage[] =
            ticket.authorizedMessages && ticket.authorizedMessages.length > 0
                ? ticket.authorizedMessages.map((m) => ({ role: m.role, content: m.content }))
                : [{ role: 'user', content: contentToSend }];

        for (const msg of outboundMessages) {
            if ((msg.role !== 'user' && msg.role !== 'assistant') || typeof msg.content !== 'string') {
                ticket.state = 'INVALIDATED';
                throw new Error('Security violation: Malformed outbound conversation message.');
            }
        }

        const lastOutbound = outboundMessages[outboundMessages.length - 1];
        if (lastOutbound.role !== 'user' || lastOutbound.content !== contentToSend) {
            ticket.state = 'INVALIDATED';
            throw new Error('Security violation: Outbound conversation final turn does not match authorized content.');
        }

        if (ticket.authorizedPayloadHash !== undefined) {
            const actualHash = computeConversationPayloadHash({
                conversationId: ticket.conversationId ?? '',
                sessionGeneration: ticket.sessionGeneration ?? 0,
                serviceId: ticket.targetService,
                modelId: ticket.modelId ?? '',
                modelVendor: ticket.modelVendor ?? '',
                messages: outboundMessages,
            });
            if (actualHash !== ticket.authorizedPayloadHash) {
                ticket.state = 'INVALIDATED';
                throw new Error('Security violation: Outbound conversation payload hash mismatch.');
            }
        }

        // Atomic transition to DISPATCHING (prevents concurrent or duplicate send)
        ticket.state = 'DISPATCHING';

        try {
            const vscodeRef =
                options?.vscodeRef || (typeof vscode !== 'undefined' ? vscode : null);

            if (options?.cancellationToken?.isCancellationRequested) {
                ticket.state = 'CONSUMED';
                return {
                    success: false,
                    destinationService: ticket.targetService,
                    transmittedContent: contentToSend,
                    transmittedMessages: outboundMessages,
                    error: 'Operation was cancelled before dispatch',
                };
            }

            const chatMessages = outboundMessages.map((msg) => {
                if (msg.role === 'assistant') {
                    if (vscodeRef?.LanguageModelChatMessage?.Assistant) {
                        return vscodeRef.LanguageModelChatMessage.Assistant(msg.content);
                    }
                    return { role: 2, content: msg.content };
                }
                if (vscodeRef?.LanguageModelChatMessage?.User) {
                    return vscodeRef.LanguageModelChatMessage.User(msg.content);
                }
                return { role: 1, content: msg.content };
            });

            const response = await targetModel.sendRequest(
                chatMessages,
                {},
                options?.cancellationToken
            );

            // Access response.text exactly once: in VS Code LanguageModelChatResponse,
            // `text` is a getter that constructs a new mapped async stream per property read.
            let outputText = '';
            let fragmentCount = 0;
            const textStream = response?.text;
            if (typeof textStream === 'string') {
                outputText = textStream;
                fragmentCount = textStream.length > 0 ? 1 : 0;
            } else if (textStream && typeof textStream[Symbol.asyncIterator] === 'function') {
                for await (const chunk of textStream) {
                    if (options?.cancellationToken?.isCancellationRequested) {
                        throw new Error('Operation was cancelled during streaming');
                    }
                    if (typeof chunk === 'string') {
                        outputText += chunk;
                        fragmentCount++;
                    }
                }
            }

            // Successfully dispatched and consumed (single-use lifecycle)
            ticket.state = 'CONSUMED';

            return {
                success: true,
                destinationService: ticket.targetService,
                transmittedContent: contentToSend,
                transmittedMessages: outboundMessages,
                output: outputText,
                streamStats: {
                    fragmentCount,
                    charCount: outputText.length,
                },
            };
        } catch (err: any) {
            // Immediately transition to CONSUMED so ticket cannot be retried or replayed
            ticket.state = 'CONSUMED';

            return {
                success: false,
                destinationService: ticket.targetService,
                transmittedContent: contentToSend,
                transmittedMessages: outboundMessages,
                error: err?.message || 'Language model request failed',
            };
        }
    }

    /**
     * Generic/mock dispatch for deterministic unit tests.
     */
    public static async dispatch(
        ticket: DispatchTicket,
        destinationSender?: (content: string) => Promise<string>
    ): Promise<DispatchResult> {
        if (ticket.state !== 'AUTHORIZED') {
            throw new Error(
                `Security violation: Attempted AI dispatch for ticket ${ticket.id} in unauthorized state "${ticket.state}"`
            );
        }

        if (!ticket.authorizedContent) {
            ticket.state = 'INVALIDATED';
            throw new Error(
                `Security violation: Ticket ${ticket.id} is AUTHORIZED but contains no authorizedContent`
            );
        }

        // Atomic transition to DISPATCHING
        ticket.state = 'DISPATCHING';

        const contentToSend = ticket.authorizedContent;

        try {
            let output: string | undefined;
            if (destinationSender) {
                output = await destinationSender(contentToSend);
            }

            ticket.state = 'CONSUMED';

            return {
                success: true,
                destinationService: ticket.targetService,
                transmittedContent: contentToSend,
                output,
            };
        } catch (err: any) {
            ticket.state = 'CONSUMED';
            return {
                success: false,
                destinationService: ticket.targetService,
                transmittedContent: contentToSend,
                error: err?.message || 'Dispatch failed',
            };
        }
    }
}
