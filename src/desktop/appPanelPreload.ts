/**
 * Preload script for the MCP Apps panel views (Bob Desktop host) — a ROLE
 * of the single desktop bundle (out/desktop.js, entry src/desktop/desktop.ts),
 * attached to the panel views created by src/desktop/mcpApps.ts.
 *
 * Exposes window.__bobPtDesktopBridge — the transport the shared appBridge
 * bundle (out/mcp/appBridge.js) falls back to when acquireVsCodeApi() is not
 * available (see src/mcp/appBridge.ts: ONE bridge bundle, two transports).
 *
 * The sandboxed View iframe (no allow-same-origin) cannot reach this window's
 * contextBridge APIs, so the channel is only usable by the host document.
 */

import { contextBridge, ipcRenderer } from 'electron';

const CHANNEL = '__bobPtAppBridge';

contextBridge.exposeInMainWorld('__bobPtDesktopBridge', {
  postMessage: (message: unknown): void => {
    ipcRenderer.send(CHANNEL, message);
  },
  onMessage: (callback: (message: any) => void): void => {
    ipcRenderer.on(CHANNEL, (_event: unknown, message: any) => {
      callback(message);
    });
  },
});
