import { NativeClient } from '../native/client';
import { HelloRequest, HelloResponse, PROTOCOL_VERSION } from '../native/protocol';
import { ExtensionMessageEnvelope } from '../native/messages';

const client = new NativeClient();

export function ensureNativeHandshake(
  nativeClient: NativeClient,
  extensionVersion: string = chrome.runtime.getManifest?.().version ?? "0.1.0"
): void {
  const needsHandshake = !nativeClient.isConnected();
  nativeClient.connect();
  if (!needsHandshake) {
    return;
  }

  void nativeClient
    .sendRequest<HelloResponse>("Hello", {
      extension_version: extensionVersion,
      protocol_version: PROTOCOL_VERSION,
    } as HelloRequest)
    .catch(() => {
      // Handshake failure will surface cleanly when explicit requests run.
    });
}

export function registerBackgroundListeners(nativeClient: NativeClient = client): void {
  chrome.runtime.onInstalled.addListener(() => {
    ensureNativeHandshake(nativeClient);
  });

  chrome.runtime.onStartup?.addListener(() => {
    ensureNativeHandshake(nativeClient);
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.shadowshield === true) {
      const env = message as ExtensionMessageEnvelope;

      ensureNativeHandshake(nativeClient);

      nativeClient
        .sendRequest(env.payload.type, env.payload)
        .then(response => {
          sendResponse({ success: true, response });
        })
        .catch(error => {
          sendResponse({ success: false, error: error.message });
        });

      return true; // Keep message channel open for async response
    }
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onInstalled) {
  registerBackgroundListeners(client);
}
