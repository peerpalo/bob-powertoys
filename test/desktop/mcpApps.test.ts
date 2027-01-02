import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The desktop MCP Apps host, driven end-to-end against the functional
 * electron mock: settings gate, session capture through the real client
 * hook, UI-decorated tool calls opening inline panels (or window fallback),
 * the bobpt:// protocol, the preload ipc channel into the shared relay, and
 * the chat watchdog.
 */

const IPC_CHANNEL = '__bobPtAppBridge';
const CHAT_MSG_TYPE = '__bobPtChatApp';

let tmpRoot: string | undefined;
let logSpy: any, warnSpy: any, errorSpy: any;

async function fresh() {
  vi.resetModules();
  const electron: any = await import('electron');
  const mcpApps: any = await import('../../src/desktop/mcpApps.js');
  return { electron, mcpApps };
}

function enableMcpApps(): void {
  tmpRoot = mkdtempSync(join(tmpdir(), 'bobpt-mcpapps-'));
  mkdirSync(join(tmpRoot, 'User'), { recursive: true });
  writeFileSync(join(tmpRoot, 'User', 'settings.json'), JSON.stringify({ 'bob-powertoys.mcpApps.enabled': true }));
  (globalThis as any).__bobPtTestUserData = tmpRoot;
}

function anchorSpecsOf(electron: any): string[] {
  return electron.__records.allWebContents
    .flatMap((wc: any) => wc.__sent.filter((s: any) => s.message?.cmd === 'anchor'))
    .map((s: any) => s.message.spec.toolKey);
}

function makeSession(overrides: Record<string, unknown> = {}): any {
  return {
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }], structuredContent: { done: true } }),
    listTools: async () => ({ tools: [{ name: 'play', _meta: { ui: { resourceUri: 'ui://srv/view' } } }] }),
    readResource: async () => ({ contents: [{ text: '<b>app</b>', mimeType: 'text/html' }] }),
    listAllResources: async () => ({ resources: [{ uri: 'ui://r' }] }),
    listResourceTemplates: async () => ({ resourceTemplates: [{ uriTemplate: 'ui://t' }] }),
    ...overrides,
  };
}

/** A captured session through the REAL client hook (registry → client → createSession). */
async function captureSession(session: any, server = 'srv'): Promise<void> {
  const client = { createSession: async () => session };
  const registry: any = { serversByKey: new Map(), scopeRoot: '/root', client: undefined };
  registry.startupComplete = true;   // the hook (installed by installDesktopMcpApps) hooks this registry
  registry.client = client;          // fires the listeners → captureClient
  await client.createSession(server, false);   // wrapped → captureSession
}

/** A desktop chat window target for findChatTarget() and inline views. */
function makeChatTarget(electron: any) {
  const chatWc = electron.__makeWebContents({ getURL: () => 'https://app.test/bob-desktop/index.html' });
  const chatView = {
    webContents: chatWc,
    getBounds: () => ({ x: 10, y: 20, width: 500, height: 400 }),
  };
  const win = {
    isDestroyed: () => false,
    contentView: {
      children: [chatView] as any[],   // the chat view IS a child of the window's contentView
      addChildView(v: any) { this.children.push(v); },
      removeChildView(v: any) { this.children = this.children.filter((c: any) => c !== v); },
    },
  };
  chatWc.getOwnerBrowserWindow = () => win;
  electron.__records.allWebContents.push(chatWc);
  return { chatWc, chatView, win };
}

/** Fire one registered ipcMain handler. */
function fireIpc(electron: any, channel: string, sender: any, message: any): void {
  for (const handler of electron.__records.ipcMainHandlers.get(channel) ?? []) {
    handler({ sender }, message);
  }
}

const callsOf = (spy: any) => spy.mock.calls.map((c: unknown[]) => String(c[0]));
const logged = (spy: any, text: string) => callsOf(spy).some(s => s.includes(text));

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  delete (globalThis as any).__bobPtTestUserData;
  delete (globalThis as any).__bobPtTestDialogResponse;
  if (tmpRoot) { rmSync(tmpRoot, { recursive: true, force: true }); tmpRoot = undefined; }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('installDesktopMcpApps', () => {
  it('stays disabled without the setting (default off)', async () => {
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    expect(logged(logSpy, 'host disabled')).toBe(true);
    expect(electron.__records.ipcMainHandlers.size).toBe(0);
  });

  it('installs the client hook, the protocol and both ipc channels when enabled', async () => {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    expect(logged(logSpy, 'desktop host installed')).toBe(true);
    expect(electron.__records.ipcMainHandlers.has(IPC_CHANNEL)).toBe(true);
    expect(electron.__records.ipcMainHandlers.has('app:message')).toBe(true);
    expect(electron.__records.protocolHandlers.has('bobpt')).toBe(true);
  });
});

describe('session capture and panel opening', () => {
  it('captures sessions via the client hook and opens an INLINE app on a UI tool call', async () => {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const { chatWc, chatView, win } = makeChatTarget(electron);
    const session = makeSession();
    await captureSession(session);
    expect(logged(logSpy, 'captured MCP session for server "srv" (1 total)')).toBe(true);

    const result = await session.callTool('play', { a: 1 });
    expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }], structuredContent: { done: true } });  // passes through

    // an inline WebContentsView was added to the chat window
    await vi.waitFor(() => expect(win.contentView.children.filter(c => c !== chatView)).toHaveLength(1));
    const view = win.contentView.children.find(c => c !== chatView)!;
    expect(view.webContents.__loadedUrl).toMatch(/^bobpt:\/\/panel\/\d+\/index\.html$/);
    // the anchor controller was injected into the chat and asked to anchor the placeholder
    expect(chatWc.__executedSources?.length).toBe(1);
    const anchorMsg = chatWc.__sent.find(s => s.channel === 'app:message' && s.message.type === CHAT_MSG_TYPE && s.message.cmd === 'anchor');
    expect(anchorMsg).toBeTruthy();
    expect(anchorMsg.message.spec).toMatchObject({ toolName: 'play', serverName: 'srv', height: 380 });
    expect(logged(logSpy, 'opened inline "play"')).toBe(true);

    // the View completes the handshake through the preload ipc → tool-input + buffered result
    fireIpc(electron, IPC_CHANNEL, view.webContents, { __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    const posted = view.webContents.__sent.filter(s => s.channel === IPC_CHANNEL).map(s => s.message.cmd);
    expect(posted).toEqual(['tool-input', 'tool-result']);
  });

  it('serves the panel document over bobpt:// and 404s unknown panels', async () => {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const session = makeSession();
    await captureSession(session);
    await session.callTool('play', {});          // window fallback: no chat target
    await vi.waitFor(() => expect(electron.BrowserWindow.__all).toHaveLength(1));
    const win = electron.BrowserWindow.__all[0];
    const url = win.__loadedUrl!;

    const handler = electron.__records.protocolHandlers.get('bobpt')!;
    const panel = await handler({ url });
    expect(panel.status).toBe(200);
    expect(await panel.text()).toContain('window.__MCP_APPS_CONFIG');
    const missing = await handler({ url: 'bobpt://panel/999999/index.html' });
    expect(missing.status).toBe(404);
    const bridge = await handler({ url: 'bobpt://static/appBridge.js' });   // BRIDGE_PATH does not exist under vitest
    expect(bridge.status).toBe(500);
    expect(logged(logSpy, 'opened window "play"')).toBe(true);
  });

  it('warns when the resource is not an HTML app', async () => {
    enableMcpApps();
    const { mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const session = makeSession({ readResource: async () => ({ contents: [{ text: 'x', mimeType: 'text/plain' }] }) });
    await captureSession(session);
    await session.callTool('play', {});
    await vi.waitFor(() => expect(logged(warnSpy, 'is not an HTML app (text/plain)')).toBe(true));
  });

  it('gives every invocation its own app (per-invocation keys)', async () => {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    makeChatTarget(electron);
    const session = makeSession();
    await captureSession(session);
    await session.callTool('play', {});
    await session.callTool('play', {});
    await vi.waitFor(() => {
      const specs = anchorSpecsOf(electron);
      expect(specs).toHaveLength(2);
    });
    const anchorSpecs = anchorSpecsOf(electron);
    expect(anchorSpecs).toEqual(['srv:play', 'srv:play']);   // same tool, two invocations
  });

  it('caps inline apps at five, disposing the oldest', async () => {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const { chatView, win } = makeChatTarget(electron);
    const session = makeSession();
    await captureSession(session);
    for (let i = 0; i < 6; i++) { await session.callTool('play', {}); }
    await vi.waitFor(() => expect(logged(warnSpy, 'inline app cap reached')).toBe(true));
    expect(win.contentView.children.filter(c => c !== chatView).length).toBeLessThanOrEqual(5);
  });
});

describe('relay dispatch through the preload ipc channel', () => {
  async function windowApp(overrides: Record<string, unknown> = {}) {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const session = makeSession(overrides);
    await captureSession(session);
    await session.callTool('play', {});
    await vi.waitFor(() => expect(electron.BrowserWindow.__all).toHaveLength(1));
    const win = electron.BrowserWindow.__all[0];
    const request = (id: number, method: string, params: any) => {
      fireIpc(electron, IPC_CHANNEL, win.webContents, { __bobPtBridge: true, kind: 'request', id, method, params });
    };
    const responses = () => win.webContents.__sent.filter((s: any) => s.channel === IPC_CHANNEL && s.message.kind === 'response').map((s: any) => s.message);
    return { electron, session, win, request, responses };
  }

  it('proxies tools/call on the captured session (raw result preserved)', async () => {
    const { session, request, responses } = await windowApp();
    request(1, 'tools/call', { name: 'play', arguments: { x: 1 } });
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    expect(session.callTool).toBeTruthy();
    expect(responses()[0]).toMatchObject({ id: 1, result: { structuredContent: { done: true } } });
  });

  it('reports missing servers, missing tools and visibility violations', async () => {
    const { request, responses } = await windowApp({ listTools: async () => ({ tools: [
      { name: 'play', _meta: { ui: { resourceUri: 'ui://srv/view' } } },
      { name: 'hidden', _meta: { ui: { resourceUri: 'ui://x', visibility: ['model'] } } },
    ] }) });
    request(1, 'tools/call', { name: 'nope', arguments: {} });     // not in listTools
    request(2, 'tools/call', { name: 'hidden', arguments: {} });    // visibility: model only
    await vi.waitFor(() => expect(responses()).toHaveLength(2));
    const byId = (id: number) => responses().find(r => r.id === id)!;
    expect(byId(1).result.content[0].text).toMatch(/Tool "nope" not found/);
    expect(byId(2).result.content[0].text).toMatch(/not callable by apps/);
  });

  it('wraps session failures as error results', async () => {
    let calls = 0;
    const { request, responses } = await windowApp({ callTool: async () => {
      if (calls++ > 0) { throw new Error('server exploded'); }   // the panel-opening call succeeds
      return { content: [{ type: 'text', text: 'ok' }] };
    } });
    request(1, 'tools/call', { name: 'play', arguments: {} });
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    expect(responses()[0].result).toMatchObject({ isError: true });
    expect(responses()[0].result.content[0].text).toContain('server exploded');
  });

  it('reads and lists resources on the app server', async () => {
    const { request, responses } = await windowApp();
    request(1, 'resources/read', { uri: 'ui://srv/view' });
    request(2, 'resources/list', {});
    request(3, 'resources/templates/list', {});
    await vi.waitFor(() => expect(responses()).toHaveLength(3));
    const byId = (id: number) => responses().find(r => r.id === id)!;
    expect(byId(1).result).toEqual({ contents: [{ text: '<b>app</b>', mimeType: 'text/html' }] });
    expect(byId(2).result).toEqual({ resources: [{ uri: 'ui://r' }] });
    expect(byId(3).result).toEqual({ resourceTemplates: [{ uriTemplate: 'ui://t' }] });
  });

  it('opens links after confirmation and declines on cancel', async () => {
    const { electron, request, responses } = await windowApp();
    (globalThis as any).__bobPtTestDialogResponse = 0;    // "Open"
    request(1, 'open-link', { url: 'https://x.test' });
    await vi.waitFor(() => expect(electron.__records.openedExternal).toEqual(['https://x.test']));

    (globalThis as any).__bobPtTestDialogResponse = 1;    // "Cancel"
    request(2, 'open-link', { url: 'https://y.test' });
    await vi.waitFor(() => expect(responses().some(r => r.error === 'User declined to open the link')).toBe(true));
  });

  it('declines ui/message (no chat manager handle in the main process)', async () => {
    const { request, responses } = await windowApp();
    request(1, 'message', { content: { text: 'hi' } });
    await vi.waitFor(() => expect(responses()).toHaveLength(1));
    expect(responses()[0].error).toBe('Message sending denied');
  });

  it('ignores bridge messages from unknown or destroyed panels', async () => {
    const { electron } = await windowApp();
    const before = electron.__records.allWebContents.flatMap((wc: any) => [...wc.__sent]);
    fireIpc(electron, IPC_CHANNEL, { id: 999999, isDestroyed: () => false }, { __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    fireIpc(electron, IPC_CHANNEL, { id: 1, isDestroyed: () => true }, { __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    expect(electron.__records.allWebContents.flatMap((wc: any) => [...wc.__sent])).toEqual(before);
  });
});

describe('inline view placement and the anchor channel', () => {
  async function inlineApp() {
    enableMcpApps();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const { chatWc, chatView, win } = makeChatTarget(electron);
    const session = makeSession();
    await captureSession(session);
    await session.callTool('play', {});
    await vi.waitFor(() => expect(win.contentView.children.filter(c => c !== chatView)).toHaveLength(1));
    const view = win.contentView.children.find(c => c !== chatView)!;
    return { electron, chatWc, chatView, view, fire: (message: any, sender = chatWc) => fireIpc(electron, 'app:message', sender, message) };
  }

  it('positions the view over the reported rect (offset by the chat view origin)', async () => {
    const { view, fire } = await inlineApp();
    fire({ type: CHAT_MSG_TYPE, cmd: 'rect', inlineId: String(view.webContents.id), rect: { x: 5, y: 10, width: 100, height: 50 } });
    expect(view.__bounds).toEqual({ x: 15, y: 30, width: 100, height: 50 });   // chat view origin (10, 20)
    expect(view.__visible).toBe(true);

    fire({ type: CHAT_MSG_TYPE, cmd: 'rect', inlineId: String(view.webContents.id), rect: null });
    expect(view.__visible).toBe(false);
    fire({ type: CHAT_MSG_TYPE, cmd: 'rect', inlineId: String(view.webContents.id), rect: { x: 0, y: 0, width: 0, height: 50 } });
    expect(view.__visible).toBe(false);
  });

  it('ignores rect reports from a webContents that does not own the placeholder', async () => {
    const { electron, view, fire } = await inlineApp();
    const stranger = electron.__makeWebContents({});
    fire({ type: CHAT_MSG_TYPE, cmd: 'rect', inlineId: String(view.webContents.id), rect: { x: 5, y: 10, width: 100, height: 50 } }, stranger);
    expect(view.__bounds).toBeUndefined();
  });

  it('logs anchored reports and ignores foreign app:message types', async () => {
    const { fire } = await inlineApp();
    fire({ type: 'something-else', cmd: 'rect' });
    fire({ type: CHAT_MSG_TYPE, cmd: 'anchored', inlineId: '7', ordinal: 3, label: 'Ran Play (srv)' });
    expect(logged(logSpy, 'inline app 7 anchored to entry #3 ("Ran Play (srv)")')).toBe(true);
  });
});

describe('chat watchdog', () => {
  it('logs the chat state, wraps chat.send and warns on MCP calls with no captured sessions', async () => {
    enableMcpApps();
    vi.useFakeTimers();
    const { electron, mcpApps } = await fresh();
    mcpApps.installDesktopMcpApps();
    const { chatWc } = makeChatTarget(electron);

    await vi.advanceTimersByTimeAsync(5_100);
    expect(logged(warnSpy, `chat found (webContents ${chatWc.id}); 0 MCP session(s) captured`)).toBe(true);

    // the wrapped send surfaces invisible MCP tool calls (throttled to 1/min)
    chatWc.send('app:message', { type: 'toolCall', usage: { signature: { name: 'mcp__srv__play' } } });
    expect(logged(warnSpy, 'saw MCP tool call "mcp__srv__play" but no session was captured')).toBe(true);
    chatWc.send('app:message', { type: 'toolCall', usage: { signature: { name: 'mcp__srv__other' } } });
    expect(logged(warnSpy, 'saw MCP tool call "mcp__srv__other"')).toBe(false);   // throttled

    // non-MCP traffic passes through untouched
    chatWc.send('app:message', { type: 'toolCall', usage: { signature: { name: 'read_file' } } });
    expect(chatWc.__sent.filter((s: any) => s.message.type === 'toolCall')).toHaveLength(3);
  });
});
