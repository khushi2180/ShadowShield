import * as crypto from 'crypto';
import {
    BannerState,
    ConversationUiTurn,
    WebviewModelOption,
    WebviewState
} from '../controller/types';
import {
    escapeHtml,
    hasMarkdownSyntax,
    renderSafeMarkdown
} from './markdown';

/**
 * Generates secure, theme-aware, CSP-compliant HTML for the ShadowShield
 * conversational coding interface.
 */
export function getWebviewHtml(state: WebviewState): string {
    const nonce = crypto.randomBytes(16).toString('base64');

    const availableModels: WebviewModelOption[] = Array.isArray(state.availableModels)
        ? state.availableModels
        : [];
    const selectableModels = availableModels.filter((m) => m.selectable);
    const hasSelectedValidModel = Boolean(
        state.selectedModelId && selectableModels.some((m) => m.id === state.selectedModelId)
    );
    const isModelsReady =
        state.modelDiscoveryStatus === 'ready' && selectableModels.length > 0;

    const operationPhase =
        state.operationPhase ?? (state.isInspecting ? 'inspecting' : 'idle');
    const isBusyOperation =
        state.isInspecting ||
        operationPhase === 'inspecting' ||
        operationPhase === 'dispatching';

    const isSubmitDisabled =
        isBusyOperation || !isModelsReady || !hasSelectedValidModel;

    const conversationMessages: ConversationUiTurn[] = Array.isArray(state.conversationMessages)
        ? state.conversationMessages
        : [];
    const hasActiveHistory = conversationMessages.some(
        (m) => m.status === 'authorized' || m.status === 'redacted' || m.status === 'complete'
    );

    const formatModelLabel = (m: WebviewModelOption): string => {
        const displayName = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.name || m.id;
        return m.selectable
            ? displayName
            : `${displayName} [Blocked: ${m.disabledReason || 'dynamic routing'}]`;
    };

    const renderModelOptions = (): string => {
        if (state.modelDiscoveryStatus === 'loading') {
            return '<option value="" selected disabled>Discovering Copilot models...</option>';
        }
        if (state.modelDiscoveryStatus === 'error') {
            return '<option value="" selected disabled>Model discovery unavailable</option>';
        }
        if (availableModels.length === 0 || selectableModels.length === 0) {
            if (availableModels.length > 0) {
                const blockedOptions = availableModels
                    .map(
                        (m) =>
                            `<option value="${escapeHtml(m.id)}" disabled>${escapeHtml(
                                formatModelLabel(m)
                            )}</option>`
                    )
                    .join('');
                return `<option value="" selected disabled>No eligible Copilot models available</option>${blockedOptions}`;
            }
            return '<option value="" selected disabled>No Copilot models available</option>';
        }

        const placeholder = !hasSelectedValidModel
            ? '<option value="" selected disabled>-- Select a model --</option>'
            : '';
        const options = availableModels
            .map((m) => {
                const selectedAttr =
                    m.selectable && m.id === state.selectedModelId ? ' selected' : '';
                const disabledAttr = !m.selectable ? ' disabled' : '';
                return `<option value="${escapeHtml(m.id)}"${selectedAttr}${disabledAttr}>${escapeHtml(
                    formatModelLabel(m)
                )}</option>`;
            })
            .join('');
        return placeholder + options;
    };

    const renderModelHint = (): string => {
        if (state.modelDiscoveryStatus === 'error') {
            return `<div class="model-status model-status-error" id="model-status" role="status">${escapeHtml(
                state.modelDiscoveryError ||
                    'Failed to discover language models. Submission is disabled.'
            )}</div>`;
        }
        if (
            state.modelDiscoveryStatus === 'empty' ||
            (state.modelDiscoveryStatus === 'ready' && selectableModels.length === 0)
        ) {
            return `<div class="model-status model-status-error" id="model-status" role="status">${escapeHtml(
                state.modelDiscoveryError ||
                    'No eligible GitHub Copilot models available. Submission is disabled.'
            )}</div>`;
        }
        if (isModelsReady && !hasSelectedValidModel) {
            return '<div class="model-status model-status-warn" id="model-status" role="status">Select an exact Copilot model to bind authorization before sending.</div>';
        }
        if (state.modelDiscoveryStatus === 'loading') {
            return '<div class="model-status" id="model-status" role="status">Discovering available Copilot models...</div>';
        }
        if (hasActiveHistory && state.selectedModelId) {
            return `<div class="model-status" id="model-status">Context bound to <strong>${escapeHtml(
                state.selectedModelId
            )}</strong>. Start New Chat to switch models.</div>`;
        }
        return '';
    };

    const renderAgentStatusBadge = (): string => {
        if (state.agentConnected === true) {
            return `<span class="agent-badge agent-online" id="agent-status" role="status" title="Local ShadowShield inspection agent connected"><span class="status-dot"></span><span>Agent Connected</span></span>`;
        }
        if (state.agentConnected === false) {
            return `<span class="agent-badge agent-offline" id="agent-status" role="status" title="ShadowShield agent disconnected (Fail Closed)"><span class="status-dot"></span><span>Disconnected</span></span>`;
        }
        return `<span class="agent-badge agent-unknown" id="agent-status" role="status" title="Inspection readiness checked on submit"><span class="status-dot"></span><span>Standby</span></span>`;
    };

    const renderAssistantBody = (content: string): string => {
        if (hasMarkdownSyntax(content)) {
            return renderSafeMarkdown(content);
        }
        return `<pre class="response-body">${escapeHtml(content)}</pre>`;
    };

    const lastTurn =
        conversationMessages.length > 0
            ? conversationMessages[conversationMessages.length - 1]
            : undefined;
    const isLatestAssistantSyncedWithLastResponse = Boolean(
        lastTurn &&
            lastTurn.role === 'assistant' &&
            typeof state.lastResponse === 'string' &&
            state.lastResponse === lastTurn.content
    );
    const latestAssistantIndex = (() => {
        for (let i = conversationMessages.length - 1; i >= 0; i--) {
            if (conversationMessages[i].role === 'assistant') {
                return i;
            }
        }
        return -1;
    })();

    const renderConversationHistory = (): string => {
        if (conversationMessages.length === 0) {
            return `<div class="conversation-history" id="conversation-history" role="log" aria-label="Conversation messages">
                <div class="conversation-empty">
                    <svg class="empty-shield" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2 4 5.5v6c0 5.1 3.4 9.7 8 11 4.6-1.3 8-5.9 8-11v-6L12 2zm0 2.2 6 2.6v4.7c0 4.1-2.6 7.8-6 9-3.4-1.2-6-4.9-6-9V6.8l6-2.6z"/></svg>
                    <div class="empty-title">ShadowShield Protected Assistant</div>
                    <div class="empty-subtitle">Every prompt and multi-turn conversation is evaluated by the local ShadowShield DLP agent before leaving your IDE.</div>
                </div>
            </div>`;
        }

        const turnsHtml = conversationMessages
            .map((turn, idx) => {
                const isAssistant = turn.role === 'assistant';
                const roleClass = isAssistant ? 'message-assistant' : 'message-user';
                const failedClass = turn.status === 'failed' ? ' message-failed' : '';
                const roleLabel = isAssistant ? 'Assistant' : 'You';
                const regionAttr =
                    isLatestAssistantSyncedWithLastResponse && idx === latestAssistantIndex
                        ? ' id="response-region"'
                        : '';
                const badgeHtml =
                    turn.status === 'failed'
                        ? '<span class="message-badge message-badge-failed">Failed · Excluded</span>'
                        : turn.wasRedacted
                        ? '<span class="message-badge message-badge-redacted">Redacted</span>'
                        : '';
                const copyBtnHtml = isAssistant
                    ? `<button type="button" class="btn-icon-text btn-copy-response" data-turn-id="${escapeHtml(
                          turn.id
                      )}" aria-label="Copy response">Copy Response</button>`
                    : '';
                const bodyHtml = isAssistant
                    ? renderAssistantBody(turn.content)
                    : `<div class="user-message-body">${escapeHtml(turn.content)}</div>`;
                const errorHtml = turn.errorNote
                    ? `<div class="message-error" role="alert">${escapeHtml(turn.errorNote)}</div>`
                    : '';

                return `<article class="message-card ${roleClass}${failedClass}"${regionAttr} data-turn-id="${escapeHtml(
                    turn.id
                )}" aria-label="${roleLabel} message">
            <div class="message-meta">
                <div class="message-meta-left">
                    <span class="role-label">${roleLabel}</span>
                    ${badgeHtml}
                </div>
                <div class="message-meta-actions">${copyBtnHtml}</div>
            </div>
            ${bodyHtml}
            ${errorHtml}
        </article>`;
            })
            .join('');

        return `<div class="conversation-history" id="conversation-history" role="log" aria-label="Conversation messages">${turnsHtml}</div>`;
    };

    const renderOperationProgress = (): string => {
        if (!isBusyOperation) {
            return '';
        }
        const label =
            operationPhase === 'dispatching'
                ? 'Waiting for model response...'
                : 'Inspecting context with ShadowShield...';
        return `<div class="operation-progress" id="operation-status" role="status" aria-live="polite">
            <span class="spinner" aria-hidden="true"></span>
            <span>${escapeHtml(label)}</span>
        </div>`;
    };

    const selectionCharCount = state.selectedCode ? state.selectedCode.length : 0;
    const selectionHtml = state.selectedCode
        ? `<div class="selection-card" aria-label="Included editor selection">
            <div class="selection-header">
                <span class="selection-title">
                    <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M5.854 4.854a.5.5 0 1 0-.708-.708l-3.5 3.5a.5.5 0 0 0 0 .708l3.5 3.5a.5.5 0 0 0 .708-.708L2.707 8l3.147-3.146zm4.292 0a.5.5 0 0 1 .708-.708l3.5 3.5a.5.5 0 0 1 0 .708l-3.5 3.5a.5.5 0 0 1-.708-.708L13.293 8l-3.147-3.146z"/></svg>
                    <span>Selected: ${escapeHtml(state.activeFile || 'Editor Code')} (${escapeHtml(
              state.languageId || 'text'
          )}) · ${selectionCharCount} chars</span>
                </span>
                <button type="button" class="btn-secondary btn-xs" id="btn-clear-selection" aria-label="Remove selected code">Remove</button>
            </div>
            <pre class="selection-preview">${escapeHtml(state.selectedCode)}</pre>
        </div>`
        : `<div class="selection-bar">
            <button type="button" class="btn-secondary btn-xs" id="btn-capture-selection" aria-label="Include active editor selection" ${
                isBusyOperation ? 'disabled' : ''
            }>
                <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 2a.5.5 0 0 1 .5.5v5h5a.5.5 0 0 1 0 1h-5v5a.5.5 0 0 1-1 0v-5h-5a.5.5 0 0 1 0-1h5v-5A.5.5 0 0 1 8 2z"/></svg>
                <span>Include Active Editor Selection</span>
            </button>
        </div>`;

    const renderBanner = (banner: BannerState): string => {
        if (banner.type === 'None') return '';

        let themeClass = '';
        let buttonsHtml = '';
        let roleAttr = 'role="alert"';

        switch (banner.type) {
            case 'Allow':
                themeClass = 'banner-allow banner-subtle';
                roleAttr = 'role="status"';
                buttonsHtml = `
                    <button type="button" class="btn-icon-text" id="btn-allow-dismiss" aria-label="Dismiss status notice">Dismiss</button>`;
                return `<div class="shield-banner ${themeClass}" ${roleAttr}>
                    <div class="banner-subtle-row">
                        <span class="banner-subtle-main">
                            <svg class="shield-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>
                            <span class="banner-title">${escapeHtml(banner.title)}</span>
                            <span class="banner-subtle-sep">·</span>
                            <span class="banner-subtle-msg">${escapeHtml(banner.message)}</span>
                        </span>
                        ${buttonsHtml}
                    </div>
                </div>`;
            case 'Coach':
                themeClass = 'banner-coach';
                buttonsHtml = `
                    <div class="banner-actions">
                        <button type="button" class="btn-secondary btn-sm" id="btn-coach-cancel">Cancel</button>
                        <button type="button" class="btn-primary btn-sm" id="btn-coach-proceed">Proceed</button>
                    </div>`;
                break;
            case 'Redact':
                themeClass = 'banner-redact';
                buttonsHtml = `
                    <div class="banner-actions">
                        <button type="button" class="btn-secondary btn-sm" id="btn-redact-cancel">Cancel</button>
                        <button type="button" class="btn-primary btn-sm" id="btn-redact-proceed">Proceed with Redaction</button>
                    </div>`;
                break;
            case 'Block':
                themeClass = 'banner-block';
                buttonsHtml = `
                    <div class="banner-actions">
                        <button type="button" class="btn-secondary btn-sm" id="btn-block-dismiss">Dismiss</button>
                    </div>`;
                break;
            case 'Disconnected':
                themeClass = 'banner-disconnected';
                buttonsHtml = `
                    <div class="banner-actions">
                        <button type="button" class="btn-secondary btn-sm" id="btn-block-dismiss">Dismiss</button>
                    </div>`;
                break;
        }

        return `
        <div class="shield-banner ${themeClass}" ${roleAttr}>
            <div class="banner-header">
                <svg class="shield-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                <span class="banner-title">${escapeHtml(banner.title)}</span>
            </div>
            <div class="banner-message">${escapeHtml(banner.message)}</div>
            ${
                banner.type === 'Redact'
                    ? `<div class="redact-preview"><div class="redact-preview-label">Sanitized Preview (sent only if you proceed)</div><pre>${escapeHtml(
                          banner.sanitizedContent
                      )}</pre></div>`
                    : ''
            }
            ${buttonsHtml}
        </div>`;
    };

    const fallbackResponseHtml =
        !isLatestAssistantSyncedWithLastResponse && state.lastResponse
            ? `<div class="response-card" id="response-region">
        <div class="message-meta">
            <span class="role-label">Model Response</span>
            <button type="button" class="btn-icon-text btn-copy-response" aria-label="Copy response">Copy Response</button>
        </div>
        ${renderAssistantBody(state.lastResponse)}
    </div>`
            : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'none';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>ShadowShield Protected Chat</title>
    <style>
        :root {
            --ss-bg: var(--vscode-sideBar-background, #1e1e1e);
            --ss-fg: var(--vscode-sideBar-foreground, var(--vscode-foreground, #cccccc));
            --ss-muted: var(--vscode-descriptionForeground, #8b949e);
            --ss-surface: var(--vscode-editor-background, #252526);
            --ss-input-bg: var(--vscode-input-background, #252526);
            --ss-input-fg: var(--vscode-input-foreground, #cccccc);
            --ss-input-border: var(--vscode-input-border, var(--vscode-panel-border, #3c3c3c));
            --ss-border: var(--vscode-panel-border, var(--vscode-contrastBorder, rgba(128, 128, 128, 0.25)));
            --ss-focus: var(--vscode-focusBorder, #007acc);
            --ss-btn-bg: var(--vscode-button-background, #0e639c);
            --ss-btn-fg: var(--vscode-button-foreground, #ffffff);
            --ss-btn-hover: var(--vscode-button-hoverBackground, #1177bb);
            --ss-btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.18));
            --ss-btn-sec-fg: var(--vscode-button-secondaryForeground, var(--ss-fg));
            --ss-btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.28));
            --ss-link: var(--vscode-textLink-foreground, #3794ff);
            --ss-code-bg: var(--vscode-textCodeBlock-background, rgba(127, 127, 127, 0.14));
            --ss-info: var(--vscode-editorInfo-foreground, #3794ff);
            --ss-warn: var(--vscode-editorWarning-foreground, #cca700);
            --ss-error: var(--vscode-editorError-foreground, #f14c4c);
            --ss-ok: var(--vscode-charts-green, #3fb950);
            --ss-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.12));
        }

        * {
            box-sizing: border-box;
        }

        html, body {
            margin: 0;
            padding: 0;
            height: 100%;
            width: 100%;
            overflow: hidden;
            background-color: var(--ss-bg);
            color: var(--ss-fg);
            font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
            font-size: var(--vscode-font-size, 13px);
        }

        .app-shell {
            display: flex;
            flex-direction: column;
            height: 100vh;
            width: 100%;
            min-width: 0;
        }

        button:focus-visible,
        select:focus-visible,
        textarea:focus-visible,
        a:focus-visible {
            outline: 2px solid var(--ss-focus);
            outline-offset: 1px;
        }

        .header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 6px;
            padding: 8px 10px;
            border-bottom: 1px solid var(--ss-border);
            background: var(--ss-surface);
            flex-shrink: 0;
        }

        .brand-cluster {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
        }

        .brand {
            display: flex;
            align-items: center;
            gap: 5px;
            font-weight: 600;
            font-size: 12px;
            letter-spacing: 0.01em;
            white-space: nowrap;
        }

        .shield-icon {
            width: 14px;
            height: 14px;
            flex-shrink: 0;
            color: var(--ss-info);
        }

        .agent-badge {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-size: 10px;
            padding: 2px 6px;
            border-radius: 999px;
            border: 1px solid var(--ss-border);
            background: var(--ss-code-bg);
            color: var(--ss-muted);
            white-space: nowrap;
        }

        .status-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: var(--ss-muted);
            flex-shrink: 0;
        }

        .agent-online {
            color: var(--ss-ok);
            border-color: var(--ss-ok);
        }
        .agent-online .status-dot {
            background: var(--ss-ok);
        }

        .agent-offline {
            color: var(--ss-error);
            border-color: var(--ss-error);
        }
        .agent-offline .status-dot {
            background: var(--ss-error);
        }

        .header-actions {
            display: flex;
            align-items: center;
            gap: 4px;
        }

        .toolbar-controls {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 7px 10px;
            border-bottom: 1px solid var(--ss-border);
            flex-shrink: 0;
        }

        .selector-grid {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            align-items: center;
        }

        .selector-item {
            display: flex;
            align-items: center;
            gap: 4px;
            flex: 1 1 115px;
            min-width: 0;
        }

        .selector-label {
            font-size: 10px;
            color: var(--ss-muted);
            text-transform: uppercase;
            letter-spacing: 0.04em;
            white-space: nowrap;
        }

        .service-select {
            flex: 1;
            min-width: 0;
            width: 100%;
            background-color: var(--ss-input-bg);
            color: var(--ss-input-fg);
            border: 1px solid var(--ss-input-border);
            border-radius: 4px;
            padding: 3px 6px;
            font-size: 11px;
        }

        .model-status {
            font-size: 11px;
            line-height: 1.3;
            color: var(--ss-muted);
            word-break: break-word;
        }

        .model-status-warn {
            color: var(--ss-warn);
        }

        .model-status-error {
            color: var(--ss-error);
        }

        .chat-viewport {
            flex: 1 1 auto;
            min-height: 0;
            display: flex;
            flex-direction: column;
            overflow: hidden;
        }

        .conversation-history {
            flex: 1 1 auto;
            overflow-y: auto;
            overflow-x: hidden;
            padding: 10px;
            display: flex;
            flex-direction: column;
            gap: 10px;
        }

        .conversation-empty {
            margin: auto 0;
            padding: 18px 12px;
            text-align: center;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 8px;
            color: var(--ss-muted);
        }

        .empty-shield {
            width: 28px;
            height: 28px;
            color: var(--ss-info);
            opacity: 0.85;
        }

        .empty-title {
            font-size: 13px;
            font-weight: 600;
            color: var(--ss-fg);
        }

        .empty-subtitle {
            font-size: 11px;
            line-height: 1.45;
            max-width: 280px;
        }

        .message-card,
        .response-card {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 9px 10px;
            border-radius: 6px;
            border: 1px solid var(--ss-border);
            background: var(--ss-surface);
            min-width: 0;
        }

        .message-user {
            border-left: 3px solid var(--ss-info);
            background: var(--ss-hover);
        }

        .message-assistant {
            border-left: 3px solid var(--ss-ok);
        }

        .message-failed {
            border-left: 3px solid var(--ss-error);
        }

        .message-meta {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            flex-wrap: wrap;
        }

        .message-meta-left {
            display: flex;
            align-items: center;
            gap: 6px;
        }

        .role-label {
            font-size: 10px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.05em;
            color: var(--ss-muted);
        }

        .message-badge {
            font-size: 10px;
            padding: 1px 5px;
            border-radius: 3px;
            border: 1px solid var(--ss-border);
            font-weight: 600;
        }

        .message-badge-redacted {
            color: var(--ss-warn);
            border-color: var(--ss-warn);
        }

        .message-badge-failed {
            color: var(--ss-error);
            border-color: var(--ss-error);
        }

        .user-message-body,
        .response-body {
            margin: 0;
            font-size: 12.5px;
            line-height: 1.5;
            white-space: pre-wrap;
            word-break: break-word;
            font-family: inherit;
        }

        .message-error {
            font-size: 11px;
            color: var(--ss-error);
        }

        /* Markdown Typography */
        .markdown-body {
            font-size: 12.5px;
            line-height: 1.5;
            word-break: break-word;
            min-width: 0;
        }

        .markdown-body > :first-child {
            margin-top: 0;
        }

        .markdown-body > :last-child {
            margin-bottom: 0;
        }

        .md-p {
            margin: 0 0 8px 0;
        }

        .md-h {
            margin: 10px 0 6px 0;
            font-weight: 600;
            line-height: 1.3;
        }
        .md-h1 { font-size: 15px; }
        .md-h2 { font-size: 14px; }
        .md-h3 { font-size: 13px; }
        .md-h4, .md-h5, .md-h6 { font-size: 12.5px; }

        .md-list {
            margin: 4px 0 8px 0;
            padding-left: 18px;
        }
        .md-list li {
            margin-bottom: 3px;
        }

        .md-quote {
            margin: 6px 0;
            padding: 4px 8px;
            border-left: 3px solid var(--ss-border);
            color: var(--ss-muted);
        }

        .md-hr {
            border: 0;
            border-top: 1px solid var(--ss-border);
            margin: 8px 0;
        }

        .md-inline-code {
            font-family: var(--vscode-editor-font-family, Menlo, Monaco, Consolas, monospace);
            font-size: 11.5px;
            padding: 1px 4px;
            border-radius: 3px;
            background: var(--ss-code-bg);
            border: 1px solid var(--ss-border);
        }

        .md-link {
            color: var(--ss-link);
            text-decoration: underline;
        }

        .md-unsafe-link,
        .md-blocked-img {
            color: var(--ss-muted);
            font-style: italic;
            font-size: 11px;
        }

        .md-table-wrap {
            overflow-x: auto;
            margin: 6px 0;
        }

        .md-table {
            border-collapse: collapse;
            width: 100%;
            font-size: 11.5px;
        }

        .md-table th,
        .md-table td {
            border: 1px solid var(--ss-border);
            padding: 4px 6px;
            text-align: left;
        }

        .md-table th {
            background: var(--ss-code-bg);
            font-weight: 600;
        }

        .code-block {
            margin: 8px 0;
            border: 1px solid var(--ss-border);
            border-radius: 5px;
            background: var(--ss-code-bg);
            overflow: hidden;
        }

        .code-block-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 4px 8px;
            border-bottom: 1px solid var(--ss-border);
            background: var(--ss-surface);
        }

        .code-lang {
            font-size: 10px;
            font-family: var(--vscode-editor-font-family, Menlo, Monaco, monospace);
            text-transform: lowercase;
            color: var(--ss-muted);
        }

        .code-block-pre {
            margin: 0;
            padding: 8px;
            overflow-x: auto;
            font-family: var(--vscode-editor-font-family, Menlo, Monaco, Consolas, monospace);
            font-size: 11.5px;
            line-height: 1.45;
        }

        .tok-kw {
            color: var(--vscode-symbolIcon-keywordForeground, var(--ss-info));
            font-weight: 600;
        }
        .tok-str {
            color: var(--vscode-debugTokenExpression-string, var(--ss-ok));
        }
        .tok-cmt {
            color: var(--ss-muted);
            font-style: italic;
        }
        .tok-num {
            color: var(--vscode-debugTokenExpression-number, var(--ss-warn));
        }

        .operation-progress {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 10px;
            font-size: 11.5px;
            color: var(--ss-muted);
            border-top: 1px solid var(--ss-border);
            background: var(--ss-surface);
            flex-shrink: 0;
        }

        .spinner {
            width: 12px;
            height: 12px;
            border-radius: 50%;
            border: 2px solid var(--ss-border);
            border-top-color: var(--ss-info);
            animation: ss-spin 0.8s linear infinite;
            flex-shrink: 0;
        }

        @keyframes ss-spin {
            to { transform: rotate(360deg); }
        }

        @media (prefers-reduced-motion: reduce) {
            .spinner {
                animation: none;
                border-top-color: var(--ss-border);
                background: var(--ss-info);
            }
        }

        #banner-region {
            flex-shrink: 0;
            padding: 0 10px;
        }

        #banner-region:empty {
            display: none;
        }

        .shield-banner {
            margin-top: 6px;
            border-radius: 5px;
            padding: 9px 10px;
            display: flex;
            flex-direction: column;
            gap: 6px;
            border: 1px solid var(--ss-border);
            background: var(--ss-surface);
        }

        .banner-subtle {
            padding: 5px 8px;
            border-left: 3px solid var(--ss-ok);
        }

        .banner-subtle-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }

        .banner-subtle-main {
            display: flex;
            align-items: center;
            gap: 5px;
            font-size: 11px;
            min-width: 0;
            flex-wrap: wrap;
        }

        .banner-subtle-main .shield-icon {
            color: var(--ss-ok);
        }

        .banner-subtle-sep {
            color: var(--ss-muted);
        }

        .banner-subtle-msg {
            color: var(--ss-muted);
        }

        .banner-header {
            display: flex;
            align-items: center;
            gap: 6px;
            font-weight: 600;
            font-size: 12px;
        }

        .banner-message {
            font-size: 11.5px;
            line-height: 1.4;
        }

        .banner-coach {
            border-left: 3px solid var(--ss-warn);
        }
        .banner-coach .banner-title,
        .banner-coach .shield-icon {
            color: var(--ss-warn);
        }

        .banner-redact {
            border-left: 3px solid var(--ss-info);
        }
        .banner-redact .banner-title,
        .banner-redact .shield-icon {
            color: var(--ss-info);
        }

        .banner-block,
        .banner-disconnected {
            border-left: 3px solid var(--ss-error);
        }
        .banner-block .banner-title,
        .banner-block .shield-icon,
        .banner-disconnected .banner-title,
        .banner-disconnected .shield-icon {
            color: var(--ss-error);
        }

        .redact-preview {
            background: var(--ss-code-bg);
            border: 1px solid var(--ss-border);
            border-radius: 4px;
            padding: 6px;
            font-size: 11px;
            max-height: 96px;
            overflow-y: auto;
        }

        .redact-preview-label {
            font-size: 10px;
            color: var(--ss-muted);
            margin-bottom: 3px;
        }

        .redact-preview pre {
            margin: 0;
            white-space: pre-wrap;
            word-break: break-word;
            font-family: var(--vscode-editor-font-family, monospace);
        }

        .banner-actions {
            display: flex;
            justify-content: flex-end;
            gap: 6px;
            flex-wrap: wrap;
        }

        .composer-dock {
            flex-shrink: 0;
            border-top: 1px solid var(--ss-border);
            padding: 8px 10px 10px 10px;
            background: var(--ss-bg);
            display: flex;
            flex-direction: column;
            gap: 6px;
        }

        .selection-bar {
            display: flex;
            align-items: center;
        }

        .selection-card {
            background: var(--ss-surface);
            border: 1px solid var(--ss-border);
            border-radius: 4px;
            padding: 6px 8px;
            font-size: 11px;
        }

        .selection-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
        }

        .selection-title {
            display: flex;
            align-items: center;
            gap: 4px;
            font-weight: 500;
            color: var(--ss-info);
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .selection-preview {
            margin: 5px 0 0 0;
            padding: 5px;
            background: var(--ss-code-bg);
            border-radius: 3px;
            max-height: 70px;
            overflow-y: auto;
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 11px;
            white-space: pre-wrap;
            word-break: break-word;
        }

        textarea {
            width: 100%;
            min-height: 54px;
            max-height: 180px;
            resize: vertical;
            background-color: var(--ss-input-bg);
            color: var(--ss-input-fg);
            border: 1px solid var(--ss-input-border);
            border-radius: 5px;
            padding: 7px 9px;
            font-family: inherit;
            font-size: 12.5px;
            line-height: 1.4;
        }

        .composer-footer {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            flex-wrap: wrap;
        }

        .composer-hint {
            font-size: 10px;
            color: var(--ss-muted);
        }

        .controls {
            display: flex;
            align-items: center;
            gap: 6px;
            margin-left: auto;
        }

        button {
            cursor: pointer;
            border-radius: 4px;
            font-size: 11.5px;
            font-weight: 500;
            padding: 5px 10px;
            border: 1px solid transparent;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            font-family: inherit;
        }

        button:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }

        .btn-primary {
            background-color: var(--ss-btn-bg);
            color: var(--ss-btn-fg);
        }

        .btn-primary:hover:not(:disabled) {
            background-color: var(--ss-btn-hover);
        }

        .btn-secondary {
            background-color: var(--ss-btn-sec-bg);
            color: var(--ss-btn-sec-fg);
            border-color: var(--ss-border);
        }

        .btn-secondary:hover:not(:disabled) {
            background-color: var(--ss-btn-sec-hover);
        }

        .btn-danger {
            background-color: transparent;
            color: var(--ss-error);
            border-color: var(--ss-error);
        }

        .btn-sm {
            padding: 4px 8px;
            font-size: 11px;
        }

        .btn-xs {
            padding: 2px 6px;
            font-size: 10.5px;
        }

        .btn-icon-text,
        .btn-copy-code {
            background: transparent;
            color: var(--ss-muted);
            border: 1px solid var(--ss-border);
            padding: 1px 6px;
            font-size: 10px;
            border-radius: 3px;
        }

        .btn-icon-text:hover:not(:disabled),
        .btn-copy-code:hover:not(:disabled) {
            color: var(--ss-fg);
            background: var(--ss-hover);
        }

        .icon {
            width: 12px;
            height: 12px;
            flex-shrink: 0;
        }
    </style>
</head>
<body>
    <div class="app-shell">
        <header class="header">
            <div class="brand-cluster">
                <div class="brand">
                    <svg class="shield-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                    <span>ShadowShield</span>
                </div>
                ${renderAgentStatusBadge()}
            </div>
            <div class="header-actions">
                <button type="button" class="btn-secondary btn-xs" id="btn-new-chat" aria-label="Start new conversation" title="Start a new conversation">New Chat</button>
                <button type="button" class="btn-secondary btn-xs" id="btn-clear-conversation" aria-label="Clear conversation history" title="Clear conversation history">Clear History</button>
            </div>
        </header>

        <section class="toolbar-controls" aria-label="Provider and model selection">
            <div class="selector-grid">
                <div class="selector-item">
                    <label for="service-select" class="selector-label">Provider</label>
                    <select id="service-select" class="service-select" aria-label="AI Provider" ${isBusyOperation ? 'disabled' : ''}>
                        <option value="github_copilot" ${state.selectedService === 'github_copilot' ? 'selected' : ''}>GitHub Copilot</option>
                    </select>
                </div>
                <div class="selector-item">
                    <label for="model-select" class="selector-label">Model</label>
                    <select id="model-select" class="service-select" aria-label="AI Model" ${isBusyOperation || !isModelsReady ? 'disabled' : ''}>
                        ${renderModelOptions()}
                    </select>
                </div>
                <button type="button" class="btn-secondary btn-xs" id="btn-refresh-models" aria-label="Refresh available models" title="Refresh available models" ${isBusyOperation ? 'disabled' : ''}>Refresh</button>
            </div>
            ${renderModelHint()}
        </section>

        <main class="chat-viewport">
            ${renderConversationHistory()}
            ${fallbackResponseHtml}
            ${renderOperationProgress()}
        </main>

        <div id="banner-region">
            ${renderBanner(state.banner)}
        </div>

        <footer class="composer-dock">
            ${selectionHtml}
            <textarea id="prompt-input" rows="2" aria-label="Prompt composer" placeholder="${
                conversationMessages.length > 0
                    ? 'Ask a follow-up question...'
                    : 'Ask ShadowShield-protected Copilot...'
            }" ${isBusyOperation ? 'disabled' : ''}>${escapeHtml(state.promptText)}</textarea>
            <div class="composer-footer">
                <span class="composer-hint">Enter to submit • Shift+Enter for newline</span>
                <div class="controls">
                    <button type="button" class="btn-secondary btn-sm" id="btn-clear-all" aria-label="Clear prompt input" ${isBusyOperation ? 'disabled' : ''}>Clear</button>
                    ${
                        isBusyOperation
                            ? `<button type="button" class="btn-danger btn-sm" id="btn-cancel-operation" aria-label="Stop active operation">Stop</button>`
                            : ''
                    }
                    <button type="button" class="btn-primary btn-sm" id="btn-submit" aria-label="Inspect and send prompt" ${isSubmitDisabled ? 'disabled' : ''}>
                        ${isBusyOperation ? (operationPhase === 'dispatching' ? 'Sending...' : 'Inspecting...') : 'Send'}
                    </button>
                </div>
            </div>
        </footer>
    </div>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();

        const promptInput = document.getElementById('prompt-input');
        const submitBtn = document.getElementById('btn-submit');
        const cancelOpBtn = document.getElementById('btn-cancel-operation');
        const serviceSelect = document.getElementById('service-select');
        const modelSelect = document.getElementById('model-select');
        const refreshModelsBtn = document.getElementById('btn-refresh-models');
        const newChatBtn = document.getElementById('btn-new-chat');
        const clearConversationBtn = document.getElementById('btn-clear-conversation');
        const conversationHistoryEl = document.getElementById('conversation-history');
        const clearBtn = document.getElementById('btn-clear-all');
        const captureBtn = document.getElementById('btn-capture-selection');
        const clearSelectionBtn = document.getElementById('btn-clear-selection');

        const btnCoachCancel = document.getElementById('btn-coach-cancel');
        const btnCoachProceed = document.getElementById('btn-coach-proceed');
        const btnRedactCancel = document.getElementById('btn-redact-cancel');
        const btnRedactProceed = document.getElementById('btn-redact-proceed');
        const btnBlockDismiss = document.getElementById('btn-block-dismiss');
        const btnAllowDismiss = document.getElementById('btn-allow-dismiss');

        function autoResizeComposer() {
            if (!promptInput) return;
            promptInput.style.height = 'auto';
            const nextHeight = Math.min(Math.max(promptInput.scrollHeight, 54), 180);
            promptInput.style.height = nextHeight + 'px';
        }

        if (conversationHistoryEl) {
            conversationHistoryEl.scrollTop = conversationHistoryEl.scrollHeight;
        }
        autoResizeComposer();

        function updateSubmitState() {
            if (!submitBtn) return;
            const selectedModel = modelSelect ? modelSelect.value : '';
            const busy = ${isBusyOperation ? 'true' : 'false'};
            submitBtn.disabled = busy || !selectedModel || (modelSelect && modelSelect.disabled);
        }

        function doSubmit() {
            if (!promptInput || !submitBtn || submitBtn.disabled) return;
            const prompt = promptInput.value.trim();
            if (!prompt) return;
            const serviceId = serviceSelect ? serviceSelect.value : 'github_copilot';
            const modelId = modelSelect ? modelSelect.value : '';
            if (!modelId) {
                updateSubmitState();
                return;
            }
            vscode.postMessage({
                type: 'submit',
                prompt: promptInput.value,
                serviceId,
                modelId
            });
        }

        function copyTextWithFeedback(text, btn, fallbackMessage) {
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(text).catch(() => {
                    vscode.postMessage(fallbackMessage);
                });
            } else {
                vscode.postMessage(fallbackMessage);
            }
            if (btn) {
                const prev = btn.textContent;
                btn.textContent = 'Copied';
                setTimeout(() => {
                    btn.textContent = prev;
                }, 1400);
            }
        }

        const appShellEl = document.querySelector('.app-shell');
        if (appShellEl) {
            appShellEl.addEventListener('click', (event) => {
                const target = event.target;
                if (!target || typeof target.closest !== 'function') return;

                const copyCodeBtn = target.closest('.btn-copy-code');
                if (copyCodeBtn) {
                    const block = copyCodeBtn.closest('.code-block');
                    const codeEl = block ? block.querySelector('code') : null;
                    const codeText = codeEl ? (codeEl.textContent || '') : '';
                    copyTextWithFeedback(codeText, copyCodeBtn, { type: 'copyText', text: codeText });
                    return;
                }

                const copyRespBtn = target.closest('.btn-copy-response');
                if (copyRespBtn) {
                    const turnId = copyRespBtn.getAttribute('data-turn-id') || undefined;
                    const card = copyRespBtn.closest('.message-card, .response-card');
                    const bodyEl = card ? card.querySelector('.markdown-body, .response-body') : null;
                    const respText = bodyEl ? (bodyEl.textContent || '') : '';
                    copyTextWithFeedback(respText, copyRespBtn, { type: 'copyResponse', turnId });
                }
            });
        }

        if (serviceSelect) {
            serviceSelect.addEventListener('change', () => {
                vscode.postMessage({
                    type: 'providerChanged',
                    serviceId: serviceSelect.value,
                    prompt: promptInput ? promptInput.value : undefined
                });
            });
        }

        if (modelSelect) {
            modelSelect.addEventListener('change', () => {
                updateSubmitState();
                vscode.postMessage({
                    type: 'modelSelectionChanged',
                    modelId: modelSelect.value,
                    prompt: promptInput ? promptInput.value : undefined
                });
            });
        }

        if (refreshModelsBtn) {
            refreshModelsBtn.addEventListener('click', () => {
                vscode.postMessage({
                    type: 'refreshModels',
                    prompt: promptInput ? promptInput.value : undefined
                });
            });
        }

        if (promptInput) {
            promptInput.addEventListener('input', () => {
                autoResizeComposer();
                vscode.postMessage({
                    type: 'promptChanged',
                    prompt: promptInput.value
                });
            });
            promptInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                    e.preventDefault();
                    doSubmit();
                }
            });
        }

        if (submitBtn) {
            submitBtn.addEventListener('click', () => {
                doSubmit();
            });
        }

        if (cancelOpBtn) {
            cancelOpBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'cancelOperation' });
            });
        }

        if (clearBtn) {
            clearBtn.addEventListener('click', () => {
                if (promptInput) {
                    promptInput.value = '';
                    autoResizeComposer();
                }
                vscode.postMessage({ type: 'clearPrompt' });
            });
        }

        if (captureBtn) {
            captureBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'captureSelection' });
            });
        }

        if (clearSelectionBtn) {
            clearSelectionBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'clearSelection' });
            });
        }

        if (btnCoachCancel) {
            btnCoachCancel.addEventListener('click', () => {
                vscode.postMessage({ type: 'coachCancel' });
            });
        }

        if (btnCoachProceed) {
            btnCoachProceed.addEventListener('click', () => {
                vscode.postMessage({
                    type: 'coachProceed',
                    prompt: promptInput ? promptInput.value : undefined,
                    modelId: modelSelect ? modelSelect.value : undefined
                });
            });
        }

        if (btnRedactCancel) {
            btnRedactCancel.addEventListener('click', () => {
                vscode.postMessage({ type: 'redactCancel' });
            });
        }

        if (btnRedactProceed) {
            btnRedactProceed.addEventListener('click', () => {
                vscode.postMessage({
                    type: 'redactProceed',
                    prompt: promptInput ? promptInput.value : undefined,
                    modelId: modelSelect ? modelSelect.value : undefined
                });
            });
        }

        if (btnBlockDismiss) {
            btnBlockDismiss.addEventListener('click', () => {
                vscode.postMessage({ type: 'clearBanner' });
            });
        }

        if (btnAllowDismiss) {
            btnAllowDismiss.addEventListener('click', () => {
                vscode.postMessage({ type: 'clearBanner' });
            });
        }

        if (newChatBtn) {
            newChatBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'newChat' });
            });
        }

        if (clearConversationBtn) {
            clearConversationBtn.addEventListener('click', () => {
                vscode.postMessage({ type: 'clearConversation' });
            });
        }

        window.addEventListener('message', (event) => {
            const msg = event.data;
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'modelsDiscovered' && modelSelect) {
                while (modelSelect.firstChild) {
                    modelSelect.removeChild(modelSelect.firstChild);
                }
                const models = Array.isArray(msg.models) ? msg.models : [];
                const selectable = models.filter((m) => m && m.selectable);
                if (models.length === 0 || selectable.length === 0) {
                    const opt = document.createElement('option');
                    opt.value = '';
                    opt.textContent = 'No eligible Copilot models available';
                    opt.disabled = true;
                    opt.selected = true;
                    modelSelect.appendChild(opt);
                    modelSelect.disabled = true;
                } else {
                    if (!msg.selectedModelId) {
                        const placeholder = document.createElement('option');
                        placeholder.value = '';
                        placeholder.textContent = '-- Select a model --';
                        placeholder.disabled = true;
                        placeholder.selected = true;
                        modelSelect.appendChild(placeholder);
                    }
                    for (const m of models) {
                        const opt = document.createElement('option');
                        opt.value = m.id;
                        const label = m.name && m.name !== m.id ? m.name + ' (' + m.id + ')' : (m.name || m.id);
                        opt.textContent = m.selectable ? label : label + ' [Blocked]';
                        opt.disabled = !m.selectable;
                        opt.selected = Boolean(m.selectable && m.id === msg.selectedModelId);
                        modelSelect.appendChild(opt);
                    }
                    modelSelect.disabled = false;
                }
                updateSubmitState();
            }
        });
    </script>
</body>
</html>`;
}
