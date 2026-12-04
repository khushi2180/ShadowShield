import * as vscode from 'vscode';

export interface VerifiedModelTarget {
    model: any; // vscode.LanguageModelChat
    serviceId: 'github_copilot';
    modelId: string;
    name: string;
    vendor: string;
    family: string;
}

export interface DiscoveredModelInfo {
    id: string;
    name: string;
    vendor: string;
    family: string;
    version?: string;
    maxInputTokens?: number;
    selectable: boolean;
    disabledReason?: string;
}

export interface ModelDiscoveryResult {
    models: DiscoveredModelInfo[];
    error?: string;
}

/**
 * Resolves and verifies an active LanguageModelChat from vscode.lm
 * strictly according to docs/v2/IPC_CONTRACT.md §7.1.
 *
 * Rules:
 * 1. Requires vscode.lm API to be present (VS Code >= 1.90.0).
 * 2. Queries available chat models from vscode.lm.selectChatModels({ vendor: 'copilot' }).
 * 3. Strictly verifies that vendor is 'copilot'.
 * 4. Maps vendor 'copilot' strictly to AiServiceId 'github_copilot'.
 * 5. Rejects dynamic routing models (e.g. 'auto') that do not bind to a fixed model identity.
 * 6. Unknown, unapproved, or unverifiable model/vendor identities FAIL CLOSED.
 */
export class ModelSelector {
    /**
     * Checks whether a model represents a dynamically routed endpoint (such as 'auto')
     * that cannot guarantee a fixed exact model identity at authorization time.
     */
    public static isDynamicRoutingModel(model: { id?: string; family?: string } | string): boolean {
        if (typeof model === 'string') {
            return model.trim().toLowerCase() === 'auto';
        }
        const id = typeof model?.id === 'string' ? model.id.trim().toLowerCase() : '';
        const family = typeof model?.family === 'string' ? model.family.trim().toLowerCase() : '';
        return id === 'auto' || family === 'auto';
    }

    /**
     * Discovers available models for the approved provider ('github_copilot')
     * via vscode.lm.selectChatModels without guessing or fabricating model IDs.
     */
    public static async discoverApprovedModels(
        vscodeRef: any = vscode,
        serviceId: string = 'github_copilot'
    ): Promise<ModelDiscoveryResult> {
        if (serviceId !== 'github_copilot') {
            return {
                models: [],
                error: `Unapproved provider "${serviceId}". Only "github_copilot" is supported by security policy.`,
            };
        }

        if (!vscodeRef?.lm || typeof vscodeRef.lm.selectChatModels !== 'function') {
            return {
                models: [],
                error: 'vscode.lm API is unavailable in this environment (requires VS Code >= 1.90.0).',
            };
        }

        let copilotModels: any[];
        try {
            copilotModels = await vscodeRef.lm.selectChatModels({ vendor: 'copilot' });
        } catch (err: any) {
            return {
                models: [],
                error: `Failed to query vscode.lm models: ${err?.message || err}`,
            };
        }

        if (!Array.isArray(copilotModels) || copilotModels.length === 0) {
            let allModels: any[] = [];
            try {
                allModels = await vscodeRef.lm.selectChatModels();
            } catch (_) {
                // Diagnostic probe only; ignore errors
            }

            if (Array.isArray(allModels) && allModels.length > 0) {
                const unapprovedVendors = allModels
                    .map((m: any) => m?.vendor || 'unknown')
                    .join(', ');
                return {
                    models: [],
                    error: `Unapproved model vendor detected (${unapprovedVendors}). Only vendor "copilot" is approved by security policy.`,
                };
            }

            return {
                models: [],
                error: 'No language models available. Ensure GitHub Copilot is installed and authenticated.',
            };
        }

        const discovered: DiscoveredModelInfo[] = [];
        for (const m of copilotModels) {
            if (!m || m.vendor !== 'copilot' || typeof m.id !== 'string' || !m.id.trim()) {
                continue;
            }
            const isAuto = ModelSelector.isDynamicRoutingModel(m);
            discovered.push({
                id: m.id,
                name: typeof m.name === 'string' && m.name.trim() ? m.name : m.id,
                vendor: m.vendor,
                family: typeof m.family === 'string' && m.family.trim() ? m.family : 'unknown',
                version: typeof m.version === 'string' ? m.version : undefined,
                maxInputTokens: typeof m.maxInputTokens === 'number' ? m.maxInputTokens : undefined,
                selectable: !isAuto,
                disabledReason: isAuto
                    ? 'Dynamic routing model "auto" cannot bind authorization to an exact model identity'
                    : undefined,
            });
        }

        if (discovered.length === 0) {
            return {
                models: [],
                error: 'No valid Copilot models returned by vscode.lm.',
            };
        }

        return { models: discovered };
    }

    public static async resolveApprovedModel(
        vscodeRef: any = vscode,
        preferredModelId?: string
    ): Promise<VerifiedModelTarget> {
        if (!vscodeRef?.lm) {
            throw new Error(
                'vscode.lm API is unavailable in this environment (requires VS Code >= 1.90.0)'
            );
        }

        if (
            preferredModelId !== undefined &&
            ModelSelector.isDynamicRoutingModel(preferredModelId)
        ) {
            throw new Error(
                `Dynamic routing model "${preferredModelId}" is rejected by security policy. An explicit concrete model ID must be selected to bind authorization.`
            );
        }

        let models: any[];
        try {
            models = await vscodeRef.lm.selectChatModels({ vendor: 'copilot' });
        } catch (err: any) {
            throw new Error(`Failed to query vscode.lm models: ${err?.message || err}`);
        }

        if (!models || models.length === 0) {
            // Check all models to provide a precise diagnostic if an unapproved vendor exists
            let allModels: any[] = [];
            try {
                allModels = await vscodeRef.lm.selectChatModels();
            } catch (_) {}

            if (allModels && allModels.length > 0) {
                const unapprovedVendors = allModels.map((m: any) => m.vendor || 'unknown').join(', ');
                throw new Error(
                    `Unapproved model vendor detected (${unapprovedVendors}). Only vendor "copilot" (mapped to github_copilot) is approved by security policy.`
                );
            }

            throw new Error(
                'No language models available. Ensure GitHub Copilot is installed and authenticated.'
            );
        }

        let selected: any;
        if (preferredModelId !== undefined) {
            if (typeof preferredModelId !== 'string' || !preferredModelId.trim()) {
                throw new Error(
                    'An explicit model ID must be selected to bind authorization to an exact model.'
                );
            }
            selected = models.find((m: any) => m.id === preferredModelId);
            if (!selected) {
                throw new Error(
                    `Intended model ID "${preferredModelId}" was not found among available Copilot models.`
                );
            }
        } else if (models.length === 1) {
            // Exactly one model registered under vendor 'copilot'
            selected = models[0];
        } else {
            // Multiple Copilot models available, but no explicit intended model ID was established.
            // Fail closed rather than arbitrarily choosing models[0].
            const modelList = models
                .map((m: any) => `"${m.id}" (${m.name || m.family || 'copilot'})`)
                .join(', ');
            throw new Error(
                `Ambiguous model selection: Multiple Copilot models available [${modelList}]. An explicit model ID must be selected to bind authorization to an exact model.`
            );
        }

        // Strict verification: vendor must be 'copilot' and ID must be concrete (never 'auto')
        if (!selected || selected.vendor !== 'copilot') {
            const actualVendor = selected?.vendor || 'unknown';
            throw new Error(
                `Security violation: Model ${selected?.id || 'unknown'} has unapproved vendor "${actualVendor}". Expected "copilot".`
            );
        }

        if (typeof selected.id !== 'string' || !selected.id.trim()) {
            throw new Error('Security violation: Target model is missing an exact model ID.');
        }

        if (ModelSelector.isDynamicRoutingModel(selected)) {
            throw new Error(
                `Dynamic routing model "${selected.id}" is rejected by security policy. An explicit concrete model ID must be selected to bind authorization.`
            );
        }

        return {
            model: selected,
            serviceId: 'github_copilot',
            modelId: selected.id,
            name: typeof selected.name === 'string' && selected.name.trim() ? selected.name : selected.id,
            vendor: selected.vendor,
            family: selected.family || 'unknown',
        };
    }
}
