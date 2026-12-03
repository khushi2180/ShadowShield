import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockPort = {
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
    postMessage: vi.fn(),
    disconnect: vi.fn()
};

const listeners = {
    onInstalled: [] as Array<() => void>,
    onStartup: [] as Array<() => void>,
    onMessage: [] as Array<(msg: any, sender: any, sendResponse: (r: any) => void) => any>
};

globalThis.chrome = {
    runtime: {
        connectNative: vi.fn(() => mockPort),
        getManifest: vi.fn(() => ({ version: '0.1.0' })),
        onInstalled: {
            addListener: vi.fn((cb) => listeners.onInstalled.push(cb))
        },
        onStartup: {
            addListener: vi.fn((cb) => listeners.onStartup.push(cb))
        },
        onMessage: {
            addListener: vi.fn((cb) => listeners.onMessage.push(cb))
        },
        lastError: undefined
    }
} as any;

import { NativeClient } from '../../src/native/client';
import { ensureNativeHandshake, registerBackgroundListeners } from '../../src/background/service-worker';

describe('Service Worker Native Handshake & Browser Presence Trigger', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listeners.onInstalled.length = 0;
        listeners.onStartup.length = 0;
        listeners.onMessage.length = 0;
    });

    it('sends Hello on fresh native connection and avoids duplicate Hello when already connected', () => {
        const nativeClient = new NativeClient();
        ensureNativeHandshake(nativeClient, '0.1.0');

        expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
        expect(mockPort.postMessage).toHaveBeenCalledTimes(1);
        expect(mockPort.postMessage.mock.calls[0][0].type).toBe('Hello');
        expect(mockPort.postMessage.mock.calls[0][0].payload.extension_version).toBe('0.1.0');

        // Calling again on an already-connected port does not spam Hello
        ensureNativeHandshake(nativeClient, '0.1.0');
        expect(mockPort.postMessage).toHaveBeenCalledTimes(1);
    });

    it('registers onStartup and onMessage hooks cleanly without persistent polling', () => {
        const nativeClient = new NativeClient();
        registerBackgroundListeners(nativeClient);

        expect(listeners.onInstalled.length).toBe(1);
        expect(listeners.onStartup.length).toBe(1);
        expect(listeners.onMessage.length).toBe(1);

        listeners.onStartup[0]();
        expect(mockPort.postMessage).toHaveBeenCalledTimes(1);
        expect(mockPort.postMessage.mock.calls[0][0].type).toBe('Hello');

        const sendResponse = vi.fn();
        const handled = listeners.onMessage[0](
            {
                shadowshield: true,
                payload: { type: 'EvaluateAiAccess', service_id: 'chatgpt', mode: 'Policy' }
            },
            {},
            sendResponse
        );
        expect(handled).toBe(true);
        expect(mockPort.postMessage).toHaveBeenCalledTimes(2);
        expect(mockPort.postMessage.mock.calls[1][0].type).toBe('EvaluateAiAccess');
    });
});
