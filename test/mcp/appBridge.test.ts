// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * appBridge.ts is the browser bundle loaded by the panel documents of BOTH
 * hosts. It reads window.__MCP_APPS_CONFIG, creates the View iframe, picks a
 * transport (acquireVsCodeApi in the IDE, __bobPtDesktopBridge on the
 * desktop), and wires the official AppBridge (mocked here) to the host relay.
 */

const { bridgeInstance, AppBridgeMock, PostMessageTransportMock } = vi.hoisted(() => {
  const bridgeInstance: any = {
    connect: vi.fn(async () => {}),
    sendToolInput: vi.fn(),
    sendToolResult: vi.fn(),
    sendToolCancelled: vi.fn(),
    teardownResource: vi.fn(async () => {}),
  };
  return {
    bridgeInstance,
    // 'function' form so `new AppBridge(...)` works (arrow mocks are not constructable)
    AppBridgeMock: vi.fn(function (this: unknown) { return bridgeInstance; }),
    PostMessageTransportMock: vi.fn(),
  };
});

vi.mock('@modelcontextprotocol/ext-apps/app-bridge', () => ({
  AppBridge: AppBridgeMock,
  PostMessageTransport: PostMessageTransportMock,
}));

import type { RelayMessage } from '../../src/mcp/appShared.js';

const CONFIG = {
  appHtml: '<p>view</p>',
  hostInfo: { name: 'test-host', version: '1.0' },
  capabilities: { c: true },
  hostContext: { theme: 'dark' },
  sandbox: 'allow-scripts',
  csp: "default-src 'none'",
};

let desktopPosted: RelayMessage[];
let hostCallback: ((data: RelayMessage) => void) | undefined;

async function loadBridge() {
  vi.resetModules();
  await import('../../src/mcp/appBridge.js');
}

beforeEach(() => {
  vi.clearAllMocks();
  desktopPosted = [];
  hostCallback = undefined;
  delete (window as any).__MCP_APPS_CONFIG;
  delete (window as any).__bobPtDesktopBridge;
  delete (window as any).acquireVsCodeApi;
  document.body.innerHTML = '';
});

describe('appBridge bootstrap', () => {
  it('logs an error when the config is missing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadBridge();
    expect(error).toHaveBeenCalledWith('[MCP Apps bridge] missing window.__MCP_APPS_CONFIG');
    error.mockRestore();
  });

  it('logs an error when no transport is available', async () => {
    (window as any).__MCP_APPS_CONFIG = CONFIG;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadBridge();
    expect(error).toHaveBeenCalledWith('[MCP Apps bridge] no host transport available (neither acquireVsCodeApi nor __bobPtDesktopBridge)');
    error.mockRestore();
  });

  it('creates the sandboxed View iframe and connects the AppBridge', async () => {
    (window as any).__MCP_APPS_CONFIG = CONFIG;
    (window as any).__bobPtDesktopBridge = {
      postMessage: (m: RelayMessage) => desktopPosted.push(m),
      onMessage: (cb: (data: RelayMessage) => void) => { hostCallback = cb; },
    };
    await loadBridge();

    const frame = document.body.querySelector('iframe')!;
    expect(frame).toBeDefined();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('csp')).toBe("default-src 'none'");
    expect(frame.getAttribute('srcdoc')).toBe('<p>view</p>');

    expect(AppBridgeMock).toHaveBeenCalledWith(null, CONFIG.hostInfo, CONFIG.capabilities, { hostContext: CONFIG.hostContext });
    expect(bridgeInstance.connect).toHaveBeenCalled();
    expect(hostCallback).toBeTypeOf('function');
  });

  it('prefers acquireVsCodeApi when available (IDE webview transport)', async () => {
    (window as any).__MCP_APPS_CONFIG = CONFIG;
    const vscodePosted: unknown[] = [];
    (window as any).acquireVsCodeApi = () => ({ postMessage: (m: unknown) => vscodePosted.push(m) });
    await loadBridge();

    expect((window as any).acquireVsCodeApi).toBeDefined();
    // a View-initiated tools/call goes out through the vscode api
    const p = (bridgeInstance as any).oncalltool({ name: 't' });
    expect(vscodePosted).toHaveLength(1);
    expect((vscodePosted[0] as RelayMessage).method).toBe('tools/call');

    // the harness re-posts the response as a same-origin window message
    window.dispatchEvent(new MessageEvent('message', {
      data: { __bobPtBridge: true, kind: 'response', id: 1, result: 'ok' },
      origin: window.location.origin,
      source: {} as any,
    }));
    await expect(p).resolves.toBe('ok');
  });

  it('ignores window messages from foreign origins (origin check)', async () => {
    (window as any).__MCP_APPS_CONFIG = CONFIG;
    const vscodePosted: unknown[] = [];
    (window as any).acquireVsCodeApi = () => ({ postMessage: (m: unknown) => vscodePosted.push(m) });
    await loadBridge();

    const p = (bridgeInstance as any).onreadresource({ uri: 'ui://r' });
    window.dispatchEvent(new MessageEvent('message', {
      data: { __bobPtBridge: true, kind: 'response', id: 1, result: 'evil' },
      origin: 'https://attacker.test',
      source: {} as any,
    }));
    // still pending — only same-origin messages are honoured
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(r => setTimeout(r, 10));
    expect(settled).toBe(false);
  });
});

describe('appBridge relay loop (desktop transport)', () => {
  beforeEach(() => {
    (window as any).__MCP_APPS_CONFIG = CONFIG;
    (window as any).__bobPtDesktopBridge = {
      postMessage: (m: RelayMessage) => desktopPosted.push(m),
      onMessage: (cb: (data: RelayMessage) => void) => { hostCallback = cb; },
    };
  });

  it('routes every AppBridge handler to an rpc request', async () => {
    await loadBridge();
    const b = bridgeInstance as any;
    b.oncalltool({ name: 't' });
    b.onreadresource({ uri: 'u' });
    b.onlistresources({});
    b.onlistresourcetemplates({});
    b.onopenlink({ url: 'https://x' });
    b.onmessage({ content: { text: 'hi' } });
    b.onupdatemodelcontext({ p: 1 });
    b.ondownloadfile({});

    const methods = desktopPosted.map(m => (m as RelayMessage).method);
    expect(methods).toEqual([
      'tools/call', 'resources/read', 'resources/list', 'resources/templates/list',
      'open-link', 'message', 'update-model-context', 'download-file',
    ]);
    expect(desktopPosted.every(m => (m as RelayMessage).kind === 'request')).toBe(true);

    // display mode is answered inline (inline only)
    await expect(b.onrequestdisplaymode()).resolves.toEqual({ mode: 'inline' });
  });

  it('resolves and rejects pending rpcs by response id', async () => {
    await loadBridge();
    const b = bridgeInstance as any;
    const ok = b.oncalltool({ name: 'a' });
    const fail = b.oncalltool({ name: 'b' });
    hostCallback!({ __bobPtBridge: true, kind: 'response', id: 1, result: 'yes' });
    hostCallback!({ __bobPtBridge: true, kind: 'response', id: 2, error: 'nope' });
    await expect(ok).resolves.toBe('yes');
    await expect(fail).rejects.toThrow('nope');
  });

  it('forwards View lifecycle notifications and log records to the host', async () => {
    await loadBridge();
    const b = bridgeInstance as any;
    b.oninitialized();
    b.onloggingmessage({ level: 'info' });
    expect(desktopPosted).toEqual([
      { __bobPtBridge: true, kind: 'notify', method: 'initialized' },
      { __bobPtBridge: true, kind: 'notify', method: 'log', params: { level: 'info' } },
    ]);
  });

  it('dispatches host commands to the AppBridge', async () => {
    await loadBridge();
    hostCallback!({ __bobPtBridge: true, kind: 'command', cmd: 'tool-input', params: { arguments: { a: 1 } } });
    hostCallback!({ __bobPtBridge: true, kind: 'command', cmd: 'tool-result', params: { content: [] } });
    hostCallback!({ __bobPtBridge: true, kind: 'command', cmd: 'tool-cancelled', params: {} });
    hostCallback!({ __bobPtBridge: true, kind: 'command', cmd: 'teardown' });

    await vi.waitFor(() => expect(bridgeInstance.teardownResource).toHaveBeenCalled());
    expect(bridgeInstance.sendToolInput).toHaveBeenCalledWith({ arguments: { a: 1 } });
    expect(bridgeInstance.sendToolResult).toHaveBeenCalledWith({ content: [] });
    expect(bridgeInstance.sendToolCancelled).toHaveBeenCalledWith({});
  });

  it('ignores responses with unknown ids and non-bridge messages', async () => {
    await loadBridge();
    hostCallback!({ __bobPtBridge: true, kind: 'response', id: 999, result: 'x' });
    hostCallback!({ kind: 'response', id: 1 } as any);   // no __bobPtBridge marker
    hostCallback!({ __bobPtBridge: true, kind: 'unknown' } as any);
    expect(desktopPosted).toHaveLength(0);
  });
});
