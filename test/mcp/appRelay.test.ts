import { describe, it, expect, vi } from 'vitest';
import { McpAppRelay, type McpAppRecord, type McpAppRelayTarget } from '../../src/mcp/appRelay.js';

function makeHarness() {
  const posted: Array<{ app: McpAppRecord; message: any }> = [];
  const logs: string[] = [];
  const target: McpAppRelayTarget = {
    callTool: vi.fn(async () => ({ ok: 1 })),
    readResource: vi.fn(async () => ({ contents: [{ text: 'r' }] })),
    listResources: vi.fn(async () => ({ resources: [1] })),
    listResourceTemplates: vi.fn(async () => ({ resourceTemplates: [2] })),
    openLink: vi.fn(async () => {}),
    sendToChat: vi.fn(async () => true),
    log: vi.fn(),
  };
  const relay = new McpAppRelay({
    target,
    post: (app, message) => posted.push({ app, message }),
    log: (msg, ...args) => logs.push(`${msg} ${args.map(a => JSON.stringify(a)).join('')}`),
  });
  return { relay, posted, logs, target };
}

function makeApp(key = 'srv:tool'): McpAppRecord {
  return {
    key, serverName: 'srv', toolName: 'tool', resourceUri: 'ui://x',
    definition: {}, args: { a: 1 }, handle: {}, viewReady: false,
  };
}

describe('McpAppRelay registry', () => {
  it('registers, gets, and forgets by identity', () => {
    const { relay } = makeHarness();
    const app = makeApp();
    relay.register(app);
    expect(relay.get('srv:tool')).toBe(app);
    expect(relay.get('nope')).toBeUndefined();

    // a replaced record protects its successor from a stale forget()
    const successor = makeApp();
    relay.register(successor);
    relay.forget(app);
    expect(relay.get('srv:tool')).toBe(successor);
    relay.forget(successor);
    expect(relay.get('srv:tool')).toBeUndefined();
  });
});

describe('McpAppRelay ordering rules', () => {
  it('sends tool-input exactly once on initialized, then flushes a buffered result', () => {
    const { relay, posted } = makeHarness();
    const app = makeApp();
    relay.register(app);

    // result completed before the View finished initializing → buffered
    relay.deliverResult('srv:tool', { content: ['done'] });
    expect(posted).toHaveLength(0);

    relay.onInitialized(app);
    expect(app.viewReady).toBe(true);
    expect(posted.map(p => p.message.cmd)).toEqual(['tool-input', 'tool-result']);
    expect(posted[0].message.params).toEqual({ arguments: { a: 1 } });
    expect(posted[1].message.params).toEqual({ content: ['done'] });

    // results after init are delivered immediately
    relay.deliverResult('srv:tool', { content: ['later'] });
    expect(posted[2].message.cmd).toBe('tool-result');
  });

  it('beginToolCall drops a stale buffered result', () => {
    const { relay, posted } = makeHarness();
    const app = makeApp();
    relay.register(app);
    relay.deliverResult('srv:tool', { content: ['stale'] });
    relay.beginToolCall('srv:tool');
    relay.onInitialized(app);
    expect(posted.map(p => p.message.cmd)).toEqual(['tool-input']);  // no flush
  });

  it('buffers results for keys without a registered app too', () => {
    const { relay, posted } = makeHarness();
    relay.deliverResult('unknown:yet', { content: ['early'] });
    const app = makeApp('unknown:yet');
    relay.register(app);
    relay.onInitialized(app);
    expect(posted[1].message.params).toEqual({ content: ['early'] });
  });
});

describe('McpAppRelay bridge message dispatch', () => {
  it('ignores non-bridge messages', () => {
    const { relay, posted } = makeHarness();
    const app = makeApp();
    relay.handleBridgeMessage(app, { kind: 'request', method: 'tools/call' });        // no __bobPtBridge
    relay.handleBridgeMessage(app, null);
    expect(posted).toHaveLength(0);
  });

  it('dispatches every request method and answers with the request id', async () => {
    const { relay, posted, target } = makeHarness();
    const app = makeApp();

    const cases: Array<[string, any, () => void]> = [
      ['tools/call', { name: 'other', arguments: { x: 1 } }, () => expect(target.callTool).toHaveBeenCalledWith(app, 'other', { x: 1 })],
      ['resources/read', { uri: 'ui://r' }, () => expect(target.readResource).toHaveBeenCalledWith(app, 'ui://r')],
      ['resources/list', {}, () => expect(target.listResources).toHaveBeenCalledWith(app)],
      ['resources/templates/list', {}, () => expect(target.listResourceTemplates).toHaveBeenCalledWith(app)],
      ['open-link', { url: 'https://x.test' }, () => expect(target.openLink).toHaveBeenCalledWith(app, 'https://x.test')],
      ['message', { content: { text: 'hi' } }, () => expect(target.sendToChat).toHaveBeenCalledWith(app, 'hi')],
      ['update-model-context', { payload: 1 }, () => expect(app.modelContext).toEqual({ payload: 1 })],
    ];
    for (const [method, params] of cases) {
      relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 77, method, params });
    }
    await vi.waitFor(() => expect(posted.filter(p => p.message.kind === 'response')).toHaveLength(cases.length));
    for (const r of posted.filter(p => p.message.kind === 'response')) {
      expect(r.message.id).toBe(77);
      expect(r.message.error).toBeUndefined();
    }
  });

  it('rejects invalid requests with an error response', async () => {
    const { relay, posted } = makeHarness();
    const app = makeApp();

    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 1, method: 'tools/call', params: {} });
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 2, method: 'resources/read', params: {} });
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 3, method: 'open-link', params: { url: 'file:///etc' } });
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 4, method: 'message', params: { content: {} } });
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 5, method: 'download-file', params: {} });
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 6, method: 'nope/unknown', params: {} });

    await vi.waitFor(() => expect(posted.filter(p => p.message.kind === 'response')).toHaveLength(6));
    const errors = posted.filter(p => p.message.kind === 'response').map(p => p.message.error);
    expect(errors[0]).toMatch(/name is required/);
    expect(errors[1]).toMatch(/uri is required/);
    expect(errors[2]).toMatch(/Invalid URL/);
    expect(errors[3]).toMatch(/Invalid message format/);
    expect(errors[4]).toMatch(/not supported/);
    expect(errors[5]).toMatch(/Unsupported bridge method/);
  });

  it('answers with the error message when the target rejects', async () => {
    const { relay, posted, target } = makeHarness();
    (target.sendToChat as any).mockResolvedValue(false);
    const app = makeApp();
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 9, method: 'message', params: { content: { text: 'no' } } });
    await vi.waitFor(() => expect(posted.some(p => p.message.error === 'Message sending denied')).toBe(true));

    (target.callTool as any).mockRejectedValue(new Error('boom'));
    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 10, method: 'tools/call', params: { name: 't' } });
    await vi.waitFor(() => expect(posted.some(p => p.message.error === 'boom')).toBe(true));
  });

  it('routes notifications: initialized and log', () => {
    const { relay, posted, target } = makeHarness();
    const app = makeApp();
    relay.register(app);

    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'notify', method: 'log', params: { level: 'info' } });
    expect(target.log).toHaveBeenCalledWith(app, { level: 'info' });

    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'notify', method: 'initialized' });
    expect(posted[0].message.cmd).toBe('tool-input');

    relay.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'notify', method: 'something-else' });
    expect(posted).toHaveLength(1);
  });

  it('invokes the optional onModelContext hook', async () => {
    const { relay, posted } = makeHarness();
    const seen: unknown[] = [];
    const relay2 = new McpAppRelay({
      target: {
        callTool: async () => ({}), readResource: async () => ({}), listResources: async () => ({}),
        listResourceTemplates: async () => ({}), openLink: async () => {}, sendToChat: async () => true,
        log: () => {}, onModelContext: (app, params) => seen.push(params),
      },
      post: (app, message) => posted.push({ app, message }),
      log: () => {},
    });
    const app = makeApp();
    relay2.handleBridgeMessage(app, { __bobPtBridge: true, kind: 'request', id: 5, method: 'update-model-context', params: { p: 1 } });
    await vi.waitFor(() => expect(seen).toEqual([{ p: 1 }]));
  });
});
