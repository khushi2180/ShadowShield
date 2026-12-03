import * as crypto from 'crypto';
import { IPC_CONSTANTS } from '../ipc/framing';
import { InspectResponse } from '../ipc/protocol';
import {
    ConversationContext,
    ConversationMessage,
    ConversationRole,
    ConversationUiTurn,
    OutboundChatMessage
} from './types';

/**
 * Documented conservative in-memory limits for multi-turn conversations.
 * Bounds protect both Rust IPC framing (10 MiB max) and model context windows
 * while ensuring the current user prompt/code is never silently truncated.
 */
export const CONVERSATION_LIMITS = {
    MAX_CONVERSATION_MESSAGES: 40,
    MAX_CONVERSATION_BYTES: 256 * 1024,
    MAX_OUTBOUND_PAYLOAD_BYTES: 512 * 1024,
    MESSAGE_OVERHEAD_TOKENS: 4,
    REQUEST_OVERHEAD_TOKENS: 8
} as const;

export interface FramedTurnSpan {
    index: number;
    role: ConversationRole;
    prefix: string;
    suffix: string;
    contentStartByte: number;
    contentEndByte: number;
    rawContent: string;
}

export interface FramedConversationPayload {
    alphaToken: string;
    framedText: string;
    totalBytes: number;
    spans: FramedTurnSpan[];
}

export type RedactionMappingResult =
    | {
          ok: true;
          priorSanitizedMessages: string[];
          currentTurnContent: string;
      }
    | {
          ok: false;
          reason: string;
      };

export type PrepareContextResult =
    | {
          ok: true;
          context: ConversationContext;
          priorMessageIds: string[];
          outboundMessages: OutboundChatMessage[];
      }
    | {
          ok: false;
          reason: string;
          requiresNewChat?: boolean;
      };

export function composeUserTurnContent(promptText: string, selectedCode?: string): string {
    return selectedCode ? `${promptText}\n${selectedCode}` : promptText;
}

/**
 * Generates an unambiguous lowercase ASCII boundary token that cannot appear in
 * any message content and contains no digits, colons, dots, slashes, underscores,
 * or PEM headers so it can never trigger ShadowShield DLP detectors.
 */
export function generateNonCollidingAlphaToken(messages: readonly OutboundChatMessage[]): string {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz';
    for (let attempt = 0; attempt < 32; attempt++) {
        let token = '';
        for (let i = 0; i < 12; i++) {
            token += alphabet[crypto.randomInt(alphabet.length)];
        }
        const collision = messages.some((m) => m.content.includes(token));
        if (!collision) {
            return token;
        }
    }
    throw new Error('Unable to generate non-colliding conversation boundary token');
}

export function serializeFramedConversation(
    messages: readonly OutboundChatMessage[]
): FramedConversationPayload {
    const alphaToken = generateNonCollidingAlphaToken(messages);
    const spans: FramedTurnSpan[] = [];
    const chunks: string[] = [];
    let currentByteOffset = 0;

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const prefix = `[[SHADOWSHIELD_TURN_${i}_${msg.role}_${alphaToken}_START]]\n`;
        const suffix = `\n[[SHADOWSHIELD_TURN_${i}_${msg.role}_${alphaToken}_END]]\n`;

        const prefixBytes = Buffer.byteLength(prefix, 'utf8');
        const contentBytes = Buffer.byteLength(msg.content, 'utf8');
        const suffixBytes = Buffer.byteLength(suffix, 'utf8');

        const contentStartByte = currentByteOffset + prefixBytes;
        const contentEndByte = contentStartByte + contentBytes;

        spans.push({
            index: i,
            role: msg.role,
            prefix,
            suffix,
            contentStartByte,
            contentEndByte,
            rawContent: msg.content
        });

        chunks.push(prefix, msg.content, suffix);
        currentByteOffset = contentEndByte + suffixBytes;
    }

    return {
        alphaToken,
        framedText: chunks.join(''),
        totalBytes: currentByteOffset,
        spans
    };
}

function isUtf8CharBoundary(buf: Buffer, offset: number): boolean {
    if (offset < 0 || offset > buf.length) {
        return false;
    }
    if (offset === 0 || offset === buf.length) {
        return true;
    }
    // UTF-8 continuation bytes always match 10xxxxxx (0x80..0xBF)
    return (buf[offset] & 0xc0) !== 0x80;
}

function applyRustCompatibleRedaction(
    rawUtf8: string,
    localDetections: Array<{ startByte: number; endByte: number; kind: string }>
): { ok: true; text: string } | { ok: false; reason: string } {
    if (localDetections.length === 0) {
        return { ok: true, text: rawUtf8 };
    }

    const sorted = localDetections
        .filter((d) => d.startByte < d.endByte)
        .sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);

    if (sorted.length === 0) {
        return { ok: true, text: rawUtf8 };
    }

    let buf = Buffer.from(rawUtf8, 'utf8');
    for (const d of sorted) {
        if (!isUtf8CharBoundary(buf, d.startByte) || !isUtf8CharBoundary(buf, d.endByte)) {
            return {
                ok: false,
                reason: 'Redaction detection landed mid-UTF-8 character boundary; fail-closed.'
            };
        }
    }

    // Mirror crates/core/src/redaction.rs range merging semantics.
    const merged: Array<{ startByte: number; endByte: number; kind: string }> = [
        { ...sorted[0] }
    ];
    for (let i = 1; i < sorted.length; i++) {
        const next = sorted[i];
        const last = merged[merged.length - 1];
        if (next.startByte <= last.endByte) {
            last.endByte = Math.max(last.endByte, next.endByte);
            if (last.kind !== next.kind) {
                last.kind = 'SENSITIVE_DATA';
            }
        } else {
            merged.push({ ...next });
        }
    }

    for (let i = merged.length - 1; i >= 0; i--) {
        const range = merged[i];
        const replacement = Buffer.from(`[REDACTED:${range.kind.toUpperCase()}]`, 'utf8');
        buf = Buffer.concat([
            buf.subarray(0, range.startByte),
            replacement,
            buf.subarray(range.endByte)
        ]);
    }
    return { ok: true, text: buf.toString('utf8') };
}

function extractFramedMessagesFromSanitizedText(
    framed: FramedConversationPayload,
    sanitizedText: string
): string[] | null {
    const extracted: string[] = [];
    let cursor = 0;

    for (let i = 0; i < framed.spans.length; i++) {
        const span = framed.spans[i];
        if (!sanitizedText.startsWith(span.prefix, cursor)) {
            return null;
        }
        cursor += span.prefix.length;

        const endIdx = sanitizedText.indexOf(span.suffix, cursor);
        if (endIdx < 0) {
            return null;
        }

        const content = sanitizedText.slice(cursor, endIdx);
        if (content.includes(framed.alphaToken)) {
            return null;
        }

        extracted.push(content);
        cursor = endIdx + span.suffix.length;
    }

    if (cursor !== sanitizedText.length) {
        return null;
    }

    return extracted;
}

/**
 * Unambiguously maps a multi-turn Redact InspectResponse back onto each message.
 * Fail-closed if any detection spans across delimiter boundaries or if the
 * reconstructed framed payload does not exactly match sanitized_content.
 */
export function mapMultiTurnRedaction(
    framed: FramedConversationPayload,
    inspectResponse: InspectResponse
): RedactionMappingResult {
    if (typeof inspectResponse.sanitized_content !== 'string') {
        return {
            ok: false,
            reason: 'Multi-turn Redact response did not include sanitized content; fail-closed.'
        };
    }

    const sanitizedText = inspectResponse.sanitized_content;
    const detections = Array.isArray(inspectResponse.detections) ? inspectResponse.detections : [];

    if (detections.length === 0) {
        const extracted = extractFramedMessagesFromSanitizedText(framed, sanitizedText);
        if (!extracted || extracted.length !== framed.spans.length) {
            return {
                ok: false,
                reason: 'Multi-turn redaction boundaries could not be verified; fail-closed.'
            };
        }
        return {
            ok: true,
            priorSanitizedMessages: extracted.slice(0, -1),
            currentTurnContent: extracted[extracted.length - 1]
        };
    }

    const perSpanDetections: Array<Array<{ startByte: number; endByte: number; kind: string }>> =
        framed.spans.map(() => []);

    for (const det of detections) {
        if (!det.location) {
            return {
                ok: false,
                reason: 'Multi-turn detection missing byte location metadata; fail-closed.'
            };
        }
        const { start_byte: startByte, end_byte: endByte } = det.location;
        if (
            !Number.isInteger(startByte) ||
            !Number.isInteger(endByte) ||
            startByte < 0 ||
            endByte < startByte ||
            endByte > framed.totalBytes
        ) {
            return {
                ok: false,
                reason: 'Multi-turn detection contained out-of-range byte offsets; fail-closed.'
            };
        }

        const spanIndex = framed.spans.findIndex(
            (s) => startByte >= s.contentStartByte && endByte <= s.contentEndByte
        );
        if (spanIndex < 0) {
            return {
                ok: false,
                reason: 'Sensitive span crossed turn boundary or delimiter markers; fail-closed.'
            };
        }

        const span = framed.spans[spanIndex];
        perSpanDetections[spanIndex].push({
            startByte: startByte - span.contentStartByte,
            endByte: endByte - span.contentStartByte,
            kind: det.kind
        });
    }

    const sanitizedMessages: string[] = [];
    const reconstructedParts: string[] = [];
    for (let i = 0; i < framed.spans.length; i++) {
        const span = framed.spans[i];
        const redactedResult = applyRustCompatibleRedaction(
            span.rawContent,
            perSpanDetections[i]
        );
        if (!redactedResult.ok) {
            return redactedResult;
        }
        sanitizedMessages.push(redactedResult.text);
        reconstructedParts.push(span.prefix, redactedResult.text, span.suffix);
    }

    if (reconstructedParts.join('') !== sanitizedText) {
        return {
            ok: false,
            reason: 'Multi-turn redaction verification mismatch against agent sanitized output; fail-closed.'
        };
    }

    return {
        ok: true,
        priorSanitizedMessages: sanitizedMessages.slice(0, -1),
        currentTurnContent: sanitizedMessages[sanitizedMessages.length - 1]
    };
}

/**
 * Computes a deterministic SHA-256 authorization hash binding the full ordered
 * outbound payload, target model, provider, and conversation session identity.
 */
export function computeConversationPayloadHash(params: {
    conversationId: string;
    sessionGeneration: number;
    serviceId: string;
    modelId: string;
    modelVendor: string;
    messages: readonly OutboundChatMessage[];
}): string {
    const canonicalPayload = JSON.stringify({
        conversationId: params.conversationId,
        sessionGeneration: params.sessionGeneration,
        serviceId: params.serviceId,
        modelId: params.modelId,
        modelVendor: params.modelVendor,
        messages: params.messages.map((m) => ({
            role: m.role,
            content: m.content
        }))
    });
    return crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

/**
 * In-memory conversation manager isolated per PromptViewProvider instance.
 * Never persists prompts, responses, tokens, or history to disk, VS Code state,
 * or logs.
 */
export class ConversationSessionManager {
    private conversationId: string = crypto.randomUUID();
    private sessionGeneration: number = 1;
    private boundServiceId?: string;
    private boundModelId?: string;
    private boundModelVendor?: string;
    private messages: ConversationMessage[] = [];

    public getConversationId(): string {
        return this.conversationId;
    }

    public getSessionGeneration(): number {
        return this.sessionGeneration;
    }

    public getBoundModelId(): string | undefined {
        return this.boundModelId;
    }

    public hasHistory(): boolean {
        return this.messages.length > 0;
    }

    public getUiTurns(): ConversationUiTurn[] {
        return this.messages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            status: m.status,
            ...(m.wasRedacted !== undefined ? { wasRedacted: m.wasRedacted } : {}),
            ...(m.errorNote !== undefined ? { errorNote: m.errorNote } : {})
        }));
    }

    public getContextForExistingIds(
        priorMessageIds: readonly string[],
        maxModelInputBytes?: number
    ): ConversationContext | undefined {
        const priorMessages: OutboundChatMessage[] = [];
        for (const id of priorMessageIds) {
            const msg = this.messages.find(
                (m) =>
                    m.id === id &&
                    (m.status === 'authorized' || m.status === 'redacted' || m.status === 'complete')
            );
            if (!msg) {
                return undefined;
            }
            priorMessages.push({ role: msg.role, content: msg.content });
        }
        return {
            conversationId: this.conversationId,
            sessionGeneration: this.sessionGeneration,
            priorMessages,
            ...(maxModelInputBytes !== undefined ? { maxModelInputBytes } : {})
        };
    }

    public canUseModel(serviceId: string, modelId?: string): { ok: true } | { ok: false; reason: string } {
        if (!this.hasActiveContextHistory()) {
            return { ok: true };
        }
        if (this.boundServiceId && this.boundServiceId !== serviceId) {
            return {
                ok: false,
                reason: 'Provider cannot be switched mid-conversation. Start a New Chat to switch providers or models.'
            };
        }
        if (this.boundModelId && modelId && this.boundModelId !== modelId) {
            return {
                ok: false,
                reason: `Model changed from "${this.boundModelId}" to "${modelId}" while conversation history is active. Start a New Chat before switching models.`
            };
        }
        return { ok: true };
    }

    private fitsStaticLimits(
        candidatePrior: readonly ConversationMessage[],
        newUserTurnContent: string,
        effectiveOutboundLimit: number
    ): boolean {
        if (candidatePrior.length + 1 > CONVERSATION_LIMITS.MAX_CONVERSATION_MESSAGES) {
            return false;
        }
        const rawBytes =
            candidatePrior.reduce((sum, m) => sum + Buffer.byteLength(m.content, 'utf8'), 0) +
            Buffer.byteLength(newUserTurnContent, 'utf8');
        if (rawBytes > CONVERSATION_LIMITS.MAX_CONVERSATION_BYTES) {
            return false;
        }

        const outbound: OutboundChatMessage[] = [
            ...candidatePrior.map((m) => ({ role: m.role, content: m.content })),
            { role: 'user', content: newUserTurnContent }
        ];

        if (candidatePrior.length === 0) {
            return Buffer.byteLength(newUserTurnContent, 'utf8') <= effectiveOutboundLimit;
        }

        const framed = serializeFramedConversation(outbound);
        return framed.totalBytes <= effectiveOutboundLimit;
    }

    private evictOldestTurnSlice(candidatePrior: ConversationMessage[]): ConversationMessage[] {
        let next =
            candidatePrior.length >= 2 &&
            candidatePrior[0].role === 'user' &&
            candidatePrior[1].role === 'assistant'
                ? candidatePrior.slice(2)
                : candidatePrior.slice(1);
        while (next.length > 0 && next[0].role === 'assistant') {
            next = next.slice(1);
        }
        return next;
    }

    public prepareOutboundContext(params: {
        serviceId: string;
        modelId: string;
        newUserTurnContent: string;
        maxModelInputBytes?: number;
    }): PrepareContextResult {
        const modelCheck = this.canUseModel(params.serviceId, params.modelId);
        if (!modelCheck.ok) {
            return {
                ok: false,
                reason: modelCheck.reason,
                requiresNewChat: true
            };
        }

        const effectiveOutboundLimit = Math.min(
            CONVERSATION_LIMITS.MAX_OUTBOUND_PAYLOAD_BYTES,
            IPC_CONSTANTS.MAX_FRAME_LENGTH_BYTES - 4096,
            params.maxModelInputBytes && params.maxModelInputBytes > 0
                ? params.maxModelInputBytes
                : Number.POSITIVE_INFINITY
        );

        let trimmedPrior = this.messages.filter(
            (m) => m.status === 'authorized' || m.status === 'redacted' || m.status === 'complete'
        );

        // Evict oldest retained history (preferring oldest user+assistant pair) without
        // ever modifying or silently truncating the current user turn.
        while (
            trimmedPrior.length > 0 &&
            !this.fitsStaticLimits(trimmedPrior, params.newUserTurnContent, effectiveOutboundLimit)
        ) {
            trimmedPrior = this.evictOldestTurnSlice(trimmedPrior);
        }

        if (!this.fitsStaticLimits(trimmedPrior, params.newUserTurnContent, effectiveOutboundLimit)) {
            return {
                ok: false,
                reason: 'Current prompt exceeds ShadowShield maximum payload or model context limit; submission blocked (fail-closed).'
            };
        }

        const priorMessages: OutboundChatMessage[] = trimmedPrior.map((m) => ({
            role: m.role,
            content: m.content
        }));
        const priorMessageIds = trimmedPrior.map((m) => m.id);
        const outboundMessages: OutboundChatMessage[] = [
            ...priorMessages,
            { role: 'user', content: params.newUserTurnContent }
        ];

        return {
            ok: true,
            context: {
                conversationId: this.conversationId,
                sessionGeneration: this.sessionGeneration,
                priorMessages,
                ...(params.maxModelInputBytes !== undefined
                    ? { maxModelInputBytes: params.maxModelInputBytes }
                    : {})
            },
            priorMessageIds,
            outboundMessages
        };
    }

    /**
     * Model-aware outbound context admission that uses VS Code's supported
     * LanguageModelChat.countTokens() API whenever available, falling back cleanly
     * to conservative byte bounds only when countTokens() is absent on a test double.
     */
    public async prepareOutboundContextForModel(params: {
        serviceId: string;
        modelId: string;
        model: any;
        vscodeRef?: any;
        newUserTurnContent: string;
    }): Promise<PrepareContextResult> {
        const modelCheck = this.canUseModel(params.serviceId, params.modelId);
        if (!modelCheck.ok) {
            return {
                ok: false,
                reason: modelCheck.reason,
                requiresNewChat: true
            };
        }

        const maxInputTokens =
            typeof params.model?.maxInputTokens === 'number' && params.model.maxInputTokens > 0
                ? params.model.maxInputTokens
                : undefined;

        if (typeof params.model?.countTokens !== 'function') {
            return this.prepareOutboundContext({
                serviceId: params.serviceId,
                modelId: params.modelId,
                newUserTurnContent: params.newUserTurnContent,
                maxModelInputBytes: maxInputTokens ? maxInputTokens * 4 : undefined
            });
        }

        const effectiveOutboundLimit = Math.min(
            CONVERSATION_LIMITS.MAX_OUTBOUND_PAYLOAD_BYTES,
            IPC_CONSTANTS.MAX_FRAME_LENGTH_BYTES - 4096
        );

        let trimmedPrior = this.messages.filter(
            (m) => m.status === 'authorized' || m.status === 'redacted' || m.status === 'complete'
        );

        const tokenCache = new Map<string, number>();
        const countMessage = async (role: ConversationRole, content: string, key: string): Promise<number> => {
            const cached = tokenCache.get(key);
            if (cached !== undefined) {
                return cached;
            }
            const msgInput =
                role === 'assistant' && params.vscodeRef?.LanguageModelChatMessage?.Assistant
                    ? params.vscodeRef.LanguageModelChatMessage.Assistant(content)
                    : role === 'user' && params.vscodeRef?.LanguageModelChatMessage?.User
                    ? params.vscodeRef.LanguageModelChatMessage.User(content)
                    : content;

            const rawCount = await params.model.countTokens(msgInput);
            if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount < 0) {
                throw new Error('Language model countTokens returned invalid token count');
            }
            const withOverhead = rawCount + CONVERSATION_LIMITS.MESSAGE_OVERHEAD_TOKENS;
            tokenCache.set(key, withOverhead);
            return withOverhead;
        };

        const fitsModelAndByteLimits = async (
            candidatePrior: readonly ConversationMessage[]
        ): Promise<boolean> => {
            if (!this.fitsStaticLimits(candidatePrior, params.newUserTurnContent, effectiveOutboundLimit)) {
                return false;
            }
            let totalTokens = CONVERSATION_LIMITS.REQUEST_OVERHEAD_TOKENS;
            for (const msg of candidatePrior) {
                totalTokens += await countMessage(msg.role, msg.content, `id:${msg.id}:${msg.content.length}`);
            }
            totalTokens += await countMessage('user', params.newUserTurnContent, '__current_user_turn__');
            if (maxInputTokens !== undefined && totalTokens > maxInputTokens) {
                return false;
            }
            return true;
        };

        try {
            while (trimmedPrior.length > 0 && !(await fitsModelAndByteLimits(trimmedPrior))) {
                trimmedPrior = this.evictOldestTurnSlice(trimmedPrior);
            }

            if (!(await fitsModelAndByteLimits(trimmedPrior))) {
                return {
                    ok: false,
                    reason: 'Current prompt exceeds model token window or ShadowShield maximum payload limit; submission blocked (fail-closed).'
                };
            }
        } catch (err: any) {
            return {
                ok: false,
                reason: `Model token budget check failed (${err?.message || 'tokenizer error'}); submission blocked (fail-closed).`
            };
        }

        const priorMessages: OutboundChatMessage[] = trimmedPrior.map((m) => ({
            role: m.role,
            content: m.content
        }));
        const priorMessageIds = trimmedPrior.map((m) => m.id);
        const outboundMessages: OutboundChatMessage[] = [
            ...priorMessages,
            { role: 'user', content: params.newUserTurnContent }
        ];

        return {
            ok: true,
            context: {
                conversationId: this.conversationId,
                sessionGeneration: this.sessionGeneration,
                priorMessages,
                maxModelInputBytes: effectiveOutboundLimit
            },
            priorMessageIds,
            outboundMessages
        };
    }

    /**
     * Admits the authorized user turn once dispatch is validated & initiated.
     * Applies any sanitized prior-turn updates from a multi-turn Redact flow so
     * unredacted secrets are never retained in conversation history.
     */
    public admitAuthorizedUserTurn(params: {
        conversationId: string;
        sessionGeneration: number;
        serviceId: string;
        modelId: string;
        modelVendor: string;
        userContent: string;
        wasRedacted: boolean;
        priorMessageIds?: readonly string[];
        priorSanitizedMessages?: readonly string[];
    }): string | null {
        if (
            params.conversationId !== this.conversationId ||
            params.sessionGeneration !== this.sessionGeneration
        ) {
            return null;
        }

        this.boundServiceId = params.serviceId;
        this.boundModelId = params.modelId;
        this.boundModelVendor = params.modelVendor;

        if (
            params.priorMessageIds &&
            params.priorSanitizedMessages &&
            params.priorMessageIds.length === params.priorSanitizedMessages.length
        ) {
            const byId = new Map<string, string>();
            for (let i = 0; i < params.priorMessageIds.length; i++) {
                byId.set(params.priorMessageIds[i], params.priorSanitizedMessages[i]);
            }
            for (const msg of this.messages) {
                const updated = byId.get(msg.id);
                if (updated !== undefined && updated !== msg.content) {
                    msg.content = updated;
                    msg.wasRedacted = true;
                    msg.status = 'redacted';
                }
            }
        }

        const turnId = crypto.randomUUID();
        this.messages.push({
            id: turnId,
            role: 'user',
            content: params.userContent,
            createdAt: Date.now(),
            status: params.wasRedacted ? 'redacted' : 'authorized',
            ...(params.wasRedacted ? { wasRedacted: true } : {})
        });
        this.enforceStoredBounds();
        return turnId;
    }

    public markUserTurnFailed(params: {
        conversationId: string;
        sessionGeneration: number;
        turnId: string;
        errorNote: string;
    }): boolean {
        if (
            params.conversationId !== this.conversationId ||
            params.sessionGeneration !== this.sessionGeneration
        ) {
            return false;
        }
        const target = this.messages.find((m) => m.id === params.turnId);
        if (!target) {
            return false;
        }
        target.status = 'failed';
        target.errorNote = params.errorNote;
        return true;
    }

    public admitAssistantResponse(params: {
        conversationId: string;
        sessionGeneration: number;
        content: string;
    }): boolean {
        if (
            params.conversationId !== this.conversationId ||
            params.sessionGeneration !== this.sessionGeneration
        ) {
            return false;
        }

        this.messages.push({
            id: crypto.randomUUID(),
            role: 'assistant',
            content: params.content,
            createdAt: Date.now(),
            status: 'complete'
        });
        this.enforceStoredBounds();
        return true;
    }

    public clearOrNewChat(): void {
        this.messages = [];
        this.boundServiceId = undefined;
        this.boundModelId = undefined;
        this.boundModelVendor = undefined;
        this.conversationId = crypto.randomUUID();
        this.sessionGeneration += 1;
    }

    private hasActiveContextHistory(): boolean {
        return this.messages.some(
            (m) => m.status === 'authorized' || m.status === 'redacted' || m.status === 'complete'
        );
    }

    private enforceStoredBounds(): void {
        const computeStoredBytes = (): number =>
            this.messages.reduce((sum, m) => sum + Buffer.byteLength(m.content, 'utf8'), 0);

        while (
            this.messages.length > CONVERSATION_LIMITS.MAX_CONVERSATION_MESSAGES ||
            computeStoredBytes() > CONVERSATION_LIMITS.MAX_CONVERSATION_BYTES
        ) {
            if (this.messages.length <= 1) {
                break;
            }
            if (
                this.messages.length >= 2 &&
                this.messages[0].role === 'user' &&
                this.messages[1].role === 'assistant'
            ) {
                this.messages.splice(0, 2);
            } else {
                this.messages.splice(0, 1);
            }
        }
    }
}
