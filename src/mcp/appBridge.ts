/**
 * Browser bundle entry for the MCP Apps panel — DO NOT IMPORT FROM THE
 * EXTENSION HOST. Built separately by esbuild.js into `out/mcp/appBridge.js`
 * (iife, platform: browser) and loaded by the panel documents created by
 * BOTH hosts: the IDE webview panel (src/mcp/apps.ts) and the Bob Desktop
 * BrowserWindow (src/desktop/mcpApps.ts). One bundle, two transports —
 * createTransport() picks at runtime.
 *
 * This is the official host SDK doing the protocol work: `AppBridge` from
 * `@modelcontextprotocol/ext-apps/app-bridge` handles the MCP Apps wire
 * protocol (ui/initialize handshake, tool-input/tool-result notifications,
 * request routing, teardown, size changes, …) between the View iframe and
 * this document. We run it without an MCP client (`new AppBridge(null, …)`)
 * and wire its handlers to the host through a tiny request/response relay —
 * the host (apps.ts / desktop/mcpApps.ts) answers by proxying to the MCP
 * server the app came from.
 *
 * The panel document embeds the configuration as
 * `window.__MCP_APPS_CONFIG` before loading this bundle.
 */

import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { RelayMessage } from './appShared.js';

interface BridgeConfig {
  /** HTML of the ui:// resource (rendered in the sandboxed iframe). */
  appHtml: string;
  /** Host info for the ui/initialize response. */
  hostInfo: { name: string; version: string };
  /** Host capabilities for the ui/initialize response. */
  capabilities: Record<string, unknown>;
  /** Initial host context fields (theme, …). */
  hostContext: Record<string, unknown>;
  /** Sandbox attribute for the View iframe. */
  sandbox: string;
  /** CSP for the View iframe (`csp` attribute). */
  csp: string;
}

interface VsCodeApi { postMessage(message: unknown): void }
declare function acquireVsCodeApi(): VsCodeApi;

/** Desktop preload channel (src/desktop/appPanelPreload.ts). */
interface DesktopBridge {
  postMessage(message: unknown): void;
  onMessage(callback: (message: any) => void): void;
}

/** Transport-neutral connection to the host-side relay. */
interface HostTransport {
  post(message: unknown): void;
  onMessage(callback: (data: any) => void): void;
}

function createTransport(viewFrame: HTMLIFrameElement): HostTransport {
  // IDE webview: acquireVsCodeApi() + the harness re-posting extension-host
  // messages into this document as window message events.
  if (typeof acquireVsCodeApi === 'function') {
    const vscode = acquireVsCodeApi();
    return {
      post: (message) => vscode.postMessage(message),
      onMessage: (callback) => {
        window.addEventListener('message', (event: MessageEvent) => {
          // Origin check: the VS Code webview harness (outer vscode-webview:// frame,
          // same-origin with this document) is the ONLY legitimate sender here — it
          // re-posts extension-host messages into this document with
          // targetOrigin = its own origin. The sandboxed View iframe has an opaque
          // "null" origin (no allow-same-origin), and popups it opens or cross-origin
          // frames it embeds (allow-popups / frame-src https: are granted) have
          // foreign origins — all of which could otherwise forge relay messages
          // (fake tool results, resolved RPCs) past a source-only check.
          if (event.origin !== window.location.origin) { return; }
          // Belt and braces: also refuse anything sourced from the View iframe
          // itself, so a future regression that adds allow-same-origin to its
          // sandbox cannot make its messages pass as host messages.
          if (event.source === viewFrame.contentWindow) { return; }
          const data = event.data as RelayMessage;
          if (!data || data.__bobPtBridge !== true) { return; }
          callback(data);
        });
      },
    };
  }

  // Bob Desktop BrowserWindow: the preload exposes a direct ipc channel. The
  // sandboxed View iframe cannot reach it (no allow-same-origin → no access to
  // this window's contextBridge APIs), so no origin checks are needed here.
  const desktop = (window as unknown as { __bobPtDesktopBridge?: DesktopBridge }).__bobPtDesktopBridge;
  if (desktop && typeof desktop.postMessage === 'function' && typeof desktop.onMessage === 'function') {
    return { post: (message) => desktop.postMessage(message), onMessage: (callback) => desktop.onMessage(callback) };
  }

  throw new Error('[MCP Apps bridge] no host transport available (neither acquireVsCodeApi nor __bobPtDesktopBridge)');
}

function relayStart(config: BridgeConfig): void {
  // ── View iframe (desktop-host path: direct rendering, no sandbox proxy) ──
  const frame = document.createElement('iframe');
  frame.style.cssText = 'width:100%;height:100%;border:0;display:block;';
  frame.setAttribute('sandbox', config.sandbox);
  frame.setAttribute('csp', config.csp);
  frame.srcdoc = config.appHtml;

  const transport = createTransport(frame);

  // ── Request/response relay to the host ──
  let nextRequestId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  function rpc(method: string, params?: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = nextRequestId++;
      pending.set(id, { resolve, reject });
      transport.post({ __bobPtBridge: true, kind: 'request', id, method, params } satisfies RelayMessage);
    });
  }

  // hostContext goes in the constructor: setHostContext() before connect() would try to notify a not-yet-connected View and reject.
  const bridge = new AppBridge(null, config.hostInfo, config.capabilities as any, { hostContext: config.hostContext as any });

  transport.onMessage((data: RelayMessage) => {
    if (data.kind === 'response' && data.id !== undefined) {
      const entry = pending.get(data.id);
      if (entry) {
        pending.delete(data.id);
        if (data.error) { entry.reject(new Error(data.error)); } else { entry.resolve(data.result); }
      }
      return;
    }

    if (data.kind === 'command') {
      // Host → View lifecycle commands, invoked on the AppBridge. Each promise
      // ends with .catch: the surrounding try/catch cannot see async rejections.
      const dispatch = (p: Promise<unknown> | undefined | void): void => {
        Promise.resolve(p).catch(e => console.error('[MCP Apps bridge] command failed:', e));
      };
      try {
        if (data.cmd === 'tool-input') { dispatch(bridge.sendToolInput(data.params as any)); }
        else if (data.cmd === 'tool-result') { dispatch(bridge.sendToolResult(data.params as any)); }
        else if (data.cmd === 'tool-cancelled') { dispatch(bridge.sendToolCancelled(data.params as any)); }
        else if (data.cmd === 'teardown') { dispatch(bridge.teardownResource({})); }
      } catch (e) {
        console.error('[MCP Apps bridge] command failed:', e);
      }
    }
  });

  // ── AppBridge handlers → host ──
  (bridge as any).oncalltool = (params: any) => rpc('tools/call', params);
  (bridge as any).onreadresource = (params: any) => rpc('resources/read', params);
  (bridge as any).onlistresources = (params: any) => rpc('resources/list', params);
  (bridge as any).onlistresourcetemplates = (params: any) => rpc('resources/templates/list', params);
  (bridge as any).onopenlink = (params: any) => rpc('open-link', params);
  (bridge as any).onmessage = (params: any) => rpc('message', params);
  (bridge as any).onupdatemodelcontext = (params: any) => rpc('update-model-context', params);
  (bridge as any).onloggingmessage = (params: any) => {
    transport.post({ __bobPtBridge: true, kind: 'notify', method: 'log', params } satisfies RelayMessage);
  };
  (bridge as any).oninitialized = () => {
    transport.post({ __bobPtBridge: true, kind: 'notify', method: 'initialized' } satisfies RelayMessage);
  };
  (bridge as any).onrequestdisplaymode = () => Promise.resolve({ mode: 'inline' });  // only inline is supported
  (bridge as any).ondownloadfile = (params: any) => rpc('download-file', params);

  // ── Connect: transport must listen before the View's scripts run, so the
  // iframe is inserted first but srcdoc parsing starts asynchronously. ──
  document.body.appendChild(frame);
  bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!)).catch((e: unknown) => {
    console.error('[MCP Apps bridge] connect failed:', e);
  });
}

const config = (window as any).__MCP_APPS_CONFIG as BridgeConfig | undefined;
if (config) {
  try {
    relayStart(config);
  } catch (e) {
    console.error(String((e as Error)?.message ?? e));
  }
} else {
  console.error('[MCP Apps bridge] missing window.__MCP_APPS_CONFIG');
}
