/**
 * Shared MCP Apps relay — the protocol state machine every host runs.
 *
 * Owns what is identical between the IDE host (src/mcp/apps.ts) and the
 * desktop host (src/desktop/mcpApps.ts):
 *   - the app registry (key → record) and the buffered tool results,
 *   - the spec's ordering rules: `tool-input` exactly once after the View's
 *     `initialized` notification, then `tool-result` (results that arrive
 *     before the View is ready are buffered and flushed right after
 *     `tool-input`),
 *   - the bridge relay dispatch: requests (tools/call, resources/read, …)
 *     and notifications (initialized, log) are routed to the host's
 *     environment adapter, responses are posted back with the request id.
 *
 * The host supplies two things: a `post()` that delivers a message to the
 * bridge inside its panel (webview postMessage / webContents.send) and a
 * `target` implementing the environment-specific half of each relay method
 * (proxying a tool call, reading a resource, confirming + opening a link,
 * delivering a chat message). See McpAppRelayTarget.
 */

import { safeJson, type RelayMessage, type ToolResultParams } from './appShared.js';

/** One hosted app. `handle` and `host` are opaque to the relay (panel / window, task env, …). */
export interface McpAppRecord {
  key: string;
  serverName: string;
  toolName: string;
  resourceUri: string;
  definition: unknown;
  /** Tool call arguments — sent to the View as tool-input. */
  args: Record<string, any>;
  /** Opaque host handle for the panel (WebviewPanel, BrowserWindow, …). */
  handle: any;
  /** Opaque host payload (IDE: the task env). */
  host?: any;
  /** View completed the initialize handshake (tool-input was sent). */
  viewReady: boolean;
  /** Last ui/update-model-context payload (not yet surfaced to the model). */
  modelContext?: unknown;
}

/** Environment-specific half of the relay — implemented by each host. */
export interface McpAppRelayTarget {
  /** Proxy a View-initiated tools/call to the app's server (visibility enforced by the host). */
  callTool(app: McpAppRecord, toolName: string, args: Record<string, any>): Promise<any>;
  /** resources/read on the app's server. */
  readResource(app: McpAppRecord, uri: string): Promise<any>;
  /** resources/list on the app's server. */
  listResources(app: McpAppRecord): Promise<any>;
  /** resources/templates/list on the app's server. */
  listResourceTemplates(app: McpAppRecord): Promise<any>;
  /** Open an external link (the shared dispatch already validated the URL scheme). */
  openLink(app: McpAppRecord, url: string): Promise<void>;
  /** Deliver a chat message (spec ui/message). Return false when unsupported. */
  sendToChat(app: McpAppRecord, text: string): Promise<boolean> | boolean;
  /** Optional hook on ui/update-model-context (the payload is stored on the record either way). */
  onModelContext?(app: McpAppRecord, params: unknown): void;
  /** View log notification. */
  log(app: McpAppRecord, params: unknown): void;
}

export interface McpAppRelayOptions {
  target: McpAppRelayTarget;
  /** Deliver a relay message to the bridge inside the app's panel. */
  post(app: McpAppRecord, message: RelayMessage): void;
  /** Host logger (console mirror; the desktop main process also logs to ~/.bob/powertoys/desktop.log). */
  log(message: string, ...args: unknown[]): void;
}

export class McpAppRelay {
  private readonly apps = new Map<string, McpAppRecord>();
  /** key → tool-result params that arrived before the View was ready. */
  private readonly pendingResults = new Map<string, ToolResultParams>();
  private readonly target: McpAppRelayTarget;
  private readonly post: (app: McpAppRecord, message: RelayMessage) => void;
  private readonly log: (message: string, ...args: unknown[]) => void;

  constructor(options: McpAppRelayOptions) {
    this.target = options.target;
    this.post = options.post;
    this.log = options.log;
  }

  /** The registered app for `key`, if any. */
  get(key: string): McpAppRecord | undefined {
    return this.apps.get(key);
  }

  /** Register (or replace) the app for its key. The host disposes the previous panel itself. */
  register(app: McpAppRecord): void {
    this.apps.set(app.key, app);
  }

  /** Remove `app` — no-op when another record has replaced it at the same key. */
  forget(app: McpAppRecord): void {
    if (this.apps.get(app.key) === app) {
      this.apps.delete(app.key);
      this.pendingResults.delete(app.key);
    }
  }

  /** A new tool call of the same app supersedes any stale buffered result. */
  beginToolCall(key: string): void {
    this.pendingResults.delete(key);
  }

  /**
   * The View completed the initialize handshake: send tool-input (exactly
   * once, spec order), then flush the buffered tool-result if the tool call
   * has already completed.
   */
  onInitialized(app: McpAppRecord): void {
    app.viewReady = true;
    this.log(`MCP Apps (${app.toolName}): View initialized, sending tool-input`, {
      keys: Object.keys(app.args),
      preview: safeJson(app.args, 300),
    });
    this.post(app, { __bobPtBridge: true, kind: 'command', cmd: 'tool-input', params: { arguments: app.args } });

    const pending = this.pendingResults.get(app.key);
    if (pending) {
      this.pendingResults.delete(app.key);
      this.log(`MCP Apps (${app.toolName}): flushing buffered tool-result`);
      this.post(app, { __bobPtBridge: true, kind: 'command', cmd: 'tool-result', params: pending });
    }
  }

  /**
   * Deliver the completed tool call's result to the View as tool-result.
   * Buffered (and sent after tool-input) when the View is not ready yet —
   * including when the panel has not even been created, since the ui://
   * resource may still be being fetched.
   */
  deliverResult(key: string, params: ToolResultParams): void {
    const app = this.apps.get(key);
    if (app?.viewReady) {
      this.post(app, { __bobPtBridge: true, kind: 'command', cmd: 'tool-result', params });
    } else {
      this.pendingResults.set(key, params);
    }
  }

  /** Dispatch one bridge message (request or notify) from the app's panel. */
  handleBridgeMessage(app: McpAppRecord, data: any): void {
    if (!data || data.__bobPtBridge !== true) { return; }
    try {
      if (data.kind === 'request') {
        this.handleRequest(app, data.method, data.params).then(
          (result) => this.post(app, { __bobPtBridge: true, kind: 'response', id: data.id, result }),
          (err) => this.post(app, {
            __bobPtBridge: true, kind: 'response', id: data.id,
            error: String((err as any)?.message ?? err),
          }),
        );
      } else if (data.kind === 'notify') {
        this.handleNotify(app, data.method, data.params);
      }
    } catch (e) {
      if (data.kind === 'request') {
        this.post(app, { __bobPtBridge: true, kind: 'response', id: data.id, error: String(e) });
      }
    }
  }

  private async handleRequest(app: McpAppRecord, method: string, params: any): Promise<any> {
    switch (method) {
      case 'tools/call': {
        if (typeof params?.name !== 'string') { throw new Error('name is required'); }
        return this.target.callTool(app, params.name, params?.arguments ?? {});
      }

      case 'resources/read': {
        if (typeof params?.uri !== 'string') { throw new Error('uri is required'); }
        return this.target.readResource(app, params.uri);
      }

      case 'resources/list':
        return this.target.listResources(app);

      case 'resources/templates/list':
        return this.target.listResourceTemplates(app);

      case 'open-link': {
        const url = params?.url;
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) { throw new Error('Invalid URL'); }
        await this.target.openLink(app, url);
        return {};
      }

      case 'message': {
        const text = params?.content?.text;
        if (typeof text !== 'string') { throw new Error('Invalid message format'); }
        if (!await this.target.sendToChat(app, text)) { throw new Error('Message sending denied'); }
        return {};
      }

      case 'update-model-context':
        app.modelContext = params;
        this.target.onModelContext?.(app, params);
        return {};

      case 'download-file':
        throw new Error('File downloads are not supported by this host yet');

      default:
        throw new Error(`Unsupported bridge method: ${method}`);
    }
  }

  private handleNotify(app: McpAppRecord, method: string, params: any): void {
    switch (method) {
      case 'initialized':
        this.onInitialized(app);
        break;
      case 'log':
        this.target.log(app, params);
        break;
      default:
        break;
    }
  }
}
