import { describe, it, expect } from 'vitest';
import {
  toolUiResourceUri,
  callableByApp,
  extractStructuredContent,
  buildAppPanelDocument,
} from '../../src/mcp/apps.js';

// Pure parts of the MCP Apps host: tool-metadata extraction, structuredContent
// recovery from Bob's flattened MCP result text, and the panel document that
// bootstraps the bundled official AppBridge.

// ─── toolUiResourceUri ────────────────────────────────────────────────────────

describe('toolUiResourceUri', () => {
  it('reads _meta.ui.resourceUri', () => {
    expect(toolUiResourceUri({ name: 't', _meta: { ui: { resourceUri: 'ui://srv/view' } } }))
      .toBe('ui://srv/view');
  });

  it('reads the deprecated _meta["ui/resourceUri"] format', () => {
    expect(toolUiResourceUri({ name: 't', _meta: { 'ui/resourceUri': 'ui://srv/view' } }))
      .toBe('ui://srv/view');
  });

  it('prefers the new format when both are present', () => {
    expect(toolUiResourceUri({ _meta: { ui: { resourceUri: 'ui://new' }, 'ui/resourceUri': 'ui://old' } }))
      .toBe('ui://new');
  });

  it('rejects non-ui:// URIs and missing metadata', () => {
    expect(toolUiResourceUri({ _meta: { ui: { resourceUri: 'https://example.com' } } })).toBeUndefined();
    expect(toolUiResourceUri({ name: 't' })).toBeUndefined();
    expect(toolUiResourceUri(undefined)).toBeUndefined();
  });
});

// ─── callableByApp ────────────────────────────────────────────────────────────

describe('callableByApp', () => {
  it('defaults to callable when visibility is omitted', () => {
    expect(callableByApp({ _meta: { ui: { resourceUri: 'ui://x' } } })).toBe(true);
    expect(callableByApp({})).toBe(true);
  });

  it('honours the visibility list', () => {
    expect(callableByApp({ _meta: { ui: { visibility: ['model', 'app'] } } })).toBe(true);
    expect(callableByApp({ _meta: { ui: { visibility: ['app'] } } })).toBe(true);
    expect(callableByApp({ _meta: { ui: { visibility: ['model'] } } })).toBe(false);
  });
});

// ─── extractStructuredContent ─────────────────────────────────────────────────

describe('extractStructuredContent', () => {
  it('recovers the trailing JSON appended by Bob for structuredContent', () => {
    // Bob pushes [...textItems, JSON.stringify(structuredContent)].join('  ')
    const text = ['Current weather: Sunny', '{"temperature":72,"conditions":"sunny"}'].join('  ');
    expect(extractStructuredContent(text)).toEqual({ temperature: 72, conditions: 'sunny' });
  });

  it('recovers arrays too', () => {
    expect(extractStructuredContent('done  [1,2,3]')).toEqual([1, 2, 3]);
  });

  it('returns undefined when there is no trailing JSON', () => {
    expect(extractStructuredContent('just text')).toBeUndefined();
    expect(extractStructuredContent('a  b  c')).toBeUndefined();
    expect(extractStructuredContent('')).toBeUndefined();
  });

  it('does not mistake JSON inside the text for structuredContent', () => {
    // The JSON must be the LAST double-space-separated entry.
    expect(extractStructuredContent('{"a":1}  trailing text')).toBeUndefined();
  });
});

// ─── buildAppPanelDocument ───────────────────────────────────────────────────

describe('buildAppPanelDocument', () => {
  const cspSource = 'vscode-webview:';
  const config = {
    appHtml: '<script>alert("hi")</script><b>app</b>',
    hostInfo: { name: 'bob-powertoys', version: '0.1.0' },
    capabilities: { serverTools: {} },
    hostContext: { theme: 'dark' },
    sandbox: 'allow-scripts',
    csp: "default-src 'none'",
    webviewCspSource: cspSource,
  };
  const html = buildAppPanelDocument(config, 'https://webview-cdn.vscode-cdn.net/mcp/appBridge.js', 'My App');

  it('embeds the bridge config safely (closing tags escaped)', () => {
    expect(html).not.toContain('<script>alert("hi")</script>');
    expect(html).toContain('<\\/script>');
    expect(html).toContain('window.__MCP_APPS_CONFIG =');
  });

  it('loads the bundled AppBridge script', () => {
    expect(html).toContain('<script src="https://webview-cdn.vscode-cdn.net/mcp/appBridge.js">');
  });

  it('carries the iframe sandbox and CSP for the bridge to apply', () => {
    const marker = 'window.__MCP_APPS_CONFIG = ';
    const start = html.indexOf(marker) + marker.length;
    const end = html.lastIndexOf(';</scr' + 'ipt>');
    const raw = html.slice(start, end);
    const parsed = JSON.parse(raw.split('<\\/').join('</'));
    expect(parsed.sandbox).toBe('allow-scripts');
    expect(parsed.csp).toBe("default-src 'none'");
    expect(parsed.appHtml).toContain('<b>app</b>');
  });

  it('host document script-src is locked to webviewCspSource (no https: wildcard for scripts)', () => {
    const cspMatch = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    const csp = cspMatch?.[1] ?? '';
    expect(csp).toContain(`script-src 'unsafe-inline' ${cspSource}`);
    // script-src must not widen to https: — other directives may allow https: for the iframe
    expect(csp).not.toMatch(/script-src[^;]*https:/);
  });

  it('escapes the title', () => {
    expect(buildAppPanelDocument(config, 'x', 'a"b')).toContain('<title>a&quot;b</title>');
  });
});

// ─── IDE host flow (registerMcpApps + the relay adapter) ──────────────────────

import { vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';

/** A chat manager whose task exposes exactly the given Bob tools and messages. */
function makeChat(tools: any[], messages: any[] = []) {
  return {
    currentTask: { getTools: () => tools, getMessages: () => messages },
    handleInputMessage: vi.fn(),
  };
}

function makeMcpTool(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mcp__srv__play',
    definer: 'mcp',
    serverName: 'srv',
    toolName: 'play',
    getDefinition: () => ({ name: 'play', _meta: { ui: { resourceUri: 'ui://srv/view' } } }),
    ...overrides,
  };
}

function makeReadResourceTool(result: any = { contents: [{ uri: 'ui://srv/view', mimeType: 'text/html', text: '<b>app</b>' }] }) {
  return {
    id: 'read_mcp_resource',
    call: async (ctx: any) => { ctx.pushResult(JSON.stringify(result)); },
  };
}

describe('IDE MCP Apps host flow', () => {
  let logSpy: MockInstance, warnSpy: MockInstance;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    (globalThis as any).__bobPtTestMessageAnswer = undefined;
  });
  afterEach(() => {
    delete (globalThis as any).__bobPtTestMessageAnswer;
    vi.restoreAllMocks();
  });

  /** Fresh module graph with a registered taskManager serving `chat`. */
  async function fresh(chat: any, config: Record<string, any> = {}) {
    vi.resetModules();
    const { mockConfig } = await import('../__mocks__/vscode.js');
    for (const [k, v] of Object.entries(config)) { mockConfig[k] = v; }
    const utils: any = await import('../../src/utils.js');
    const rawResults: any = await import('../../src/mcp/rawResults.js');
    const apps: any = await import('../../src/mcp/apps.js');
    await utils.registerTaskManager({ taskManager: { getChatManagerByTaskId: () => chat } });

    let willCb: any, didCb: any;
    const source = {
      onToolWillExecute: (cb: any) => { willCb = cb; },
      onToolDidExecute: (cb: any) => { didCb = cb; },
    };
    const extensionUri: any = { fsPath: '/ext', toString: () => 'file:///ext' };
    apps.registerMcpApps(source, extensionUri);
    return { apps, rawResults, vscode: await import('vscode'), fire: { will: (...a: any[]) => willCb(...a), did: (...a: any[]) => didCb(...a) } };
  }

  const callsOf = (spy: MockInstance) => spy.mock.calls.map(c => String(c[0]));
  const logged = (spy: MockInstance, text: string) => callsOf(spy).some(s => s.includes(text));

  it('logs will-execute for MCP tools only, and only when enabled', async () => {
    const disabled = await fresh(makeChat([]));
    disabled.fire.will({ id: 't' }, 'mcp__srv__play', {});
    expect(logged(logSpy, 'will-execute')).toBe(false);

    const enabled = await fresh(makeChat([]), { 'bob-powertoys.mcpApps.enabled': true });
    enabled.fire.will({ id: 't' }, 'mcp__srv__play', {});
    expect(logged(logSpy, 'will-execute mcp__srv__play')).toBe(true);
    enabled.fire.will({ id: 't' }, 'read_file', {});
    expect(logged(logSpy, 'will-execute read_file')).toBe(false);
  });

  it('opens a panel for a UI tool call and delivers input + raw result after the handshake', async () => {
    const tool = makeMcpTool();
    const chat = makeChat([tool, makeReadResourceTool()]);
    const { rawResults, vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });

    // seed the raw MCP result for the call
    const session = { callTool: async () => ({ content: [{ type: 'text', text: 'raw' }], structuredContent: { s: 1 } }) };
    rawResults.captureSession('srv', session);
    await session.callTool('play', { a: 1 });

    fire.did({ id: 't' }, 'mcp__srv__play', { a: 1 }, {});

    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(1));
    const panel = vscode.__records.panels[0];
    expect(panel.title).toBe('MCP App: play');
    expect(panel.webview.html).toContain('window.__MCP_APPS_CONFIG');
    expect(panel.webview.html).toContain('<b>app<\\/b>');   // JSON-embedded with </ escaped
    expect(logged(logSpy, 'raw tool result for t:mcp__srv__play')).toBe(true);

    // the View completes the handshake → tool-input, then the buffered raw result
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    expect(panel.__posted.map(m => m.cmd)).toEqual(['tool-input', 'tool-result']);
    expect(panel.__posted[1].params).toMatchObject({ structuredContent: { s: 1 } });
  });

  it('recovers structuredContent from the flattened chat text when no raw result exists', async () => {
    const tool = makeMcpTool();
    const chat = makeChat([tool, makeReadResourceTool()], [
      { role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'ran it  {"rows": 2}' },
    ]);
    const { vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });

    fire.did({ id: 't' }, 'mcp__srv__play', { a: 1 }, {});
    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(1));
    const panel = vscode.__records.panels[0];
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    expect(panel.__posted[1].params).toMatchObject({ structuredContent: { rows: 2 } });
    expect(logged(logSpy, 'structuredContent recovered')).toBe(true);
  });

  it('does not open a panel for rejected tool calls (isError in the chat history)', async () => {
    const tool = makeMcpTool();
    const chat = makeChat([tool, makeReadResourceTool()], [
      { role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play', isError: true } }, content: 'user rejected' },
    ]);
    const { vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });

    fire.did({ id: 't' }, 'mcp__srv__play', { a: 1 }, {});
    await new Promise(r => setTimeout(r, 50));
    expect(vscode.__records.panels).toHaveLength(0);
    expect(logged(logSpy, 'rejected/errored (isError=true), not opening panel')).toBe(true);
  });

  it('skips opening when the tool is missing, not MCP, has no ui:// resource, or has no server', async () => {
    const { vscode, fire } = await fresh(makeChat([]), { 'bob-powertoys.mcpApps.enabled': true });
    fire.did({ id: 't' }, 'mcp__srv__play', {}, {});                     // no cached tool at all
    await new Promise(r => setTimeout(r, 50));
    expect(vscode.__records.panels).toHaveLength(0);

    const cases = [
      makeMcpTool({ definer: 'builtin' }),                                // not an MCP tool
      makeMcpTool({ getDefinition: () => ({ name: 'play' }) }),           // no ui:// resource
      makeMcpTool({ serverName: undefined, mcpInfo: undefined }),         // no server name
    ];
    for (const tool of cases) {
      const f = await fresh(makeChat([tool]), { 'bob-powertoys.mcpApps.enabled': true });
      f.fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
      await new Promise(r => setTimeout(r, 50));
      expect(vscode.__records.panels).toHaveLength(0);
    }
  });

  it('warns when read_mcp_resource is missing or the resource is not HTML', async () => {
    // a tool message in the history skips the 10x100ms result-lookup retries
    const chat = makeChat([makeMcpTool()], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'done' }]);
    const noReader = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });
    noReader.fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    await vi.waitFor(() => expect(logged(warnSpy, 'read_mcp_resource tool not found')).toBe(true), { timeout: 3000 });

    const plain = makeReadResourceTool({ contents: [{ uri: 'ui://srv/view', mimeType: 'text/plain', text: 'x' }] });
    const chat2 = makeChat([makeMcpTool(), plain], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'done' }]);
    const htmlless = await fresh(chat2, { 'bob-powertoys.mcpApps.enabled': true });
    htmlless.fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    await vi.waitFor(() => expect(logged(warnSpy, 'is not an HTML app (text/plain)')).toBe(true), { timeout: 3000 });
  });

  it('proxies View-initiated tool calls through the live Bob tool (visibility enforced)', async () => {
    const visible = makeMcpTool();
    const hidden = makeMcpTool({ id: 'mcp__srv__secret', toolName: 'secret', getDefinition: () => ({ name: 'secret', _meta: { ui: { resourceUri: 'ui://x', visibility: ['model'] } } }) });
    const callTool = vi.fn(async (ctx: any) => { ctx.pushResult('proxied text  {"p": 9}'); });
    const bobMcp = makeMcpTool({ id: 'mcp__srv__other', toolName: 'other', getDefinition: () => ({ name: 'other' }), call: callTool });
    const chat = makeChat([visible, hidden, bobMcp, makeReadResourceTool()], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'seeded' }]);
    const { vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });

    fire.did({ id: 't' }, 'mcp__srv__play', { a: 1 }, {});
    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(1));
    const panel = vscode.__records.panels[0];
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'notify', method: 'initialized' });

    const request = (id: number, method: string, params: any) =>
      panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'request', id, method, params });
    const responses = () => panel.__posted.filter(m => m.kind === 'response');

    request(1, 'tools/call', { name: 'other', arguments: { x: 1 } });    // allowed
    request(2, 'tools/call', { name: 'secret', arguments: {} });         // visibility violation
    request(3, 'tools/call', { name: 'missing', arguments: {} });        // not on the server
    await vi.waitFor(() => expect(responses()).toHaveLength(3));
    const byId = (id: number) => responses().find(r => r.id === id)!;
    expect(callTool).toHaveBeenCalledWith(expect.objectContaining({ parameters: { x: 1 } }));
    expect(byId(1).result).toMatchObject({ structuredContent: { p: 9 } });
    expect(byId(2).result.content[0].text).toMatch(/not callable by apps/);
    expect(byId(3).result.content[0].text).toMatch(/Tool "missing" not found/);
  });

  it('opens links after confirmation and declines on cancel', async () => {
    const chat = makeChat([makeMcpTool(), makeReadResourceTool()], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'seeded' }]);
    const { vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });
    fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(1));
    const panel = vscode.__records.panels[0];
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'notify', method: 'initialized' });

    (globalThis as any).__bobPtTestMessageAnswer = 'Open';
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'request', id: 1, method: 'open-link', params: { url: 'https://x.test' } });
    await vi.waitFor(() => expect(vscode.__records.openExternal).toEqual(['https://x.test']));

    (globalThis as any).__bobPtTestMessageAnswer = undefined;            // dismissed
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'request', id: 2, method: 'open-link', params: { url: 'https://y.test' } });
    await vi.waitFor(() => {
      const responses = panel.__posted.filter(m => m.kind === 'response');
      expect(responses.some(r => r.error === 'User declined to open the link')).toBe(true);
    });
  });

  it('delivers ui/message into the task conversation, or declines when unreachable', async () => {
    const chat = makeChat([makeMcpTool(), makeReadResourceTool()], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'seeded' }]);
    const { vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });
    fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(1));
    const panel = vscode.__records.panels[0];
    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'notify', method: 'initialized' });

    panel.__msgListeners[0]({ __bobPtBridge: true, kind: 'request', id: 1, method: 'message', params: { content: { text: 'hi bob' } } });
    await vi.waitFor(() => expect(chat.handleInputMessage).toHaveBeenCalled());
    expect(chat.handleInputMessage.mock.calls[0][0]).toBe('hi bob');

    // a chat manager without handleInputMessage declines
    const bare = makeChat([makeMcpTool(), makeReadResourceTool()], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'seeded' }]);
    delete bare.handleInputMessage;
    const bareHost = await fresh(bare, { 'bob-powertoys.mcpApps.enabled': true });
    bareHost.fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    // fresh() re-instantiated the vscode mock — the new panel is in ITS records
    await vi.waitFor(() => expect(bareHost.vscode.__records.panels).toHaveLength(1));
    const panel2 = bareHost.vscode.__records.panels[0];
    panel2.__msgListeners[0]({ __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    panel2.__msgListeners[0]({ __bobPtBridge: true, kind: 'request', id: 1, method: 'message', params: { content: { text: 'x' } } });
    await vi.waitFor(() => {
      const responses = panel2.__posted.filter(m => m.kind === 'response');
      expect(responses.some(r => r.error === 'Message sending denied')).toBe(true);
    });
  });

  it('replaces an existing panel for the same task+tool', async () => {
    const chat = makeChat([makeMcpTool(), makeReadResourceTool()], [{ role: 'tool', toolUsage: { signature: { name: 'mcp__srv__play' } }, content: 'seeded' }]);
    const { vscode, fire } = await fresh(chat, { 'bob-powertoys.mcpApps.enabled': true });
    fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(1));
    const first = vscode.__records.panels[0];

    fire.did({ id: 't' }, 'mcp__srv__play', {}, {});
    await vi.waitFor(() => expect(vscode.__records.panels).toHaveLength(2));
    expect(first.__disposed).toBe(true);   // replaced, old panel disposed
    expect(vscode.__records.panels[1].__disposed).toBe(false);
  });
});
