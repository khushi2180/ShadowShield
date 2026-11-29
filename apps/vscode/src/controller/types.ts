/**
 * Controller and ticket lifecycle types for the VS Code controlled prompt workflow.
 */

export type TicketState =
    | 'PENDING'
    | 'AUTHORIZED'
    | 'DISPATCHING'
    | 'CONSUMED'
    | 'INVALIDATED';

export type CoachReason = 'AiAccess' | 'DataProtection';

export interface DispatchTicket {
    id: string;
    contentHash: string;
    targetService: string; // e.g. "github_copilot"
    state: TicketState;
    rawContent: string;
    authorizedContent?: string;
    action?: 'Allow' | 'Coach' | 'Redact' | 'Block';
    coachReason?: CoachReason;
    createdAt: number;
    modelId?: string;
    modelVendor?: string;
    promptText?: string;
    selectedCode?: string;
}

export interface PromptContext {
    userPrompt: string;
    selectedCode?: string;
    activeFile?: string;
    languageId?: string;
}

export type BannerState =
    | { type: 'None' }
    | {
          type: 'Allow';
          title: string;
          message: string;
      }
    | {
          type: 'Coach';
          coachReason: CoachReason;
          title: string;
          message: string;
      }
    | {
          type: 'Redact';
          title: string;
          message: string;
          sanitizedContent: string;
      }
    | {
          type: 'Block';
          title: string;
          message: string;
      }
    | {
          type: 'Disconnected';
          title: string;
          message: string;
      };

export interface WebviewModelOption {
    id: string;
    name: string;
    vendor: string;
    family: string;
    selectable: boolean;
    disabledReason?: string;
}

export type ModelDiscoveryStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

export type WebviewIncomingMessage =
    | { type: 'submit'; prompt: string; serviceId?: string; modelId?: string }
    | { type: 'modelSelectionChanged'; modelId: string; prompt?: string }
    | { type: 'selectModel'; modelId: string; prompt?: string }
    | { type: 'providerChanged'; serviceId: string; prompt?: string }
    | { type: 'refreshModels'; prompt?: string }
    | { type: 'promptChanged'; prompt: string }
    | { type: 'captureSelection' }
    | { type: 'clearSelection' }
    | { type: 'clearPrompt' }
    | { type: 'coachCancel' }
    | { type: 'coachProceed'; prompt?: string; modelId?: string }
    | { type: 'redactCancel' }
    | { type: 'redactProceed'; prompt?: string; modelId?: string }
    | { type: 'clearBanner' };

export type WebviewOutgoingMessage =
    | {
          type: 'modelsDiscovered';
          models: WebviewModelOption[];
          selectedModelId?: string;
          status: ModelDiscoveryStatus;
          error?: string;
          generation: number;
      }
    | {
          type: 'modelUnavailable';
          modelId?: string;
          reason: string;
      };

export interface WebviewState {
    promptText: string;
    selectedCode?: string;
    activeFile?: string;
    languageId?: string;
    selectedService: string;
    selectedModelId?: string;
    selectedModelVendor?: string;
    availableModels: WebviewModelOption[];
    modelDiscoveryStatus: ModelDiscoveryStatus;
    modelDiscoveryError?: string;
    discoveryGeneration: number;
    banner: BannerState;
    isInspecting: boolean;
    lastResponse?: string;
}
