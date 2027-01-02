/**
 * MCP Apps support for Bob — IDE host integration on top of the official SDK.
 *
 * Bob has no native support for MCP Apps (SEP-1865, spec 2026-01-26,
 * extension id `io.modelcontextprotocol/ui`): zero occurrences of the
 * `ui://` scheme or `text/html;profile=mcp-app` in its bundle, and its chat
 * webview is a closed React bundle that cannot host interactive iframes.
 *
 * Architecture:
 *
 *   ┌────────────────────────── WebviewPanel (ours) ─────────────────────────┐
 *   │  out/mcp/appBridge.js — official `AppBridge` from                       │
 *   │  @modelcontextprotocol/ext-apps/app-bridge (bundled by esbuild.js,      │
 *   │  runs WITHOUT an MCP client) + sandboxed View iframe (srcdoc = the      │
 *   │  ui:// resource HTML, desktop-host path of the spec)                    │
 *   └───────────────▲───────────────────────────────────┬─────────────────────┘
 *                   │ acquireVsCodeApi() relay           │ PostMessageTransport
 *                   │ (request/response/command/notify)  │ (JSON-RPC 2.0)
 *   ┌───────────────┴───────────────────────────────────▼─────────────────────┐
 *   │  this module (extension host) — Bob integration:                        │
 *   │   - discovery: tool.getDefinition()._meta.ui.resourceUri (bJ class)     │
 *   │   - capture: source.onToolWillExecute (args) / onToolDidExecute (done)  │
 *   │   - resources: Bob's read_mcp_resource / list_mcp_resources tools       │
 *   │   - tools/call proxy: live bJ instances via tool.call() (restart +      │
 *   │     elicitation handling inherited), visibility: ["app"] enforced       │
 *   │   - ui/message → chatManager.handleInputMessage                          │
 *   └──────────────────────────────────────────────────────────────────────────┘
 *
 * The protocol half (relay ordering, bridge dispatch, panel document, pure
 * metadata helpers) is shared with the Bob Desktop host in
 * src/desktop/mcpApps.ts — see src/mcp/appShared.ts and src/mcp/appRelay.ts.
 * This module is only the IDE/Bob glue.
 *
 * Ordering note: the tool call and the View bootstrap (resource read, panel
 * creation, iframe load, initialize handshake) run concurrently, and the tool
 * usually finishes first. Tool results that arrive before the View sends
 * `initialized` are therefore buffered by the shared relay and flushed right
 * after `tool-input` (spec order: tool-input, then tool-result).
 *
 * Known limitations (see DEVELOPMENT.md "MCP Apps host"):
 * - Bob does not negotiate the `io.modelcontextprotocol/ui` extension with
 *   servers, so strictly conforming servers may hide their UI metadata.
 * - `read_mcp_resource` drops the resource `_meta` (CSP domains), so the
 *   View iframe gets a permissive default CSP instead of the declared one.
 * - Tool results reach us through Bob's flattened text, so
 *   `structuredContent` is recovered heuristically (and may be lost if Bob
 *   truncates the stored tool message).
 * - Tools with `visibility: ["app"]` remain visible to the model (Bob does
 *   not filter them); we do enforce visibility for View-initiated calls.
 * - `ui/download-file` is not supported yet.
 */

import * as vscode from 'vscode';
import { getTaskManager, findTaskChatManager, getBobTool } from '../utils.js';
import { logger } from '../logger.js';
import { takeRawResult } from './rawResults.js';
import {
  VIEW_IFRAME_SANDBOX, VIEW_IFRAME_CSP, appKey, buildAppPanelDocument, callableByApp,
  extractStructuredContent, normalizeArgs, rawToParams, safeJson, toolUiResourceUri,
  type BridgeConfig,
} from './appShared.js';
import { McpAppRelay, type McpAppRecord, type McpAppRelayTarget } from './appRelay.js';

// Re-exported for tests and downstream consumers — the pure helpers now live
// in the shared core (appShared.ts).
export { toolUiResourceUri, callableByApp, extractStructuredContent, buildAppPanelDocument } from './appShared.js';

/** How many times / how often to look for the tool message in the chat history. */
const RESULT_LOOKUP_ATTEMPTS = 10;
const RESULT_LOOKUP_DELAY_MS = 100;

/** True when the MCP Apps host is enabled (read at call time). */
export function mcpAppsEnabled(): boolean {
  return vscode.workspace.getConfiguration('bob-powertoys').get<boolean>('mcpApps.enabled', false);
}

// ─── IDE app records ──────────────────────────────────────────────────────────

/** IDE-specific payload kept on the shared record's `host`. */
interface IdeAppHost {
  /** Task the tool call belongs to (env.id from onToolWillExecute). */
  taskId: string;
  /** Live task env — forwarded to Bob's MCP tools when proxying calls. */
  env: any;
  /** MCP tool id (`mcp__<server>__<tool>`). */
  toolId: string;
}

// ─── Registration ─────────────────────────────────────────────────────────────

/**
 * Register the MCP Apps host hooks:
 *   - onToolWillExecute: detect UI-decorated tool calls, drop stale results.
 *   - onToolDidExecute: deliver the tool result to the View (buffered until
 *     the View is initialized) and open the app panel (the tool itself runs
 *     normally).
 *
 * @param extensionUri  Needed to resolve the bundled bridge script.
 */
export function registerMcpApps(source: any, extensionUri: vscode.Uri): void {
  source.onToolWillExecute((env: any, toolId: string, _args: Record<string, any>) => {
    if (!mcpAppsEnabled()) { return; }
    // A new call of the same tool supersedes any stale buffered result.
    relay.beginToolCall(appKey(env?.id, toolId));
    if (toolId.startsWith('mcp__')) {
      logger.log(`MCP Apps: will-execute ${toolId}`);
    }
    // Panel is opened only after approval+execution (onToolDidExecute below).
  });

  source.onToolDidExecute((env: any, toolId: string, args: Record<string, any>, meta: any) => {
    if (!mcpAppsEnabled()) { return; }
    // Check for cancellation first. If the user rejected the tool call Bob
    // never reached the MCP server, so we must not open the panel.
    // deliverToolResult returns true when the call was cancelled.
    deliverToolResult(env, toolId, args, meta).then((cancelled) => {
      if (cancelled) { return; }
      // Open the panel then re-deliver (deliverToolResult already buffered the
      // result if the panel isn't ready yet, so the second call is a no-op for
      // any app that opened quickly; for the common case where the panel is
      // new, the result is buffered and flushed when the View initialises).
      maybeOpenApp(env, toolId, args, extensionUri).catch((e) => {
        logger.warn('MCP Apps: failed to open app panel', e);
      });
    }).catch((e) => {
      logger.warn('MCP Apps: failed to handle tool result', e);
    });
  });
}

// ─── Shared relay: IDE adapter ────────────────────────────────────────────────

function postToBridge(app: McpAppRecord, message: unknown): void {
  try {
    void app.handle?.webview.postMessage(message);
  } catch { /* panel disposed */ }
}

const ideTarget: McpAppRelayTarget = {
  callTool: (app, toolName, args) => proxyToolCall(app, toolName, args),
  readResource: (app, uri) => callReadMcpResource((app.host as IdeAppHost).env, app.serverName, uri),
  listResources: (app) => callResourceListTool((app.host as IdeAppHost).env, 'list_mcp_resources', app.serverName),
  listResourceTemplates: (app) => callResourceListTool((app.host as IdeAppHost).env, 'list_mcp_resource_templates', app.serverName),
  openLink: async (app, url) => {
    const answer = await vscode.window.showInformationMessage(
      `The MCP app "${app.toolName}" wants to open:\n${url}`,
      { modal: true },
      'Open',
    );
    if (answer !== 'Open') { throw new Error('User declined to open the link'); }
    await vscode.env.openExternal(vscode.Uri.parse(url));
  },
  sendToChat: (app, text) => trySendToChat(app, text),
  onModelContext: undefined, // stored on the record by the shared relay; not surfaced yet
  log: (app, params) => logger.log(`MCP Apps (${app.toolName}):`, params ?? ''),
};

const relay = new McpAppRelay({ target: ideTarget, post: postToBridge, log: logger.log });

// ─── Panel lifecycle ──────────────────────────────────────────────────────────

/** Open an app panel when the called tool declares a ui:// resource. */
async function maybeOpenApp(env: any, toolId: string, args: Record<string, any>, extensionUri: vscode.Uri): Promise<void> {
  const tool = getBobTool(env?.id, toolId);
  if (!tool || tool.definer !== 'mcp') { return; }

  const definition = tool.getDefinition?.();
  const resourceUri = toolUiResourceUri(definition);
  if (!resourceUri) { return; }

  const serverName = tool.serverName ?? tool.mcpInfo?.serverName;
  const toolName = tool.toolName ?? tool.mcpInfo?.toolName ?? toolId;
  if (!serverName) { return; }

  // Fetch the ui:// resource through Bob's own read_mcp_resource tool so we
  // inherit its session restart handling. The result is
  // JSON.stringify({ contents: [{ uri, mimeType, text }] }).
  const resource = await callReadMcpResource(env, serverName, resourceUri);
  const content = resource?.contents?.find((c: any) => typeof c?.text === 'string');
  if (!content || typeof content.mimeType !== 'string' || !content.mimeType.startsWith('text/html')) {
    logger.warn(`MCP Apps: resource ${resourceUri} on "${serverName}" is not an HTML app (${content?.mimeType ?? 'no content'})`);
    return;
  }

  openAppPanel({
    key: appKey(env.id, toolId),
    serverName,
    toolName,
    resourceUri,
    definition,
    args: normalizeArgs(args),
    handle: undefined as any,
    host: { taskId: env.id, env, toolId } satisfies IdeAppHost,
    viewReady: false,
    modelContext: undefined,
  }, content.text as string, extensionUri);
}

/** Create (or replace) the panel hosting an app and wire the bridge relay. */
function openAppPanel(app: McpAppRecord, appHtml: string, extensionUri: vscode.Uri): void {
  const existing = relay.get(app.key);
  if (existing) { existing.handle.dispose(); }

  const title = `MCP App: ${app.toolName}`;
  const panel = vscode.window.createWebviewPanel(
    'bobPowerToysMcpApp',
    title,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'out')] },
  );

  const config: BridgeConfig = {
    appHtml: appHtml as string,
    hostInfo: { name: 'bob-powertoys', version: '0.1.0' },
    capabilities: {
      serverTools: {},
      serverResources: {},
      logging: {},
      openLinks: {},
    },
    hostContext: {
      theme: vscode.window.activeColorTheme?.kind === vscode.ColorThemeKind.Light ? 'light' : 'dark',
      displayMode: 'inline',
      platform: 'desktop',
      locale: vscode.env.language,
      toolInfo: { tool: app.definition },
    },
    sandbox: VIEW_IFRAME_SANDBOX,
    csp: VIEW_IFRAME_CSP,
    webviewCspSource: panel.webview.cspSource,
  };
  const bridgeScript = panel.webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'out', 'mcp', 'appBridge.js'));
  panel.webview.html = buildAppPanelDocument(config, bridgeScript.toString(), title);

  app.handle = panel;
  relay.register(app);

  panel.webview.onDidReceiveMessage((data: any) => {
    relay.handleBridgeMessage(app, data);
  });

  panel.onDidDispose(() => {
    relay.forget(app);
  });

  logger.log(`MCP Apps: opened "${app.toolName}" from server "${app.serverName}" (${app.resourceUri}, ${appHtml.length} chars)`);
}

// ─── Host → View: tool result delivery ────────────────────────────────────────

/**
 * Read the completed tool call's result and hand it to the shared relay as
 * tool-result (buffered there until the View is ready). Returns true when the
 * call was cancelled (user rejected) so the caller skips opening the panel.
 */
async function deliverToolResult(env: any, toolId: string, args: Record<string, any>, meta: any): Promise<boolean> {
  const taskId = meta?.taskId ?? env?.id;
  const key = appKey(taskId, toolId);

  // Only tools that declare a ui:// resource are relevant (avoid buffering everything).
  const bobTool = getBobTool(taskId, toolId);
  if (!toolUiResourceUri(bobTool?.getDefinition?.())) { return false; }

  // Preferred: the raw MCP result (structuredContent and _meta intact).
  // A cancelled call never reaches the MCP server, so there is no raw result.
  const raw = takeRawFor(bobTool, args);
  if (raw) {
    logger.log(`MCP Apps: raw tool result for ${key}: structuredContent ${raw.structuredContent !== undefined ? 'present' : 'absent'}`);
    relay.deliverResult(key, rawToParams(raw));
    return false;
  }

  // Fallback: Bob's flattened text. The tool message may not be in the chat history yet when the hook fires.
  let msg: { content: string; isError: boolean } | undefined;
  for (let attempt = 0; attempt < RESULT_LOOKUP_ATTEMPTS; attempt++) {
    msg = readLastToolMessage(taskId, toolId);
    if (msg !== undefined) { break; }
    await new Promise((resolve) => setTimeout(resolve, RESULT_LOOKUP_DELAY_MS));
  }
  if (msg === undefined) {
    logger.warn(`MCP Apps: no tool result found in chat history for ${key}`);
    return false;
  }

  // Bob marks rejected tool calls as isError in the tool message signature.
  if (msg.isError) {
    logger.log(`MCP Apps: tool call ${key} was rejected/errored (isError=true), not opening panel`);
    return true;
  }

  const { content: text } = msg;
  const structuredContent = extractStructuredContent(text);
  logger.log(
    `MCP Apps: tool result for ${key}: ${text.length} chars, ` +
    `structuredContent ${structuredContent !== undefined ? 'recovered' : 'NOT recovered'}, ` +
    `text=${safeJson(text, 300)}`,
  );

  relay.deliverResult(key, {
    content: [{ type: 'text', text }],
    ...(structuredContent !== undefined && { structuredContent }),
  });
  return false;
}

function takeRawFor(tool: any, args: unknown): any {
  const server = tool?.serverName ?? tool?.mcpInfo?.serverName;
  const name = tool?.toolName ?? tool?.mcpInfo?.toolName;
  return server && name ? takeRawResult(server, name, args) : undefined;
}

/**
 * Read the result text of the last tool message for `toolId` on a task.
 * Bob flattens MCP results to text (see module header), so this is the same
 * string the model sees.
 */
function readLastToolMessage(taskId: string, toolId: string): { content: string; isError: boolean } | undefined {
  const tm = getTaskManager();
  const cm = tm ? findTaskChatManager(tm, taskId) : null;
  const messages = cm?.currentTask?.getMessages?.() ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'tool' && m?.toolUsage?.signature?.name === toolId && typeof m.content === 'string') {
      return { content: m.content, isError: m.toolUsage?.signature?.isError === true };
    }
  }
  return undefined;
}

// ─── Server proxying through Bob's MCP tools ──────────────────────────────────

/**
 * Call Bob's built-in `read_mcp_resource` tool. Returns the parsed JSON
 * result (`{ contents: [...] }`) or undefined on failure.
 */
async function callReadMcpResource(env: any, serverName: string, uri: string): Promise<any> {
  const tool = getBobTool(env?.id, 'read_mcp_resource');
  if (!tool) {
    logger.warn('MCP Apps: read_mcp_resource tool not found in current task');
    return undefined;
  }
  return callToolForJson(tool, env, { server: serverName, uri });
}

/**
 * Call Bob's `list_mcp_resources` / `list_mcp_resource_templates` tools
 * scoped to the app's server. Returns the parsed JSON result.
 */
async function callResourceListTool(env: any, toolId: 'list_mcp_resources' | 'list_mcp_resource_templates', serverName: string): Promise<any> {
  const tool = getBobTool(env?.id, toolId);
  if (!tool) { throw new Error(`${toolId} tool not found in current task`); }
  return (await callToolForJson(tool, env, { server: serverName })) ?? { resources: [] };
}

/** Call a Bob MCP tool whose result is JSON, collecting and parsing it. */
async function callToolForJson(tool: any, env: any, parameters: Record<string, any>): Promise<any> {
  let text: string | undefined;
  let fullOutput: string | undefined;

  await tool.call({
    env,
    parameters,
    pushResult: (t: string) => { text ??= t; },
    pushError: (t: string) => { logger.warn(`MCP Apps: ${tool.id ?? 'tool'} failed: ${t}`); },
    setMetadata: () => { /* not needed */ },
    // Bob calls this with the COMPLETE output when it exceeds its limit
    // (2000 lines / 50 KB) and then truncates the text it pushes. Capture the
    // full output here; returning a truthy value stops Bob from writing it to disk.
    saveToolOutput: async (full: string) => {
      fullOutput = full;
      return 'bob-powertoys://captured';
    },
  });

  const raw = fullOutput ?? text;
  if (raw === undefined) { return undefined; }
  if (fullOutput === undefined && raw.includes('Output truncated')) {
    logger.warn(`MCP Apps: ${tool.id ?? 'tool'} output truncated and not captured`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Proxy a View-initiated `tools/call` to the originating server through the
 * live MCP tool instance (inherits Bob's restart + elicitation handling).
 * Enforces the spec's `visibility: ["app"]` rule.
 */
async function proxyToolCall(app: McpAppRecord, toolName: string, args: Record<string, any>): Promise<any> {
  const host = app.host as IdeAppHost;
  const tm = getTaskManager();
  const cm = tm ? findTaskChatManager(tm, host.taskId) : null;
  const tools = cm?.currentTask?.getTools?.() ?? [];
  const tool = tools.find((t: any) =>
    t?.definer === 'mcp' &&
    (t.mcpInfo?.serverName ?? t.serverName) === app.serverName &&
    (t.mcpInfo?.toolName ?? t.toolName) === toolName);

  if (!tool) {
    return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" not found on server "${app.serverName}".` }] };
  }
  if (!callableByApp(tool.getDefinition?.())) {
    return { isError: true, content: [{ type: 'text', text: `Tool "${toolName}" is not callable by apps (visibility).` }] };
  }

  let text: string | undefined;
  let fullOutput: string | undefined;
  let isError = false;
  await tool.call({
    env: host.env,
    parameters: args,
    pushResult: (t: string) => { text ??= t; },
    pushError: (t: string) => { isError = true; text ??= t; },
    setMetadata: () => { /* not needed */ },
    // Same capture as callToolForJson, in case Bob truncates a large result.
    saveToolOutput: async (full: string) => {
      fullOutput = full;
      return 'bob-powertoys://captured';
    },
  });

  const rawResult = takeRawFor(tool, args);
  if (rawResult) { return rawToParams(rawResult); }

  const raw = fullOutput ?? text;
  const structuredContent = raw !== undefined ? extractStructuredContent(raw) : undefined;
  return {
    isError: isError || undefined,
    content: raw !== undefined ? [{ type: 'text', text: raw }] : [],
    ...(structuredContent !== undefined && { structuredContent }),
  };
}

/**
 * Best-effort delivery of a View message into the task's conversation
 * (spec `ui/message`). Returns false when the chat manager is not reachable.
 */
function trySendToChat(app: McpAppRecord, text: string): boolean {
  try {
    const host = app.host as IdeAppHost;
    const tm = getTaskManager();
    const cm = tm ? findTaskChatManager(tm, host.taskId) : null;
    if (!cm?.handleInputMessage) { return false; }
    cm.handleInputMessage(text, cm.currentTask);
    return true;
  } catch (e) {
    logger.warn('MCP Apps: ui/message delivery failed', e);
    return false;
  }
}
